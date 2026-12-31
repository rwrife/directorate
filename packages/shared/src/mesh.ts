import { z } from 'zod';
import { OFFICE_ID_REGEX } from './ids.js';

/**
 * Messages between offices (ADR-0029). Every request and response is one envelope: a header in the
 * clear, a body sealed with the company key, and the sender's signature over both. These schemas
 * check the shape of an envelope; `core` checks who sent it and opens it.
 */

/** The mesh protocol's major version. An office refuses a major version it does not know. */
export const MESH_PROTOCOL = 1;

/** How far a message's timestamp may be from the receiver's clock. */
export const MESH_CLOCK_SKEW_MS = 5 * 60_000;

/** The largest sealed body an office accepts, in base64url characters (about 48 MiB of JSON). */
export const MESH_BODY_MAX = 64 * 1024 * 1024;

const officeId = z.string().regex(OFFICE_ID_REGEX, 'Expected an office id');
const base64url = (length: number) =>
  z.string().regex(new RegExp(`^[A-Za-z0-9_-]{${length}}$`), 'Expected base64url');
/** 16 random bytes. */
const requestId = base64url(22);

export const MESH_KINDS = ['request', 'response'] as const;
export type MeshKind = (typeof MESH_KINDS)[number];

export const meshHeaderSchema = z.strictObject({
  v: z.literal(MESH_PROTOCOL),
  kind: z.enum(MESH_KINDS),
  company: z.string().min(1).max(64),
  from: officeId,
  to: officeId,
  /** The company key's epoch; 1 until part 2 rotates keys. */
  epoch: z.number().int().positive(),
  method: z.enum(['GET', 'POST']),
  /** The path with its query, as the request names it; a response repeats its request's. */
  path: z.string().startsWith('/').max(2000),
  id: requestId,
  /** For a response, the id of the request it answers. */
  re: requestId.nullable(),
  /** For a response, its HTTP status. */
  status: z.number().int().min(100).max(599).nullable(),
  /** The sender's clock, in milliseconds since the epoch. */
  ts: z.number().int().nonnegative(),
});
export type MeshHeader = z.infer<typeof meshHeaderSchema>;

export const meshEnvelopeSchema = z.strictObject({
  header: z.unknown(),
  /** The AES-GCM nonce: 12 random bytes. */
  nonce: base64url(16),
  /** The sealed body with its tag. */
  body: z
    .string()
    .max(MESH_BODY_MAX)
    .regex(/^[A-Za-z0-9_-]*$/, 'Expected base64url'),
  /** The sender's Ed25519 signature over the header, nonce and body. */
  sig: base64url(86),
});
export type MeshEnvelope = Omit<z.infer<typeof meshEnvelopeSchema>, 'header'> & {
  header: MeshHeader;
};
