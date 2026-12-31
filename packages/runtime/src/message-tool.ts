import {
  draftMessage,
  messagesWithPrefix,
  resolveRecipient,
  type ToolSpec,
} from '@directorate/core';
import {
  type Actor,
  MESSAGE_BODY_MAX,
  messageSendArgumentsSchema,
  parsePayload,
} from '@directorate/shared';
import { SHORT_ID } from './context.js';
import { argumentsError, type Tool } from './tool-types.js';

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

export const messageSend: Tool = {
  spec: MESSAGE_SEND,
  plan(raw, run) {
    const args = parsePayload(messageSendArgumentsSchema, raw);
    if (!args.ok) return argumentsError(args.reason);
    const { org, messaging } = run.model;
    const author = run.agent.id as Actor;
    const recipient = resolveRecipient(org, author, args.value.to);
    if (!recipient.ok) return { error: recipient.reason };
    let replyTo: string | null = null;
    if (args.value.reply_to) {
      const matches = messagesWithPrefix(messaging, recipient.channel, args.value.reply_to);
      if (matches.length !== 1) {
        return {
          error:
            matches.length === 0
              ? `No message ${args.value.reply_to} in that conversation`
              : `${args.value.reply_to} matches several messages; give more of the id`,
        };
      }
      replyTo = matches[0] as string;
    }
    const drafted = draftMessage(org, messaging, {
      author,
      to: recipient.channel,
      body: args.value.body,
      replyTo,
      hops: run.hops,
      causationId: run.causationId,
      correlationId: run.correlationId,
    });
    if (!drafted.ok) return { error: drafted.reason };
    return {
      drafts: [drafted.draft],
      reply: ([posted]) => ({
        message: posted?.id.slice(0, SHORT_ID) ?? null,
        channel: drafted.channel,
      }),
    };
  },
};
