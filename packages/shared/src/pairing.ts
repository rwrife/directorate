import { z } from 'zod';
import type { CompanyDetail } from './api.js';
import { officeIdentitySchema } from './company.js';
import { SLUG_REGEX } from './ids.js';
import { MESH_ADDRESSES_MAX, meshAddressSchema } from './mesh.js';

/**
 * Pairing (ADR-0029): the Board adds a machine to a company with a code from one of its offices.
 * The code is a bearer secret for its short life; both sides prove they hold it, and each signs
 * with its office key.
 */

export const PAIRING_PROTOCOL = 1;
/** What every pairing code starts with, so a mistyped command says what it got. */
export const PAIRING_CODE_PREFIX = 'directorate-invite-';
export const INVITE_TTL_DEFAULT_MINUTES = 15;
export const INVITE_TTL_MAX_MINUTES = 24 * 60;
/** The route on the mesh listener that joins a new office. */
export const MESH_PAIR_PATH = '/mesh/v1/pair';

const base64url = (bytes: number) =>
  z
    .string()
    .length(Math.ceil((bytes * 4) / 3))
    .regex(/^[A-Za-z0-9_-]+$/, 'Expected base64url');
const companyId = z.string().regex(/^cmp_[0-9A-HJKMNP-TV-Z]{26}$/, 'Expected a company id');
const { office: officeId, publicKey, name: officeName } = officeIdentitySchema.shape;
const signature = z.string().min(1).max(200);

/** What a pairing code holds. */
export const pairingInviteSchema = z.strictObject({
  v: z.literal(PAIRING_PROTOCOL),
  invite: base64url(16),
  company: companyId,
  /** The inviting office, and where to reach it. */
  office: officeId,
  addresses: z.array(meshAddressSchema).min(1).max(MESH_ADDRESSES_MAX),
  /** 256 bits that only the Board and the inviting office know. */
  secret: base64url(32),
});
export type PairingInvite = z.infer<typeof pairingInviteSchema>;

/** The new office's request, sent to the inviting office's mesh listener. */
export const joinRequestSchema = z.strictObject({
  v: z.literal(PAIRING_PROTOCOL),
  invite: base64url(16),
  company: companyId,
  office: officeId,
  publicKey,
  name: officeName,
  addresses: z.array(meshAddressSchema).max(MESH_ADDRESSES_MAX),
  /** The new office's Board key, which an invite made with `--board` enrolls (ADR-0030). */
  boardKey: publicKey.optional(),
  /** The protocol the new office speaks; a company whose floor is above it refuses it (ADR-0030). */
  protocol: z.number().int().positive(),
  nonce: base64url(32),
  /** HMAC of the transcript under the pairing key. */
  mac: base64url(32),
  /** The new office's signature of the transcript and MAC. */
  sig: signature,
});
export type JoinRequest = z.infer<typeof joinRequestSchema>;

/** The inviting office's answer: the company key, sealed, and what to trust the ledger by. */
export const welcomeSchema = z.strictObject({
  v: z.literal(PAIRING_PROTOCOL),
  invite: base64url(16),
  company: companyId,
  office: officeId,
  publicKey,
  name: officeName,
  nonce: base64url(32),
  /** The company key, encrypted under the pairing key. */
  key: z.strictObject({ nonce: base64url(12), sealed: z.string().min(1).max(200) }),
  anchors: z.strictObject({
    foundingOffice: officeId,
    foundingKey: publicKey,
    /** The id of the company's first entry. */
    genesis: z.string().min(1).max(100),
  }),
  mac: base64url(32),
  sig: signature,
});
export type Welcome = z.infer<typeof welcomeSchema>;

export const createInviteRequestSchema = z.strictObject({
  ttl_minutes: z
    .number()
    .int()
    .min(1)
    .max(INVITE_TTL_MAX_MINUTES)
    .default(INVITE_TTL_DEFAULT_MINUTES),
  /** Also enroll the new office's Board key, so it can act for the Board (ADR-0030). */
  board: z.boolean().default(false),
});
export type CreateInviteRequestInput = z.input<typeof createInviteRequestSchema>;

export interface InviteResponse {
  /** Give this to `directorate office join` on the new machine. */
  code: string;
  company: string;
  expiresAt: string;
  /** The inviting office, which the new office will name when it joins. */
  office: { id: string; name: string };
  /** Where the new office will reach this one. */
  addresses: string[];
  /** Whether the new office will be able to act for the Board. */
  board: boolean;
}

export const joinCompanyRequestSchema = z.strictObject({
  code: z.string().min(1).max(4096),
  /** Host the company under this slug instead of its own. */
  slug: z
    .string()
    .max(64)
    .regex(SLUG_REGEX, 'Use lowercase letters, digits and single hyphens')
    .optional(),
});
export type JoinCompanyRequest = z.infer<typeof joinCompanyRequestSchema>;

export interface JoinResponse {
  company: CompanyDetail;
  /** The office whose invite this one used. */
  through: { id: string; name: string };
  /** This office, as the company now knows it. */
  office: { id: string; name: string };
  /** Whether this office can act for the Board, as an invite made with `--board` lets it. */
  board: boolean;
}

export const revokeOfficeRequestSchema = z.strictObject({
  /** Why, as the ledger records it. */
  reason: z.string().trim().min(1).max(500).default('Revoked by the Board'),
});
export type RevokeOfficeRequest = z.infer<typeof revokeOfficeRequestSchema>;
export type RevokeOfficeRequestInput = z.input<typeof revokeOfficeRequestSchema>;

export interface RevokeOfficeResponse {
  office: { id: string; name: string; status: string };
  /**
   * Handles of the agents that still work from it, which no office wakes until they are moved: the
   * Overseer leaves pinned agents and those no office can host, and moves the others (ADR-0031).
   */
  agents: string[];
  /** The agents the Overseer moved at once, by handle, and the name of the office each went to. */
  moved: { agent: string; office: string }[];
}
