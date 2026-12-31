import {
  type CompanyModel,
  missedHeartbeats,
  stallEscalationChain,
  type TaskRecord,
  thrashEscalationTarget,
  workDenial,
} from '@directorate/core';
import { EVENT_TYPES, type EventDraft, THRASH_ROUNDS } from '@directorate/shared';

/**
 * What this office must record about its agents' tasks (ADR-0025). A ready or in-progress task
 * with no activity for a heartbeat stalls, which wakes its assignee; each further heartbeat
 * escalates it one level (its creator, then the sponsor of the assignee's department, then the
 * Board). A task whose changes were requested more than `THRASH_ROUNDS` times escalates to the
 * sponsor each further time. Only the assignee's home office records these, so offices never
 * duplicate them; entries the work rules would reject are left out.
 */
export function dueWorkEntries(
  model: CompanyModel,
  office: string,
  now: number,
  heartbeatMs: number,
): EventDraft[] {
  const { org, work } = model;
  const drafts: EventDraft[] = [];
  for (const task of Object.values(work.tasks)) {
    if (org.agents[task.assignee]?.homeOffice !== office) continue;
    const due = [thrash(model, task), stall(model, task, now, heartbeatMs)];
    for (const draft of due) {
      if (draft && !workDenial(org, work, draft, { office, ts: now })) drafts.push(draft);
    }
  }
  return drafts;
}

function thrash(model: CompanyModel, task: TaskRecord): EventDraft | null {
  if (task.status === 'done' || task.status === 'cancelled') return null;
  const level = task.changesRequested - THRASH_ROUNDS;
  if (level < 1 || task.escalations.some((e) => e.reason === 'thrash' && e.level === level)) {
    return null;
  }
  return escalation(task, thrashEscalationTarget(model.org, task), level, 'thrash');
}

function stall(
  model: CompanyModel,
  task: TaskRecord,
  now: number,
  heartbeatMs: number,
): EventDraft | null {
  if (task.status !== 'ready' && task.status !== 'in_progress') return null;
  const missed = missedHeartbeats(task);
  if (now - task.lastActivityAt < heartbeatMs * (missed + 1)) return null;
  if (missed === 0) {
    return {
      type: EVENT_TYPES.taskStalled,
      actor: 'system',
      subject: task.id,
      payload: { task: task.id, since: task.lastActivityAt, level: 1 },
    };
  }
  const to = stallEscalationChain(model.org, task)[missed - 1];
  return to ? escalation(task, to, missed, 'stalled') : null;
}

function escalation(
  task: TaskRecord,
  to: string,
  level: number,
  reason: 'stalled' | 'thrash',
): EventDraft {
  return {
    type: EVENT_TYPES.taskEscalated,
    actor: 'system',
    subject: task.id,
    payload: { task: task.id, to, level, reason },
  };
}
