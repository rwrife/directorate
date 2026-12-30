import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import {
  API_PREFIX,
  EVENTS_PAGE_MAX,
  type EventRecord,
  type StreamMessage,
} from '@directorate/shared';
import { type WebSocket, WebSocketServer } from 'ws';
import type { CompanyService, HostedCompany } from './companies.js';
import { ApiError } from './errors.js';
import { checkHost, checkToken } from './http.js';
import type { Logger } from './logger.js';

export const STREAM_PATH = `${API_PREFIX}/events/stream`;
/** A client this far behind is disconnected; it can reconnect with its last cursor. */
const MAX_BUFFERED_BYTES = 8 * 1024 * 1024;
const HEARTBEAT_MS = 30_000;

export interface StreamContext {
  readonly companies: CompanyService;
  readonly token: string;
  readonly logger: Logger;
  readonly allowedHosts: () => ReadonlySet<string>;
  readonly allowedOrigins: () => ReadonlySet<string>;
}

/**
 * Live company events over WebSocket: `GET /v1/events/stream?company=<slug>&after=<seq>`. The
 * server sends the backlog after the cursor, then `caught_up`, then new events as the ledger
 * stores them. Messages are JSON `StreamMessage`s.
 */
export class EventStream {
  readonly #context: StreamContext;
  readonly #wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  readonly #subscriptions = new Set<Subscription>();
  readonly #heartbeat: NodeJS.Timeout;

  constructor(context: StreamContext) {
    this.#context = context;
    this.#heartbeat = setInterval(() => {
      for (const subscription of this.#subscriptions) subscription.heartbeat();
    }, HEARTBEAT_MS);
    this.#heartbeat.unref();
  }

  attach(server: Server): void {
    server.on('upgrade', (req, socket, head) => this.#upgrade(req, socket, head));
  }

  get connections(): number {
    return this.#subscriptions.size;
  }

  async close(): Promise<void> {
    clearInterval(this.#heartbeat);
    for (const subscription of this.#subscriptions)
      subscription.close(1001, 'Daemon shutting down');
    this.#subscriptions.clear();
    // Clients that do not answer the close handshake promptly are dropped.
    const force = setTimeout(() => {
      for (const client of this.#wss.clients) client.terminate();
    }, 1000);
    await new Promise<void>((resolve) => this.#wss.close(() => resolve()));
    clearTimeout(force);
  }

  #upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    let company: HostedCompany;
    let after: number;
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (url.pathname !== STREAM_PATH)
        throw new ApiError('not_found', `No route for ${url.pathname}`);
      checkHost(req, this.#context.allowedHosts());
      const origin = req.headers.origin;
      if (origin !== undefined && !this.#context.allowedOrigins().has(origin.toLowerCase())) {
        throw new ApiError('forbidden', 'Unexpected Origin header');
      }
      checkToken(req, this.#context.token);
      const slug = url.searchParams.get('company');
      if (!slug) throw new ApiError('bad_request', 'Pass ?company=<slug>');
      company = this.#context.companies.require(slug);
      const rawAfter = url.searchParams.get('after') ?? '0';
      if (!/^\d+$/.test(rawAfter))
        throw new ApiError('bad_request', '"after" must be a whole number');
      after = Number(rawAfter);
    } catch (error) {
      reject(
        socket,
        error instanceof ApiError ? error : new ApiError('internal', 'Internal error'),
      );
      return;
    }
    this.#wss.handleUpgrade(req, socket, head, (ws) => {
      const subscription = new Subscription(ws, company, after, this.#context.logger);
      this.#subscriptions.add(subscription);
      ws.on('close', () => {
        subscription.stop();
        this.#subscriptions.delete(subscription);
      });
      subscription.start();
    });
  }
}

class Subscription {
  #cursor: number;
  #pumping = false;
  #dirty = false;
  #alive = true;
  #unsubscribe: (() => void) | undefined;

  constructor(
    readonly ws: WebSocket,
    readonly company: HostedCompany,
    after: number,
    readonly logger: Logger,
  ) {
    this.#cursor = after;
    ws.on('pong', () => {
      this.#alive = true;
    });
    // Clients only listen; anything they send is ignored.
    ws.on('message', () => {});
    ws.on('error', (error) => logger.debug('Stream socket error', { error: error.message }));
  }

  start(): void {
    // Subscribe before reading the backlog so nothing stored in between is missed.
    this.#unsubscribe = this.company.ledger.subscribe(() => void this.#pump());
    void this.#pump().then((open) => {
      if (open) this.#send({ type: 'caught_up', company: this.company.slug, seq: this.#cursor });
    });
  }

  stop(): void {
    this.#unsubscribe?.();
    this.#unsubscribe = undefined;
  }

  close(code: number, reason: string): void {
    this.stop();
    this.ws.close(code, reason);
  }

  heartbeat(): void {
    if (!this.#alive) {
      this.stop();
      this.ws.terminate();
      return;
    }
    this.#alive = false;
    this.ws.ping();
  }

  /** Sends everything after the cursor. Returns false if the connection is gone. */
  async #pump(): Promise<boolean> {
    if (this.#pumping) {
      this.#dirty = true;
      return this.#isOpen();
    }
    this.#pumping = true;
    try {
      do {
        this.#dirty = false;
        for (;;) {
          if (!this.#isOpen()) return false;
          const batch = await this.company.store.readSince(this.#cursor, EVENTS_PAGE_MAX);
          if (batch.length === 0) break;
          const events: EventRecord[] = batch.map(({ localSeq, event }) => ({
            seq: localSeq,
            event,
          }));
          this.#cursor = batch.at(-1)?.localSeq ?? this.#cursor;
          this.#send({ type: 'events', company: this.company.slug, events });
          if (this.ws.bufferedAmount > MAX_BUFFERED_BYTES) {
            this.close(1013, 'Too far behind; reconnect with your last cursor');
            return false;
          }
        }
      } while (this.#dirty);
      return this.#isOpen();
    } catch (error) {
      this.logger.error('Event stream failed', {
        company: this.company.slug,
        error: (error as Error).message,
      });
      this.#send({
        type: 'error',
        error: { code: 'internal', message: 'The event stream failed' },
      });
      this.close(1011, 'Internal error');
      return false;
    } finally {
      this.#pumping = false;
    }
  }

  #isOpen(): boolean {
    return this.ws.readyState === this.ws.OPEN;
  }

  #send(message: StreamMessage): void {
    if (this.#isOpen()) this.ws.send(JSON.stringify(message));
  }
}

function reject(socket: Duplex, error: ApiError): void {
  const body = JSON.stringify({ error: { code: error.code, message: error.message } });
  socket.end(
    `HTTP/1.1 ${error.status} ${statusText(error.status)}\r\n` +
      'Connection: close\r\n' +
      'Content-Type: application/json; charset=utf-8\r\n' +
      `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
  );
}

function statusText(status: number): string {
  return (
    { 400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found' }[status] ??
    'Error'
  );
}
