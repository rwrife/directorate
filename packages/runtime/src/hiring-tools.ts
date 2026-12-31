import { draftHire, type ToolSpec } from '@directorate/core';
import {
  HIRE_PERSONA_MAX,
  HIRE_REASON_MAX,
  HIRE_SKILLS_MAX,
  HIRE_TOOLS_MAX,
  hireRequestSchema,
  parsePayload,
} from '@directorate/shared';
import { argumentsError, type Tool } from './tool-types.js';

/** Hiring (ADR-0027): directors hire individual contributors. */

export const ORG_PROPOSE_HIRE: ToolSpec = {
  name: 'org.propose_hire',
  description:
    'Hire an individual contributor into a department, reporting to its head. Copy a colleague with like (their role, tools, skills, model and persona), or give role, tools and persona for a new role. Unless the company is autonomous, the Board approves hires: the call becomes a request, and the hire happens once they approve.',
  parameters: {
    type: 'object',
    properties: {
      handle: {
        type: 'string',
        description:
          'Optional: the new agent\'s handle, e.g. "dev-2": lowercase letters, digits and single hyphens. Left out, one is made from like, role or name.',
        maxLength: 64,
      },
      name: { type: 'string', description: 'Their display name.', maxLength: 120 },
      department: {
        type: 'string',
        description: 'The department they join, e.g. "#engineering".',
        maxLength: 65,
      },
      reason: {
        type: 'string',
        description: 'Why the company needs them: the work, and why the current team cannot do it.',
        maxLength: HIRE_REASON_MAX,
      },
      like: {
        type: 'string',
        description: 'An individual contributor to copy, e.g. "@dev".',
        maxLength: 65,
      },
      role: {
        type: 'string',
        description: 'For a new role, without like: its name, e.g. "data-engineer".',
        maxLength: 64,
      },
      tools: {
        type: 'array',
        items: { type: 'string' },
        maxItems: HIRE_TOOLS_MAX,
        description: 'For a new role, without like: the tools they may use.',
      },
      persona: {
        type: 'string',
        description:
          'For a new role: who they are and how they work. With like: notes added to the persona copied.',
        maxLength: HIRE_PERSONA_MAX,
      },
      skills: {
        type: 'array',
        items: { type: 'string' },
        maxItems: HIRE_SKILLS_MAX,
        description: 'What they know, added to the skills copied with like.',
      },
    },
    required: ['name', 'department', 'reason'],
    additionalProperties: false,
  },
};

export const orgProposeHire: Tool = {
  spec: ORG_PROPOSE_HIRE,
  plan(raw, run) {
    const args = parsePayload(hireRequestSchema, raw);
    if (!args.ok) return argumentsError(args.reason);
    const hire = draftHire({
      model: run.model,
      definition: run.definition,
      request: args.value,
      actor: run.agent.id as never,
      homeOffice: run.office,
      ids: run.ids,
    });
    if (!hire.ok) return { error: hire.reason };
    const { payload } = hire;
    return {
      drafts: [{ ...hire.draft, causationId: run.causationId, correlationId: run.correlationId }],
      grants: payload.definition?.tools ?? [],
      reply: (_events, after) => {
        const buddy = payload.buddy ? after.org.agents[payload.buddy]?.handle : undefined;
        return {
          hired: `@${payload.handle}`,
          agent: payload.agent,
          role: payload.role,
          department: `#${payload.department}`,
          reports_to: `@${payload.reportsTo}`,
          buddy: buddy ? `@${buddy}` : null,
        };
      },
    };
  },
  actionClass: () => 'hire',
  summarize(raw) {
    const args = parsePayload(hireRequestSchema, raw);
    if (!args.ok) return 'Hire an individual contributor';
    const { handle, name, department, like, role } = args.value;
    const who = handle ? `@${handle} (${name})` : name;
    return `Hire ${who} into #${department}, ${like ? `like @${like}` : `as ${role}`}`;
  },
};

export const HIRING_TOOLS: readonly Tool[] = [orgProposeHire];
