import { z } from 'zod';
import { OFFICE_ID_REGEX, SLUG_REGEX } from './ids.js';

/**
 * Messages between offices (ADR-0029, ADR-0030). Every request and response is one envelope: a
 * header in the clear, a body sealed to the receiving office's box key, and the sender's signature
 * over both. These schemas check the shape of an envelope; `core` checks who sent it and opens it.
 */

/**
 * The mesh protocol's major version. An office refuses a major version it does not know. Version 2
 * seals requests to the receiving office's box key rather than with the company key (ADR-0030).
 * Version 3 folds offices' capabilities and moves by the CEO and the Overseer (ADR-0031). Version 4
 * folds the resolution of conflicts (ADR-0032).
 */
export const MESH_PROTOCOL = 4;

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
  /**
   * The caller's fresh X25519 key for this request, raw and base64url; its secret with the
   * receiver's box key seals the request and its response (ADR-0030). A response repeats it.
   */
  box: base64url(43),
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

/** Where another office reaches this one: an http or https URL with no path. */
export const meshAddressSchema = z
  .url({ protocol: /^https?$/, error: 'Expected an http or https URL' })
  .max(200)
  .refine(
    (address) => /^https?:\/\/[^/?#]+\/?$/.test(address),
    'Give only the scheme, host and port',
  );

/** At most this many addresses per office. */
export const MESH_ADDRESSES_MAX = 8;

/**
 * Where a company's git relay is, as `git push` takes it: a path, or an ssh, https or file URL
 * (ADR-0034). Never an option to git.
 */
export const relayUrlSchema = z
  .string()
  .min(1)
  .max(1000)
  .refine(
    (url) => !url.startsWith('-') && !/[\0\r\n]/.test(url),
    'Expected a git URL or path, such as git@github.com:me/acme-relay.git',
  );

/** `mesh` in `config.yaml`: how offices reach each other (ADR-0029). Off without `listen`. */
export const meshConfigSchema = z.strictObject({
  /** Where other offices reach this one, as host:port. */
  listen: z
    .string()
    .regex(
      /^(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9.-]+):\d{1,5}$/,
      'Expected host:port, such as 0.0.0.0:7420',
    )
    .refine(
      (value) => Number(value.slice(value.lastIndexOf(':') + 1)) <= 65_535,
      'The port must be at most 65535',
    )
    .optional(),
  /** How other offices should address this one; http://<hostname>:<port> by default. */
  advertise: z.array(meshAddressSchema).max(MESH_ADDRESSES_MAX).optional(),
  /** Addresses to try besides those other offices advertise. */
  peers: z.array(meshAddressSchema).max(32).default([]),
  /** How often to sync with each office. */
  sync_seconds: z.number().int().min(5).max(3600).default(30),
  /** A git relay for each company that has one, by its slug (ADR-0034). */
  relays: z
    .record(z.string().regex(SLUG_REGEX, 'Expected a company slug'), relayUrlSchema)
    .default({}),
});
export type MeshConfig = z.infer<typeof meshConfigSchema>;

/** Entries in one read or write. */
export const MESH_PAGE_MAX = 1000;

/** Branch heads a frontier lists for a forked office; with more, peers exchange it in full. */
export const MESH_TIPS_MAX = 16;

/** The mesh routes, served on the mesh listener only. */
export const MESH_PATHS = {
  office: '/mesh/v1/office',
  frontier: (company: string) => `/mesh/v1/companies/${company}/frontier`,
  read: (company: string) => `/mesh/v1/companies/${company}/read`,
  write: (company: string) => `/mesh/v1/companies/${company}/write`,
  presence: (company: string) => `/mesh/v1/companies/${company}/presence`,
} as const;

/**
 * What `GET /mesh/v1/office` answers, unsealed: which office listens here, and from protocol 2 its
 * box key, signed with its office key, which requests to it are sealed to (ADR-0030).
 */
export const meshOfficeInfoSchema = z.strictObject({
  office: officeId,
  protocol: z.number().int().positive(),
  /** A raw X25519 public key, base64url. */
  boxKey: base64url(43).optional(),
  /** The office key's Ed25519 signature over its id and box key. */
  sig: base64url(86).optional(),
});
export type MeshOfficeInfo = z.infer<typeof meshOfficeInfoSchema>;

const count = z.number().int().nonnegative();

const entryId = z.string().min(1).max(100);

