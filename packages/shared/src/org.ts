import { z } from 'zod';
import { HANDLE_REGEX, MODEL_REF_REGEX, TOOL_NAME_REGEX } from './company-files.js';
import { EVENT_ID_REGEX } from './events.js';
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
const agentId = z.string().regex(AGENT_ID_REGEX, 'Expected an agent id');
const toolName = z.string().max(100).regex(TOOL_NAME_REGEX, 'Invalid tool name');
const skill = z.string().trim().min(1).max(100);
const modelRef = z.string().max(200).regex(MODEL_REF_REGEX, 'Expected <provider>/<model>');

export const HIRE_REASON_MAX = 2000;
export const HIRE_PERSONA_MAX = 20_000;
export const HIRE_TOOLS_MAX = 64;
export const HIRE_SKILLS_MAX = 32;
export const STATUS_REASON_MAX = 2000;
export const HANDOFF_MAX = 10_000;
export const MOVE_REASON_MAX = 2000;

/**
 * What an agent hired at runtime is, recorded with the hire (ADR-0027): the daemon writes its file
 * from this, and the org index uses it until the file exists.
 */
export const hireDefinitionSchema = z.strictObject({
  /** The model, or null for the company's default for its tier. */
  model: modelRef.nullable(),
  tools: z
    .array(toolName)
    .max(HIRE_TOOLS_MAX)
    .refine((t) => new Set(t).size === t.length, 'Tools must be unique'),
  skills: z.array(skill).max(HIRE_SKILLS_MAX),
  persona: z.string().trim().min(1).max(HIRE_PERSONA_MAX),
});
export type HireDefinition = z.infer<typeof hireDefinitionSchema>;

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
  agent: agentId,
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
  /** A runtime hire's definition; absent or null for template agents, whose files define them. */
  definition: hireDefinitionSchema.nullable().optional(),
  /** The colleague who shows a runtime hire around (ADR-0027). */
  buddy: agentId.nullable().optional(),
  /** Why the agent was hired. */
  reason: z.string().trim().max(HIRE_REASON_MAX).optional(),
});
export type AgentHiredPayload = z.infer<typeof agentHiredPayloadSchema>;

const stripped = (prefix: string) =>
  z
    .string()
    .trim()
    .transform((s) => (s.startsWith(prefix) ? s.slice(1) : s).toLowerCase())
    .pipe(handle);

/**
 * A hire, as `org.propose_hire` and the Board ask for it (ADR-0027): an individual contributor in
 * a department, either `like` a colleague whose role, tools, skills, model and persona it copies,
 * or with its own `role`, `tools` and `persona`. Without a handle, one is made from `like`, `role`
 * or the name. Unknown keys are ignored: models add them.
 */
export const hireRequestSchema = z
  .object({
    handle: stripped('@').optional(),
    name: displayName,
    department: stripped('#'),
    reason: z.string().trim().min(1).max(HIRE_REASON_MAX),
    /** An individual contributor to copy. */
    like: stripped('@').optional(),
    role: handle.optional(),
    tools: z.array(toolName).max(HIRE_TOOLS_MAX).optional(),
    /** Added to the copied skills, with `like`. */
    skills: z.array(skill).max(HIRE_SKILLS_MAX).optional(),
    /** The persona, or with `like`, notes added to the copied one. */
    persona: z.string().trim().min(1).max(HIRE_PERSONA_MAX).optional(),
    model: modelRef.optional(),
  })
  .superRefine((r, ctx) => {
    if (r.like !== undefined) {
      if (r.role !== undefined || r.tools !== undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['like'],
          message: 'Give like to copy a colleague, or role and tools for a new role, not both',
        });
      }
      return;
    }
    const missing = (['role', 'tools', 'persona'] as const).filter((key) => r[key] === undefined);
    if (missing.length === 0) return;
    ctx.addIssue({
      code: 'custom',
      path: [missing[0] as string],
      message:
        missing.length === 3
          ? 'Give like (the @handle of a colleague whose role to copy), or role, tools and persona for a new role'
          : `For a new role, give ${missing.join(' and ')} too; or give only like (the @handle of a colleague to copy)`,
    });
  });
