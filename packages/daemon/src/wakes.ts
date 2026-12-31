import type { MessageInfo, SignedEvent, WakeSummary } from '@directorate/shared';
import { findAgent, type HostedCompany } from './companies.js';
import { ApiError } from './errors.js';
import { messageInfo } from './messages.js';

/** The Board wakes an agent and waits until it is asleep again (ADR-0023). */
export async function wakeAgent(
  company: HostedCompany,
  ref: string,
): Promise<{ summary: WakeSummary; events: SignedEvent[] }> {
  await company.runner.idle();
  const agent = findAgent(company, ref);
  const result = await company.scheduler.wake(agent.id);
  if (result.status === 'skipped') throw new ApiError('conflict', result.reason);
  await company.runner.idle();
  const { messages } = company.runner.state.messaging;
  const posted: MessageInfo[] = result.posted.flatMap((id) => {
    const record = messages[id];
    return record ? [messageInfo(company, record)] : [];
  });
  return {
    summary: {
      agent: agent.id,
      handle: agent.handle,
      wake: result.wake,
      outcome: result.outcome,
      limit: result.limit,
      error: result.error,
      modelCalls: result.modelCalls,
      inputTokens: result.inputTokens,
      outputTokens: result.outputTokens,
      read: result.read.length,
      posted,
    },
    events: [...result.events],
  };
}
