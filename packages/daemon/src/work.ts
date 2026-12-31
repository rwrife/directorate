import {
  type AuditRecord,
  auditorOf,
  type Cancellation,
  type GoalRecord,
  type InitiativeRecord,
  isOpenGoal,
  isOpenTask,
  missedHeartbeats,
  requiredGates,
  reviewerOf,
  type TaskRecord,
  workDenial,
} from '@directorate/core';
import {
  type ActorRef,
  type AuditInfo,
  type CancellationInfo,
  type CancelResult,
  type CancelWorkRequest,
  EVENT_TYPES,
  type EventDraft,
  type GoalDetail,
  type GoalSetPayload,
  type GoalSummary,
  type InitiativeDetail,
  type InitiativeSummary,
  type InitiativeTree,
  newId,
  type SignedEvent,
  TASK_STATUSES,
  type TaskDetail,
  type TaskSummary,
  type WorkItemKind,
} from '@directorate/shared';
import { findAgent, type HostedCompany } from './companies.js';
import { ApiError } from './errors.js';

/** Goals, initiatives and tasks as the Board sees and directs them (ADR-0025). */

/** A unique id prefix must be at least this long, counting the type prefix. */
const MIN_PREFIX = 8;

/** Open goals first, each group in the order the log recorded them. */
export function listGoals(company: HostedCompany): GoalSummary[] {
  const goals = Object.values(company.runner.state.work.goals);
  return goals
    .sort((a, b) => Number(isOpenGoal(b)) - Number(isOpenGoal(a)))
    .map((goal) => goalSummary(company, goal));
}

export function goalDetail(company: HostedCompany, ref: string): GoalDetail {
  const goal = findItem(company, 'goal', ref) as GoalRecord;
  const { org, work } = company.runner.state;
  const auditor = auditorOf(org, work, goal.id);
  return {
    ...goalSummary(company, goal),
    outcome: goal.outcome,
    dod: [...goal.dod],
    auditor: auditor ? actorRef(company, auditor) : null,
    audits: goal.audits.map((a) => auditInfo(company, a)),
    signOffs: goal.signOffs.map((s) => ({ approved: s.approved, note: s.note, at: iso(s.at) })),
    cancellation: cancellationInfo(company, goal.cancellation),
    initiativeList: goal.initiatives
      .map((id) => work.initiatives[id])
      .filter((i): i is InitiativeRecord => i !== undefined)
      .map((i) => initiativeTree(company, i)),
  };
}

export function initiativeDetail(company: HostedCompany, ref: string): InitiativeDetail {
  const initiative = findItem(company, 'initiative', ref) as InitiativeRecord;
  const { org, work } = company.runner.state;
  const auditor = auditorOf(org, work, initiative.id);
  return {
    ...initiativeTree(company, initiative),
    goalTitle: work.goals[initiative.goal]?.title ?? '',
    scope: initiative.scope,
    dod: [...initiative.dod],
    createdBy: actorRef(company, initiative.createdBy),
    auditor: auditor ? actorRef(company, auditor) : null,
    audits: initiative.audits.map((a) => auditInfo(company, a)),
    cancellation: cancellationInfo(company, initiative.cancellation),
  };
}

export interface TaskFilter {
  /** An agent id or handle. */
  readonly assignee?: string | undefined;
  /** A task status, `open` (the default) or `all`. */
  readonly status?: string | undefined;
}

export function listTasks(company: HostedCompany, filter: TaskFilter = {}): TaskSummary[] {
  const status = filter.status ?? 'open';
  if (
    status !== 'open' &&
    status !== 'all' &&
    !(TASK_STATUSES as readonly string[]).includes(status)
  ) {
    throw new ApiError(
      'bad_request',
      `status must be open, all or one of: ${TASK_STATUSES.join(', ')}`,
    );
  }
  const assignee = filter.assignee ? findAgent(company, filter.assignee).id : undefined;
  return Object.values(company.runner.state.work.tasks)
    .filter((t) => assignee === undefined || t.assignee === assignee)
    .filter((t) => (status === 'open' ? isOpenTask(t) : status === 'all' || t.status === status))
    .map((t) => taskSummary(company, t));
}

