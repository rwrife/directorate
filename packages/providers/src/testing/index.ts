import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ProviderTimers } from '../openai.js';

// Test helpers. Import from `@directorate/providers/testing`, never from production code.

export interface FakeChatRequest {
  readonly method: string;
  readonly path: string;
  readonly headers: IncomingHttpHeaders;
  /** The parsed JSON body. */
  readonly body: Record<string, unknown>;
}

export interface FakeChatReply {
  readonly status?: number;
  readonly headers?: Record<string, string>;
  readonly body: unknown;
}

export type FakeChatResponder = FakeChatReply | ((request: FakeChatRequest) => FakeChatReply);

export interface FakeChatServer {
  /** The base URL to configure, ending in `/v1`. */
  readonly url: string;
  readonly requests: FakeChatRequest[];
  /** Queues replies, used once each in order. When none are left it answers `OK.` */
  reply(...replies: FakeChatResponder[]): void;
  close(): Promise<void>;
}

/** A chat completions body with one choice. */
export function chatCompletion(
  message: { content?: string | null; tool_calls?: unknown[] },
  options: {
    finish_reason?: string;
    usage?: { prompt_tokens: number; completion_tokens: number } | null;
  } = {},
): unknown {
  return {
    id: 'chatcmpl-test',
    object: 'chat.completion',
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          content: message.content ?? null,
          ...(message.tool_calls ? { tool_calls: message.tool_calls } : {}),
        },
        finish_reason: options.finish_reason ?? (message.tool_calls ? 'tool_calls' : 'stop'),
      },
    ],
    ...(options.usage === null
      ? {}
      : { usage: options.usage ?? { prompt_tokens: 120, completion_tokens: 12 } }),
  };
}

/**
 * Timers for the OpenAI-compatible provider that never wait: each sleep is recorded and moves the
 * clock on, and fails at once if its signal has aborted.
 */
export function instantTimers(): ProviderTimers & { readonly waits: number[] } {
  let now = 0;
  const waits: number[] = [];
  return {
    waits,
    now: () => now,
    sleep: async (ms, signal) => {
      if (signal?.aborted) throw signal.reason;
      waits.push(ms);
      now += ms;
    },
  };
}

/** A function call as the server sends it, with JSON-encoded arguments. */
export function functionCall(name: string, args: unknown, id = 'call_1'): unknown {
  return { id, type: 'function', function: { name, arguments: JSON.stringify(args) } };
}

/** A local server that speaks just enough of the OpenAI chat completions API for tests. */
export async function startFakeChatServer(): Promise<FakeChatServer> {
  const requests: FakeChatRequest[] = [];
  const queue: FakeChatResponder[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      let body: Record<string, unknown> = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      } catch {
        // Recorded as an empty body.
      }
      const request: FakeChatRequest = {
        method: req.method ?? 'GET',
        path: req.url ?? '/',
        headers: req.headers,
        body,
      };
      requests.push(request);
      const next = queue.shift() ?? { body: chatCompletion({ content: 'OK.' }) };
      const reply = typeof next === 'function' ? next(request) : next;
      const text = typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body);
      res.writeHead(reply.status ?? 200, {
        'content-type': 'application/json',
        ...reply.headers,
      });
      res.end(text);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    requests,
    reply: (...replies) => {
      queue.push(...replies);
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
