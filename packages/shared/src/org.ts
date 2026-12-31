import { z } from 'zod';
import { HANDLE_REGEX } from './company-files.js';
import { AGENT_ID_REGEX, OFFICE_ID_REGEX } from './ids.js';

/** Payloads of org events: departments and agents recorded in the ledger (ADR-0023). */

export const AGENT_STATUSES = ['active', 'paused', 'archived'] as const;
export type AgentStatus = (typeof AGENT_STATUSES)[number];

export const HIRE_SOURCES = ['template', 'hire'] as const;
export type HireSource = (typeof HIRE_SOURCES)[number];

const handle = z
  .string()
  .max(64)
  .regex(HANDLE_REGEX, 'Use lowercase letters, digits and single hyphens');
const displayName = z.string().trim().min(1).max(120);

export const departmentConfigLoadedPayloadSchema = z.strictObject({
  department: handle,
  name: displayName,
  /** Handle of the department head. */
  head: handle,
  /** Handle of the sponsoring director. */
  sponsor: handle,
});
export type DepartmentConfigLoadedPayload = z.infer<typeof departmentConfigLoadedPayloadSchema>;

export const agentHiredPayloadSchema = z.strictObject({
  agent: z.string().regex(AGENT_ID_REGEX, 'Expected an agent id'),
  handle,
  name: displayName,
  role: handle,
  tier: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  department: handle.nullable(),
  /** Handle of the manager, or `board` for the CEO. */
  reportsTo: z.union([z.literal('board'), handle]),
  /** The office that wakes the agent (ADR-0023); changed only by `agent.rehomed`. */
  homeOffice: z.string().regex(OFFICE_ID_REGEX, 'Expected an office id'),
  source: z.enum(HIRE_SOURCES),
});
export type AgentHiredPayload = z.infer<typeof agentHiredPayloadSchema>;
