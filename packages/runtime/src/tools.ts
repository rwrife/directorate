import type { ToolSpec } from '@directorate/core';
import { MESSAGE_BODY_MAX } from '@directorate/shared';

/**
 * Tools the runtime implements. An agent is offered the tools that are both in its allowlist and
 * implemented here (ADR-0023); Phase 2 implements only `message.send`.
 */
export const MESSAGE_SEND: ToolSpec = {
  name: 'message.send',
  description:
    'Post a message. To answer a direct message, send it to the same person. Mention a colleague with @handle only when you need them to act: a mention wakes them.',
  parameters: {
    type: 'object',
    properties: {
      to: {
        type: 'string',
        description:
          'Who or where: "@handle" or "board" for a direct message, "#company", or "#<department>".',
      },
      body: {
        type: 'string',
        description: 'The message, in plain text or Markdown.',
        maxLength: MESSAGE_BODY_MAX,
      },
      reply_to: {
        type: 'string',
        description: 'Optional: the id of the message you are answering, as shown in your inbox.',
      },
    },
    required: ['to', 'body'],
    additionalProperties: false,
  },
};

export const IMPLEMENTED_TOOLS: readonly ToolSpec[] = [MESSAGE_SEND];

/** The tools offered to an agent, in its allowlist's order. */
export function offeredTools(allowlist: readonly string[]): ToolSpec[] {
  const byName = new Map(IMPLEMENTED_TOOLS.map((tool) => [tool.name, tool]));
  return allowlist.flatMap((name) => {
    const tool = byName.get(name);
    return tool ? [tool] : [];
  });
}