export function taskDetail(company: HostedCompany, ref: string): TaskDetail {
  const task = findItem(company, 'task', ref) as TaskRecord;
  const { org, work } = company.runner.state;
  const current = task.reviews.filter((r) => r.round === task.round);
  return {
    ...taskSummary(company, task),
    goalTitle: work.goals[task.goal]?.title ?? '',
    initiativeTitle: work.initiatives[task.initiative]?.title ?? '',
    description: task.description,
    dod: [...task.dod],
    createdBy: actorRef(company, task.createdBy),
    changesRequested: task.changesRequested,
    reviewers: requiredGates(task).map((gate) => {
      const reviewer = reviewerOf(org, work, task, gate);
      return {
        gate,
        reviewer: reviewer ? actorRef(company, reviewer) : null,
        verdict: current.find((r) => r.gate === gate)?.verdict ?? null,
      };
    }),
    updates: task.updates.map((u) => ({ status: u.status, note: u.note, at: iso(u.at) })),
    submissions: task.submissions.map((s) => ({
      round: s.round,
      summary: s.summary,
      result: s.result,
      at: iso(s.at),
    })),
    reviews: task.reviews.map((r) => ({
      round: r.round,
      gate: r.gate,
      reviewer: actorRef(company, r.reviewer),
      verdict: r.verdict,
      findings: [...r.findings],
      at: iso(r.at),
    })),
    escalations: task.escalations.map((e) => ({
      to: actorRef(company, e.to),
      level: e.level,
      reason: e.reason,
      at: iso(e.at),
      current: e.activity === task.activity,
    })),
    cancellation: cancellationInfo(company, task.cancellation),
  };
}

/** The Board sets a goal; the CEO owns it. */
export async function setGoal(
  company: HostedCompany,
  request: Omit<GoalSetPayload, 'goal'>,
): Promise<{ goal: GoalDetail; events: SignedEvent[] }> {
  const payload: GoalSetPayload = { goal: newId('gol'), ...request };
  const events = await writeWork(company, {
    type: EVENT_TYPES.goalSet,
    actor: 'board',
    subject: payload.goal,
    payload,
  });
  return { goal: goalDetail(company, payload.goal), events };
}

/** The Board approves (closes) or rejects (reopens) a goal awaiting its sign-off. */
export async function signOffGoal(
  company: HostedCompany,
  ref: string,
  request: { approved: boolean; note: string },
): Promise<{ goal: GoalDetail; events: SignedEvent[] }> {
  await company.runner.idle();
  const goal = findItem(company, 'goal', ref);
  const events = await writeWork(company, {
    type: EVENT_TYPES.goalSignedOff,
    actor: 'board',
    subject: goal.id,
    payload: { goal: goal.id, approved: request.approved, note: request.note },
  });
  return { goal: goalDetail(company, goal.id), events };
}

/** The Board cancels a goal, initiative or task, and with it every open child. */
export async function cancelWork(
  company: HostedCompany,
  ref: string,
  request: CancelWorkRequest,
): Promise<{ result: CancelResult; events: SignedEvent[] }> {
  await company.runner.idle();
  const kind = kindOfPrefix(ref);
  if (!kind) throw new ApiError('not_found', `"${ref}" is not a goal, initiative or task id`);
  const item = findItem(company, kind, ref);
  const events = await writeWork(company, {
    type: EVENT_TYPES.workCancelled,
    actor: 'board',
    subject: item.id,
    payload: { item: item.id, reason: request.reason },
  });
  const entry = events[0]?.id;
  const { work } = company.runner.state;
  const cancelled = [
    ...Object.values(work.goals),
    ...Object.values(work.initiatives),
    ...Object.values(work.tasks),
  ]
    .filter((record) => record.cancellation?.entry === entry)
    .map((record) => record.id);
  return { result: { item: item.id, kind, cancelled }, events };
}

/** Checks a work entry, writes it and confirms it applied. */
async function writeWork(company: HostedCompany, draft: EventDraft): Promise<SignedEvent[]> {
  await company.runner.idle();
  const { org, work } = company.runner.state;
  const denied = workDenial(org, work, draft, {
    office: company.ledger.officeId,
    ts: Date.now(),
  });
  if (denied) throw new ApiError('conflict', denied);
  const events = await company.ledger.append(draft);
  await company.runner.idle();
  const id = events[0]?.id;
  const rejected = company.runner.state.rejected.find((r) => r.id === id);
  if (rejected) {
    throw new ApiError('conflict', `The change was recorded but rejected: ${rejected.reason}`);
  }
  return events;
}

function kindOfPrefix(ref: string): WorkItemKind | null {
  if (ref.startsWith('gol_')) return 'goal';
  if (ref.startsWith('ini_')) return 'initiative';
  if (ref.startsWith('tsk_')) return 'task';
  return null;
}