export type HireRequest = z.infer<typeof hireRequestSchema>;
export type HireRequestInput = z.input<typeof hireRequestSchema>;

/** The Board pauses or resumes an agent (ADR-0027). A paused agent does not wake. */
export const agentStatusPayloadSchema = z.strictObject({
  agent: agentId,
  reason: z.string().trim().max(STATUS_REASON_MAX),
});
export type AgentStatusPayload = z.infer<typeof agentStatusPayloadSchema>;

/**
 * The Board offboards an agent (ADR-0027): it is archived, its handle is freed and its open tasks
 * move to the successor, with the handoff note.
 */
export const agentOffboardedPayloadSchema = z.strictObject({
  agent: agentId,
  handoff: z.string().trim().min(1).max(HANDOFF_MAX),
  successor: agentId,
});
export type AgentOffboardedPayload = z.infer<typeof agentOffboardedPayloadSchema>;

/**
 * The Board, the CEO or the Overseer moves an agent to another enrolled office, which wakes it and
 * writes its entries from then on (ADR-0029, ADR-0031).
 */
export const agentRehomedPayloadSchema = z.strictObject({
  agent: agentId,
  office: z.string().regex(OFFICE_ID_REGEX, 'Expected an office id'),
  /** The office the mover expects the agent to work from: the move is stale if it does not. */
  from: z.string().regex(OFFICE_ID_REGEX, 'Expected an office id').optional(),
  /** Why the agent moved. */
  reason: z.string().trim().max(MOVE_REASON_MAX).optional(),
  /** The `office.away` about `from` that the Overseer's move relies on. */
  away: z.string().regex(EVENT_ID_REGEX, 'Expected an event id').optional(),
});
export type AgentRehomedPayload = z.infer<typeof agentRehomedPayloadSchema>;

/** The CEO's `org.place` call (ADR-0031): move an agent to an office that can host it. */
export const placeRequestSchema = z.object({
  /** The agent's handle, with or without `@`. */
  agent: stripped('@'),
  /** An office's name, its id, or a unique prefix of its id. */
  office: z.string().trim().min(1, 'Name the office').max(200),
  /**
   * The office the agent works from, as the caller saw it: the move is refused if it has moved
   * since. An approval records it, so an approved move is checked again when it runs.
   */
  from: z.string().trim().min(1).max(200).optional(),
  reason: z.string().trim().min(1, 'Say why').max(MOVE_REASON_MAX),
});
export type PlaceRequest = z.infer<typeof placeRequestSchema>;

export const agentMoveRequestSchema = z.strictObject({
  /** An office id, a unique prefix of one, or an office's name. */
  office: z.string().trim().min(1, 'Name the office').max(200),
  /**
   * Move the agent even if the office cannot host it (ADR-0031), or its home office has not synced
   * with this one lately.
   */
  force: z.boolean().default(false),
});
export type AgentMoveRequest = z.infer<typeof agentMoveRequestSchema>;
export type AgentMoveRequestInput = z.input<typeof agentMoveRequestSchema>;

export const agentStatusRequestSchema = z.strictObject({
  reason: z.string().trim().max(STATUS_REASON_MAX).default(''),
});
export type AgentStatusRequest = z.infer<typeof agentStatusRequestSchema>;

export const offboardRequestSchema = z.strictObject({
  handoff: z.string().trim().min(1, 'A handoff note is required').max(HANDOFF_MAX),
  /** An agent id or handle; the agent's manager when absent. */
  successor: z.string().trim().min(1).max(100).optional(),
});
export type OffboardRequest = z.infer<typeof offboardRequestSchema>;
export type OffboardRequestInput = z.input<typeof offboardRequestSchema>;
