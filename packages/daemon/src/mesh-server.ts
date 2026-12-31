import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  type BoxKeys,
  type Clock,
  type Ledger,
  ledgerPeer,
  meshOfficeInfo,
  meshResponseHeader,
  type OfficeKeys,
  openMeshMessage,
  type Presence,
  sealMeshResponse,
} from '@directorate/core';
import {
  MESH_BODY_MAX,
  MESH_PAIR_PATH,
  MESH_PATHS,
  meshPresenceSchema,
  meshReadRequestSchema,
  meshWriteRequestSchema,
  type SignedEvent,
} from '@directorate/shared';
import type { Logger } from './logger.js';

/**
 * The mesh listener's routes (ADR-0029), served apart from the Board's API. Which office listens,
 * and its box key, are public; everything about a company travels sealed to the receiving office
 * and signed, and only enrolled offices are answered (ADR-0030).
 */

/** A company this office syncs: what the listener needs to answer for it. */
export interface MeshCompany {
  readonly id: string;
  /** How logs name it. */
  readonly slug: string;
  readonly ledger: Ledger;
  /** The public key of an office enrolled in it. */
  readonly publicKeyFor: (office: string) => string | undefined;
  /** When its offices last heard from each other (ADR-0031). */
  readonly presence: Presence;
}

export interface MeshHandlerOptions {
  /** This office's keys. */
  readonly keys: OfficeKeys;
  /** The key requests to this office are sealed to. */
  readonly box: BoxKeys;
  readonly clock: Clock;
  readonly logger: Logger;
  /** The company with this id, if this office syncs it. */
  readonly company: (id: string) => MeshCompany | undefined;
  /** Answers a new office's request to join with an invite; absent where nobody is invited. */
  readonly pair?: (request: unknown) => Promise<{ status: number; body: unknown }>;
}

const COMPANY_ROUTE =
  /^\/mesh\/v1\/companies\/([A-Za-z0-9_]{1,64})\/(frontier|read|write|presence)$/;
/** A sealed body and its envelope. */
const REQUEST_MAX = MESH_BODY_MAX + 64 * 1024;
const JOIN_REQUEST_MAX = 16 * 1024;

export function createMeshHandler(
  options: MeshHandlerOptions,
): (request: IncomingMessage, response: ServerResponse) => void {
  const info = meshOfficeInfo(options.keys, options.box);
  return (request, response) => {
    handle(options, info, request, response).catch((error: unknown) => {
      options.logger.error('A mesh request failed', {
        path: request.url,
        error: error instanceof Error ? error.message : String(error),
      });
      if (!response.headersSent) refuse(response, 500, 'internal', 'The request failed');
      else response.destroy();
    });
  };
}

async function handle(
  options: MeshHandlerOptions,
  info: unknown,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const { keys, box, clock, logger } = options;
  const path = request.url ?? '/';
  if (path === MESH_PATHS.office) {
    if (request.method !== 'GET') return refuse(response, 405, 'method_not_allowed', 'Use GET');
    return send(response, 200, info);
  }
  if (path === MESH_PAIR_PATH) {
    if (request.method !== 'POST') return refuse(response, 405, 'method_not_allowed', 'Use POST');
    const text = await readBody(request, JOIN_REQUEST_MAX);
    if (text === null) return refuse(response, 413, 'too_large', 'The request is too large');
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return refuse(response, 400, 'bad_request', 'The request is not JSON');
    }
    if (!options.pair) {
      return refuse(response, 404, 'not_found', 'The invite is unknown or has expired');
    }
    const answer = await options.pair(body);
    return send(response, answer.status, answer.body);
  }
  const route = COMPANY_ROUTE.exec(path);
  if (!route) return refuse(response, 404, 'not_found', 'There is no such mesh route');
  if (request.method !== 'POST') return refuse(response, 405, 'method_not_allowed', 'Use POST');
  const company = options.company(route[1] as string);
  if (!company) {
    request.resume();
    return refuse(response, 404, 'not_found', 'This office does not sync that company');
  }
  const text = await readBody(request, REQUEST_MAX);
  if (text === null) return refuse(response, 413, 'too_large', 'The message is too large');
  let envelope: unknown;
  try {
    envelope = JSON.parse(text);
  } catch {
    return refuse(response, 400, 'bad_request', 'The message is not JSON');
  }
  const opened = openMeshMessage(envelope, {
    company: company.id,
    self: keys.officeId,
    publicKeyFor: company.publicKeyFor,
    now: clock.now(),
    expect: { kind: 'request', method: 'POST', path, box },
  });
  if (!opened.ok) {
    if (opened.security) {
      logger.warn('Refused a mesh request', { slug: company.slug, reason: opened.reason });
    }
    return refuse(
      response,
      opened.security ? 403 : 400,
      opened.security ? 'forbidden' : 'bad_request',
      opened.reason,
    );
  }

  // An enrolled office reached this one, so it is there (ADR-0031).
  const now = clock.now();
  company.presence.hear(opened.header.from, now, now);
  const peer = ledgerPeer(company.ledger);
  let status = 200;
  let body: unknown;
  const operation = route[2];
  if (operation === 'presence') {
    const parsed = meshPresenceSchema.safeParse(opened.body);
    if (parsed.success) {
      const enrolled = (office: string) => company.publicKeyFor(office) !== undefined;
      company.presence.merge(parsed.data.observations, now, enrolled);
      body = { observations: company.presence.observations() };
    } else [status, body] = [400, refusal('bad_request', 'The presence request is malformed')];
  } else if (operation === 'frontier') {
    body = await peer.frontier();
  } else if (operation === 'read') {
    const parsed = meshReadRequestSchema.safeParse(opened.body);
    if (parsed.success) {
      const { from, limit, offices, afterIds } = parsed.data;
      body = await peer.read(from, limit, { offices, afterIds });
    } else [status, body] = [400, refusal('bad_request', 'The read request is malformed')];
  } else {
    const parsed = meshWriteRequestSchema.safeParse(opened.body);
    if (parsed.success) {
      // The ledger verifies each entry; the transport only carries them.
      body = await peer.write(parsed.data.entries as readonly SignedEvent[]);
    } else {
      [status, body] = [400, refusal('bad_request', 'The write request is malformed')];
    }
  }
  const header = meshResponseHeader(opened.header, status, clock.now());
  send(response, status, sealMeshResponse(header, body, opened.header, opened.secret, keys));
}

/** The request body, or null if it is larger than `max` bytes. */
function readBody(request: IncomingMessage, max: number): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    request.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > max) tooLarge = true;
      if (!tooLarge) chunks.push(chunk);
    });
    request.on('end', () => resolve(tooLarge ? null : Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
  });
}

function refusal(code: string, message: string) {
  return { error: { code, message } };
}

function refuse(response: ServerResponse, status: number, code: string, message: string): void {
  send(response, status, refusal(code, message));
}

function send(response: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
  });
  response.end(text);
}