/** Finds a goal, initiative or task by id or by a unique prefix of its id. */
function findItem(
  company: HostedCompany,
  kind: WorkItemKind,
  ref: string,
): GoalRecord | InitiativeRecord | TaskRecord {
  const { work } = company.runner.state;
  const records: Readonly<Record<string, GoalRecord | InitiativeRecord | TaskRecord>> =
    kind === 'goal' ? work.goals : kind === 'initiative' ? work.initiatives : work.tasks;
  const exact = records[ref];
  if (exact) return exact;
  const matches =
    ref.length >= MIN_PREFIX ? Object.keys(records).filter((id) => id.startsWith(ref)) : [];
  const [only] = matches;
  if (matches.length === 1 && only)
    return records[only] as GoalRecord | InitiativeRecord | TaskRecord;
  if (matches.length > 1) {
    throw new ApiError(
      'bad_request',
      `"${ref}" matches ${matches.length} ${kind}s; use more of the id`,
    );
  }
  throw new ApiError('not_found', `No ${kind} "${ref}" in ${company.slug}`);
}

function goalSummary(company: HostedCompany, goal: GoalRecord): GoalSummary {
  const { work } = company.runner.state;
  const tasks = goal.initiatives.flatMap((i) => work.initiatives[i]?.tasks ?? []);
  return {
    id: goal.id,
    title: goal.title,
    status: goal.status,
    priority: goal.priority,
    signOffRequired: goal.signOffRequired,
    owner: goal.owner ? actorRef(company, goal.owner) : null,
    initiatives: goal.initiatives.length,
    tasks: tasks.length,
    tasksDone: tasks.filter((t) => work.tasks[t]?.status === 'done').length,
    createdAt: iso(goal.createdAt),
    updatedAt: iso(goal.updatedAt),
  };
}

function initiativeSummary(
  company: HostedCompany,
  initiative: InitiativeRecord,
): InitiativeSummary {
  const { work } = company.runner.state;
  return {
    id: initiative.id,
    goal: initiative.goal,
    title: initiative.title,
    status: initiative.status,
    owner: actorRef(company, initiative.owner),
    tasks: initiative.tasks.length,
    tasksDone: initiative.tasks.filter((t) => work.tasks[t]?.status === 'done').length,
    createdAt: iso(initiative.createdAt),
    updatedAt: iso(initiative.updatedAt),
  };
}

function initiativeTree(company: HostedCompany, initiative: InitiativeRecord): InitiativeTree {
  const { work } = company.runner.state;
  return {
    ...initiativeSummary(company, initiative),
    taskList: initiative.tasks
      .map((id) => work.tasks[id])
      .filter((t): t is TaskRecord => t !== undefined)
      .map((t) => taskSummary(company, t)),
  };
}

function taskSummary(company: HostedCompany, task: TaskRecord): TaskSummary {
  const escalation = task.escalations.filter((e) => e.activity === task.activity).at(-1);
  return {
    id: task.id,
    initiative: task.initiative,
    goal: task.goal,
    title: task.title,
    status: task.status,
    assignee: actorRef(company, task.assignee),
    kinds: [...task.kinds],
    gates: [...requiredGates(task)],
    round: task.round,
    due: task.due === null ? null : iso(task.due),
    lastActivityAt: iso(task.lastActivityAt),
    stalled: isOpenTask(task) && missedHeartbeats(task) > 0,
    escalatedTo: escalation && isOpenTask(task) ? actorRef(company, escalation.to) : null,
    createdAt: iso(task.createdAt),
    updatedAt: iso(task.updatedAt),
  };
}

function auditInfo(company: HostedCompany, audit: AuditRecord): AuditInfo {
  return {
    by: actorRef(company, audit.by),
    verdict: audit.verdict,
    notes: audit.notes,
    at: iso(audit.at),
  };
}

function cancellationInfo(
  company: HostedCompany,
  cancellation: Cancellation | null,
): CancellationInfo | null {
  if (!cancellation) return null;
  return {
    item: cancellation.item,
    by: actorRef(company, cancellation.by),
    reason: cancellation.reason,
    at: iso(cancellation.at),
  };
}

function actorRef(company: HostedCompany, actor: string): ActorRef {
  const handle = company.runner.state.org.agents[actor]?.handle;
  return { id: actor, name: handle ? `@${handle}` : actor };
}

const iso = (ts: number): string => new Date(ts).toISOString();