export const meshFrontierSchema = z.record(
  officeId,
  z.strictObject({
    officeSeq: z.number().int().positive(),
    id: entryId,
    forkedAt: z.number().int().positive().optional(),
    tips: z.array(entryId).max(MESH_TIPS_MAX).optional(),
  }),
);
export const meshReadRequestSchema = z.strictObject({
  from: z.record(officeId, count),
  limit: z.number().int().min(1).max(MESH_PAGE_MAX),
  offices: z.array(officeId).max(10_000).optional(),
  afterIds: z.record(officeId, entryId).optional(),
});
export const meshPageSchema = z.strictObject({
  entries: z.array(z.unknown()).max(MESH_PAGE_MAX),
  more: z.boolean(),
});
export const meshWriteRequestSchema = z.strictObject({
  entries: z.array(z.unknown()).max(MESH_PAGE_MAX),
});
export const meshWriteResultSchema = z.strictObject({
  accepted: count,
  duplicates: count,
  deferred: count,
  waiting: count,
  rejected: z
    .array(
      z.strictObject({
        id: z.string().max(100).nullable(),
        reason: z.string().max(2000),
        security: z.boolean(),
      }),
    )
    .max(MESH_PAGE_MAX),
});
/** Pairs of offices in one presence exchange: every pair among 64 offices. */
export const MESH_PRESENCE_MAX = 64 * 63;

/**
 * When offices last heard from each other, which offices exchange as they sync, both ways (ADR-0031).
 */
export const meshPresenceSchema = z.strictObject({
  observations: z
    .array(
      z.strictObject({
        observer: officeId,
        subject: officeId,
        /** Milliseconds since the epoch. */
        at: count,
      }),
    )
    .max(MESH_PRESENCE_MAX),
});
export type MeshPresence = z.infer<typeof meshPresenceSchema>;

/**
 * The files offices push to a git relay (ADR-0034), on a ref of their own: `office.json`, as
 * `GET /mesh/v1/office` answers; `state.sealed`, the office's frontier; and sealed bundles of
 * entries, named by when they were made and a hash.
 */
export const RELAY_FORMAT = 1;
export const RELAY_OFFICE_FILE = 'office.json';
export const RELAY_STATE_FILE = 'state.sealed';
export const RELAY_BUNDLE_REGEX = /^bundles\/\d{13}-[A-Za-z0-9_-]{22}\.sealed$/;
/** Entries in one bundle. */
export const RELAY_BUNDLE_MAX = 1000;
/** Offices one file is sealed to. */
export const RELAY_RECIPIENTS_MAX = 256;

/**
 * A sealed file: its payload encrypted once under a fresh content key, that key wrapped for each
 * recipient's box key, and the office's signature over all of it.
 */
export const relaySealedSchema = z.strictObject({
  v: z.literal(RELAY_FORMAT),
  company: z.string().min(1).max(64),
  /** The office that sealed it, whose ref holds it. */
  office: officeId,
  /** Its name on that ref. */
  name: z.string().min(1).max(100),
  /** A fresh X25519 key, raw and base64url; its secret with each recipient's box key wraps the content key. */
  box: base64url(43),
  /** The content key wrapped for each recipient: a nonce, the key and the tag (60 bytes). */
  keys: z
    .array(z.strictObject({ to: officeId, key: base64url(80) }))
    .min(1)
    .max(RELAY_RECIPIENTS_MAX),
  nonce: base64url(16),
  body: z
    .string()
    .max(MESH_BODY_MAX)
    .regex(/^[A-Za-z0-9_-]*$/, 'Expected base64url'),
  /** The office's Ed25519 signature over everything above. */
  sig: base64url(86),
});
export type RelaySealed = z.infer<typeof relaySealedSchema>;

/** What `state.sealed` holds: the office's frontier, and when it wrote it by its clock. */
export const relayStateSchema = z.strictObject({ at: count, frontier: meshFrontierSchema });
export type RelayState = z.infer<typeof relayStateSchema>;

/** What a bundle holds. */
export const relayBundleSchema = z.strictObject({
  entries: z.array(z.unknown()).max(RELAY_BUNDLE_MAX),
});

/** What an office remembers between rounds with a relay, and the relay it is for. */
export const relayMemoryFileSchema = z.strictObject({
  url: z.string(),
  memory: z.strictObject({
    taken: z.record(officeId, z.array(z.string().max(100))),
    sent: z.record(
      officeId,
      z.strictObject({ state: z.string().max(100), heads: meshFrontierSchema }),
    ),
    state: z.string().max(100).nullable(),
    info: z.string().max(10_000).nullable(),
    bundles: z
      .record(
        z.string().regex(RELAY_BUNDLE_REGEX),
        z.strictObject({
          heads: z.record(officeId, z.number().int().min(1).max(Number.MAX_SAFE_INTEGER)),
          entries: z.number().int().min(0).max(RELAY_BUNDLE_MAX),
        }),
      )
      .default({}),
  }),
});

/** A refusal, sealed when the request opened and plain when it did not. */
export const meshErrorSchema = z.strictObject({
  error: z.strictObject({ code: z.string().max(40), message: z.string().max(2000) }),
});
