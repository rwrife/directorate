import {
  type Clock,
  type CompanyKey,
  type MeshPeer,
  meshRequestHeader,
  type OfficeKeys,
  openMeshMessage,
  sealMeshMessage,
} from '@directorate/core';
import {
  type JoinRequest,
  MESH_BODY_MAX,
  MESH_PAIR_PATH,
  MESH_PATHS,
  type MeshOfficeInfo,
  meshErrorSchema,
  meshFrontierSchema,
  meshOfficeInfoSchema,
  meshPageSchema,
  meshWriteResultSchema,
  type PairingInvite,
} from '@directorate/shared';

/** Reaching another office of the same company over HTTP (ADR-0029). */

interface Schema<T> {
  safeParse(value: unknown): { success: true; data: T } | { success: false };
}

/** A request to another office that failed. */
export class MeshRequestError extends Error {
  constructor(
    message: string,
    /** The HTTP status, or null if the office did not answer. */
    readonly status: number | null,
    /** Whether the answer may be forged or tampered with, or the office refused this one's identity. */
    readonly security: boolean,
  ) {
    super(message);
    this.name = 'MeshRequestError';
  }
}

export interface HttpMeshPeerOptions {
  /** The address the other office advertises, such as http://laptop.local:7420. */
  readonly url: string;
  readonly company: string;
  /** The other office's id. */
  readonly office: string;
  readonly key: CompanyKey;
  /** This office's keys, which sign its requests. */
  readonly keys: OfficeKeys;
  /** The public key of an enrolled office; see `openMeshMessage`. */
  readonly publicKeyFor: (office: string) => string | undefined;
  readonly clock: Clock;
  readonly timeoutMs?: number;
  /** Cancels requests in flight, as when the daemon stops. */
  readonly signal?: AbortSignal;
}

export const MESH_TIMEOUT_MS = 30_000;
const ANSWER_MAX = MESH_BODY_MAX + 64 * 1024;

/** Another office's ledger, reached through its mesh listener with sealed, signed messages. */
export function httpMeshPeer(options: HttpMeshPeerOptions): MeshPeer {
  const { url, company, office, key, keys, publicKeyFor, clock } = options;
  const timeoutMs = options.timeoutMs ?? MESH_TIMEOUT_MS;

  async function call<T>(path: string, body: unknown, schema: Schema<T>): Promise<T> {
    const header = meshRequestHeader({
      company,
      from: keys.officeId,
      to: office,
      epoch: key.epoch,
      method: 'POST',
      path,
      now: clock.now(),
    });
    const { status, answer } = await exchange(url, path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(sealMeshMessage(header, body, key, keys)),
      signal: withTimeout(timeoutMs, options.signal),
    });
    const plain = meshErrorSchema.safeParse(answer);
    if (plain.success) {
      throw new MeshRequestError(
        `${url} refused: ${plain.data.error.message}`,
        status,
        status === 401 || status === 403,
      );
    }
    const opened = openMeshMessage(answer, {
      company,
      self: keys.officeId,
      key,
      publicKeyFor,
      now: clock.now(),
      expect: { kind: 'response', request: header },
    });
    if (!opened.ok) {
      throw new MeshRequestError(
        `The answer from ${url} was refused: ${opened.reason}`,
        status,
        opened.security,
      );
    }
    if (opened.header.status !== 200) {
      const refused = meshErrorSchema.safeParse(opened.body);
      const reason = refused.success
        ? refused.data.error.message
        : `status ${opened.header.status}`;
      throw new MeshRequestError(
        `${url} refused: ${reason}`,
        opened.header.status ?? status,
        false,
      );
    }
    const parsed = schema.safeParse(opened.body);
    if (!parsed.success)
      throw new MeshRequestError(`${url} sent a malformed answer`, status, false);
    return parsed.data;
  }

  return {
    frontier: () => call(MESH_PATHS.frontier(company), {}, meshFrontierSchema),
    read: (from, limit, scope = {}) =>
      call(
        MESH_PATHS.read(company),
        {
          from,
          limit,
          ...(scope.offices && { offices: scope.offices }),
          ...(scope.afterIds && { afterIds: scope.afterIds }),
        },
        meshPageSchema,
      ),
    write: (entries) => call(MESH_PATHS.write(company), { entries }, meshWriteResultSchema),
  };
}

/** Which office listens at an address, as it says; unsigned, so only a hint until a sealed request succeeds. */
export async function fetchOfficeInfo(
  url: string,
  timeoutMs: number = MESH_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<MeshOfficeInfo> {
  const { status, answer } = await exchange(url, MESH_PATHS.office, {
    method: 'GET',
    signal: withTimeout(timeoutMs, signal),
  });
  const parsed = meshOfficeInfoSchema.safeParse(answer);
  if (!parsed.success) {
    throw new MeshRequestError(`${url} does not answer as a Directorate office`, status, false);
  }
  return parsed.data;
}

/**
 * Sends a join request to the office that made the invite, at each address in the code until one
 * answers. Returns the answer, unchecked, and the address that gave it.
 */
export async function requestToJoin(
  invite: PairingInvite,
  request: JoinRequest,
  timeoutMs: number = MESH_TIMEOUT_MS,
): Promise<{ url: string; answer: unknown }> {
  let failure = 'it has no address';
  for (const url of invite.addresses) {
    let result: { status: number; answer: unknown };
    try {
      result = await exchange(url, MESH_PAIR_PATH, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(request),
        signal: withTimeout(timeoutMs, undefined),
      });
    } catch (error) {
      failure = (error as Error).message;
      continue;
    }
    const refused = meshErrorSchema.safeParse(result.answer);
    if (refused.success) {
      throw new MeshRequestError(refused.data.error.message, result.status, result.status === 403);
    }
    return { url, answer: result.answer };
  }
  throw new MeshRequestError(failure, null, false);
}

function withTimeout(timeoutMs: number, signal: AbortSignal | undefined): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([timeout, signal]) : timeout;
}

async function exchange(
  url: string,
  path: string,
  init: RequestInit,
): Promise<{ status: number; answer: unknown }> {
  let response: Response;
  try {
    response = await fetch(new URL(path, url), init);
  } catch (error) {
    const cause = (error as { cause?: { code?: string } }).cause?.code;
    const name = error instanceof Error ? error.name : '';
    const reason =
      name === 'TimeoutError'
        ? 'timed out'
        : name === 'AbortError'
          ? 'cancelled'
          : (cause ?? (error as Error).message);
    throw new MeshRequestError(`Could not reach ${url}: ${reason}`, null, false);
  }
  const text = await readLimited(response, ANSWER_MAX);
  if (text === null)
    throw new MeshRequestError(`${url} answered with too much`, response.status, false);
  try {
    return { status: response.status, answer: JSON.parse(text) };
  } catch {
    throw new MeshRequestError(`${url} did not answer with JSON`, response.status, false);
  }
}

async function readLimited(response: Response, max: number): Promise<string | null> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}
