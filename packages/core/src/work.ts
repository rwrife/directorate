import {
  ACCEPTANCE_GATE,
  type Actor,
  type AuditVerdict,
  agentOffboardedPayloadSchema,
  agentSleptPayloadSchema,
  type EscalationReason,
  EVENT_TYPES,
  type EventDraft,
  type GoalStatus,
  goalSetPayloadSchema,
  goalSignedOffPayloadSchema,
  type InitiativeStatus,
  initiativeCreatedPayloadSchema,
  parsePayload,
  type ReviewVerdict,
  reviewSubmittedPayloadSchema,
  type SignedEvent,
  type TaskStatus,
  THRASH_ROUNDS,
  taskCreatedPayloadSchema,
  taskEscalatedPayloadSchema,
  taskStalledPayloadSchema,
  taskSubmittedPayloadSchema,
  taskUpdatedPayloadSchema,
  type WorkItemKind,
  type WorkPriority,
  workAuditedPayloadSchema,
  workCancelledPayloadSchema,
  workItemKind,
} from '@directorate/shared';
import type { CompanyDefinition } from './company-definition.js';
import type { OrgState } from './org.js';
import { withDepartmentHint } from './suggest.js';

/**
 * Goals, initiatives and tasks as recorded in the ledger (ADR-0025), with their state machines
 * (docs/DOMAIN-MODEL.md) and the rules about who may change them, checked against the org at the
 * point in the log where each entry applies.
 */

export interface Cancellation {
  /** The item the entry named; children are cancelled with it. */
  readonly item: string;
  readonly by: Actor;
  readonly reason: string;
  readonly entry: string;
  readonly at: number;
}

export interface AuditRecord {
  readonly entry: string;
  readonly by: Actor;
  readonly verdict: AuditVerdict;
  readonly notes: string;
  readonly at: number;
}

export interface SignOffRecord {
  readonly entry: string;
  readonly approved: boolean;
  readonly note: string;
  readonly at: number;
}

interface WorkItem {
  readonly id: string;
  readonly title: string;
  readonly dod: readonly string[];
  readonly cancellation: Cancellation | null;
  readonly createdBy: Actor;
  /** The entry that created the item. */
  readonly entry: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface GoalRecord extends WorkItem {
  readonly outcome: string;
  readonly priority: WorkPriority;
  readonly signOffRequired: boolean;
  /** The CEO when the goal was set, or null if the company had none. */
  readonly owner: string | null;
  readonly status: GoalStatus;
  readonly initiatives: readonly string[];
  readonly audits: readonly AuditRecord[];
  readonly signOffs: readonly SignOffRecord[];
}

export interface InitiativeRecord extends WorkItem {
  readonly goal: string;
  readonly scope: string;
  readonly owner: string;
  readonly status: InitiativeStatus;
  readonly tasks: readonly string[];
  readonly audits: readonly AuditRecord[];
}

export interface TaskUpdateRecord {
  readonly entry: string;
  readonly status: 'in_progress' | 'blocked' | null;
  readonly note: string;
  readonly at: number;
}

export interface SubmissionRecord {
  readonly entry: string;
  readonly round: number;
  readonly summary: string;
  readonly result: string;
  readonly at: number;
}

export interface ReviewRecord {
  readonly entry: string;
  readonly round: number;
  readonly gate: string;
  readonly reviewer: Actor;
  readonly verdict: ReviewVerdict;
  readonly findings: readonly string[];
  readonly at: number;
}

export interface StallRecord {
  readonly entry: string;
  readonly since: number;
  readonly level: number;
  /** The task's activity count when it was recorded. */
  readonly activity: number;
  readonly at: number;
}

export interface EscalationRecord {
  readonly entry: string;
  readonly to: string;
  readonly level: number;
  readonly reason: EscalationReason;
  readonly activity: number;
  readonly at: number;
}

/** A task handed over when the Board offboarded its assignee (ADR-0027). */
export interface HandoffRecord {
  readonly entry: string;
  readonly from: string;
  readonly to: string;
  readonly note: string;
  readonly at: number;
}

export interface TaskRecord extends WorkItem {
  readonly initiative: string;
  readonly goal: string;
  readonly description: string;
  readonly assignee: string;
  readonly kinds: readonly string[];
  /** Departments that must pass it; empty means an acceptance review. */
  readonly gates: readonly string[];
  readonly due: number | null;
  readonly status: TaskStatus;
  /** The latest submission's round; 0 before the first. */
  readonly round: number;
  /** Rounds in which changes were requested. */
  readonly changesRequested: number;
  readonly updates: readonly TaskUpdateRecord[];
  readonly submissions: readonly SubmissionRecord[];
  readonly reviews: readonly ReviewRecord[];
  /** How many times someone has worked on it: creation, updates, submissions and reviews. */
  readonly activity: number;
  readonly lastActivityAt: number;
  readonly stalls: readonly StallRecord[];
  readonly escalations: readonly EscalationRecord[];
  readonly handoffs: readonly HandoffRecord[];
}

/** Why an agent is told about a work entry: what it is expected to do next. */
export type WorkNoticeReason =
  | 'goal_set'
  | 'goal_audit'
  | 'goal_gaps'
  | 'goal_rejected'
  | 'initiative_created'
  | 'initiative_gaps'
  | 'initiative_audit'
  | 'task_assigned'
  | 'changes_requested'
  | 'review_requested'
  | 'task_stalled'
  | 'task_escalated'
  | 'task_handed_over';

/** A work entry that needs an agent's attention and wakes it (ADR-0025). */
export interface WorkNotice {
  readonly entry: string;
  /** The goal, initiative or task it concerns. */
  readonly item: string;
  readonly reason: WorkNoticeReason;
  /** Who wrote the entry. */
  readonly by: Actor;
  readonly at: number;
}

export interface WorkState {
  readonly goals: Readonly<Record<string, GoalRecord>>;
  readonly initiatives: Readonly<Record<string, InitiativeRecord>>;
  readonly tasks: Readonly<Record<string, TaskRecord>>;
  /** Notices each agent has not seen yet, oldest first. A wake that shows them clears them. */
  readonly notices: Readonly<Record<string, readonly WorkNotice[]>>;
}

export const emptyWork = (): WorkState => ({ goals: {}, initiatives: {}, tasks: {}, notices: {} });

export type WorkResult = WorkState | { readonly reject: string };

const OPEN_TASK: readonly TaskStatus[] = ['ready', 'in_progress', 'blocked'];

export const isOpenTask = (task: TaskRecord): boolean =>
  task.status !== 'done' && task.status !== 'cancelled';
export const isOpenInitiative = (initiative: InitiativeRecord): boolean =>
  initiative.status !== 'closed' && initiative.status !== 'cancelled';
export const isOpenGoal = (goal: GoalRecord): boolean =>
  goal.status !== 'closed' && goal.status !== 'cancelled';

/** The company's CEO: the director who reports to the Board. */
export function ceoOf(org: OrgState): string | null {
  const ceos = Object.values(org.agents)
    .filter((a) => a.tier === 1 && a.reportsTo === 'board' && a.status !== 'archived')
    .sort((a, b) => (a.handle < b.handle ? -1 : 1));
  return ceos[0]?.id ?? null;
}

export function headOf(org: OrgState, department: string): string | null {
  const head = org.departments[department]?.head;
  return head ? (org.handles[head] ?? null) : null;
}

export function sponsorOf(org: OrgState, department: string): string | null {
  const sponsor = org.departments[department]?.sponsor;
  return sponsor ? (org.handles[sponsor] ?? null) : null;
}

/** The department an agent heads, if it heads one. */
export function headedDepartment(org: OrgState, agent: string): string | null {
  const record = org.agents[agent];
  if (!record?.department) return null;
  return org.departments[record.department]?.head === record.handle ? record.department : null;
}

const isActive = (org: OrgState, agent: string | null): agent is string =>
  agent !== null && org.agents[agent]?.status === 'active';

/** `@handle` for an agent, or a name for the Board, the system and the Overseer. */
export function actorName(org: OrgState, actor: string): string {
  if (actor === 'board') return 'the Board';
  if (actor === 'system') return 'the system';
  if (actor === 'overseer') return 'the Overseer';
  const agent = org.agents[actor];
  return agent ? `@${agent.handle}` : actor;
}

/** The gates a task must pass: its departments, or acceptance when it has none. */
export function requiredGates(task: TaskRecord): readonly string[] {
  return task.gates.length > 0 ? task.gates : [ACCEPTANCE_GATE];
}

/**
 * Who reviews a gate of a task (ADR-0025): a department's head, or its sponsor when the head is the
 * assignee or not active. Acceptance falls to the task's creator (the initiative owner if the Board
 * created it), then the sponsor of the assignee's department, then the CEO. Null if nobody can; the
 * Board may review any gate.
 */
export function reviewerOf(
  org: OrgState,
  work: WorkState,
  task: TaskRecord,
  gate: string,
): string | null {
  const candidates: (string | null)[] = [];
  if (gate === ACCEPTANCE_GATE) {
    const department = org.agents[task.assignee]?.department ?? null;
    candidates.push(
      task.createdBy === 'board'
        ? (work.initiatives[task.initiative]?.owner ?? null)
        : task.createdBy.startsWith('agt_')
          ? task.createdBy
          : null,
      department ? sponsorOf(org, department) : null,
      ceoOf(org),
    );
  } else {
    candidates.push(headOf(org, gate), sponsorOf(org, gate));
  }
  return candidates.find((c) => c !== task.assignee && isActive(org, c)) ?? null;
}

/**
 * Who audits an initiative (the sponsor of its owner's department, or the CEO) or a goal (the
 * CEO). Null if nobody can; the Board may audit anything.
 */
export function auditorOf(org: OrgState, work: WorkState, item: string): string | null {
  const initiative = work.initiatives[item];
  if (initiative) {
    const department = org.agents[initiative.owner]?.department ?? null;
    const sponsor = department ? sponsorOf(org, department) : null;
    return [sponsor, ceoOf(org)].find((c) => isActive(org, c)) ?? null;
  }
  const ceo = ceoOf(org);
  return work.goals[item] && isActive(org, ceo) ? ceo : null;
}

/** How many heartbeats a task has missed since anyone last worked on it. */
export function missedHeartbeats(task: TaskRecord): number {
  return (
    task.stalls.filter((s) => s.activity === task.activity).length +
    task.escalations.filter((e) => e.reason === 'stalled' && e.activity === task.activity).length
  );
}

export function applyWorkEvent(state: WorkState, org: OrgState, event: SignedEvent): WorkResult {
  switch (event.type) {
    case EVENT_TYPES.goalSet:
      return setGoal(state, org, event);
    case EVENT_TYPES.initiativeCreated:
      return createInitiative(state, org, event);
    case EVENT_TYPES.taskCreated:
      return createTask(state, org, event);
    case EVENT_TYPES.taskUpdated:
      return updateTask(state, org, event);
    case EVENT_TYPES.taskSubmitted:
      return submitTask(state, org, event);
    case EVENT_TYPES.reviewSubmitted:
      return review(state, org, event);
    case EVENT_TYPES.workAudited:
      return audit(state, org, event);
    case EVENT_TYPES.goalSignedOff:
      return signOff(state, org, event);
    case EVENT_TYPES.workCancelled:
      return cancel(state, org, event);
    case EVENT_TYPES.taskStalled:
      return stall(state, org, event);
    case EVENT_TYPES.taskEscalated:
      return escalate(state, org, event);
    case EVENT_TYPES.agentOffboarded:
      return handOver(state, org, event);
    case EVENT_TYPES.agentSlept: {
      // Already checked by the wake reducer.
      const slept = parsePayload(agentSleptPayloadSchema, event.payload);
      return slept.ok ? clearNotices(state, event.actor, slept.value.work ?? []) : state;
    }
    default:
      return state;
  }
}

/**
 * Tells an agent about this entry. Its author is told too: an entry can give it new work, such as a
 * task it assigned itself or a goal audit its own initiative audit led to.
 */
function notify(
  state: WorkState,
  org: OrgState,
  event: SignedEvent,
  agent: string | null | undefined,
  item: string,
  reason: WorkNoticeReason,
): WorkState {
  if (!agent || !org.agents[agent]) return state;
  const notices = state.notices[agent] ?? [];
  if (notices.some((n) => n.entry === event.id && n.item === item)) return state;
  const notice: WorkNotice = { entry: event.id, item, reason, by: event.actor, at: event.ts };
  return { ...state, notices: { ...state.notices, [agent]: [...notices, notice] } };
}

/** Clears notices an agent has seen. Unknown ids are ignored. */
export function clearNotices(
  state: WorkState,
  agent: string,
  entries: readonly string[],
): WorkState {
  const notices = state.notices[agent];
  if (!notices || entries.length === 0) return state;
  const seen = new Set(entries);
  const left = notices.filter((n) => !seen.has(n.entry));
  if (left.length === notices.length) return state;
  const { [agent]: _cleared, ...others } = state.notices;
  return { ...state, notices: left.length > 0 ? { ...others, [agent]: left } : others };
}

/**
 * Drops notices about items no one needs to act on any more: all of them, or only those for the
 * given reasons.
 */
function forget(
  state: WorkState,
  items: readonly string[],
  reasons?: readonly WorkNoticeReason[],
): WorkState {
  if (items.length === 0) return state;
  const done = new Set(items);
  let notices = state.notices;
  for (const [agent, list] of Object.entries(state.notices)) {
    const left = list.filter((n) => !done.has(n.item) || (reasons && !reasons.includes(n.reason)));
    if (left.length === list.length) continue;
    const { [agent]: _forgotten, ...others } = notices;
    notices = left.length > 0 ? { ...others, [agent]: left } : others;
  }
  return notices === state.notices ? state : { ...state, notices };
}

/**
 * Checks a work entry before it is written, by applying it to the current state, so callers can
 * refuse a bad request instead of writing an entry that would be rejected. Null if it would apply.
 */
export function workDenial(
  org: OrgState,
  work: WorkState,
  draft: EventDraft,
  context: { office: string; ts: number },
): string | null {
  return workBatchDenial(org, work, [draft], context);
}

/** Like `workDenial`, for entries written together: each applies after the ones before it. */
export function workBatchDenial(
  org: OrgState,
  work: WorkState,
  drafts: readonly EventDraft[],
  context: { office: string; ts: number },
): string | null {
  let state = work;
  for (const [index, draft] of drafts.entries()) {
    const event = {
      type: draft.type,
      actor: draft.actor,
      payload: draft.payload,
      office: context.office,
      ts: context.ts,
      id: index.toString(16).padStart(64, '0'),
    } as SignedEvent;
    const result = applyWorkEvent(state, org, event);
    if ('reject' in result) return result.reject;
    state = result;
  }
  return null;
}

/** Ids shorter than this are not accepted as prefixes. */
export const WORK_REF_MIN = 8;

export type WorkRefResult =
  | { readonly ok: true; readonly id: string }
  | { readonly ok: false; readonly reason: string; readonly ambiguous: boolean };

/** Finds a goal, initiative or task by its id or a unique prefix of at least 8 characters. */
export function resolveWorkRef(work: WorkState, kind: WorkItemKind, ref: string): WorkRefResult {
  const records: Readonly<Record<string, unknown>> =
    kind === 'goal' ? work.goals : kind === 'initiative' ? work.initiatives : work.tasks;
  if (records[ref]) return { ok: true, id: ref };
  const matches =
    ref.length >= WORK_REF_MIN ? Object.keys(records).filter((id) => id.startsWith(ref)) : [];
  if (matches.length === 1) return { ok: true, id: matches[0] as string };
  return matches.length > 1
    ? {
        ok: false,
        reason: `"${ref}" matches ${matches.length} ${kind}s; use more of the id`,
        ambiguous: true,
      }
    : { ok: false, reason: `There is no ${kind} "${ref}"`, ambiguous: false };
}

/**
 * The gates a new task must pass (ADR-0025): every department whose review gate applies to one of
 * its kinds, plus the departments named, sorted. Named departments must exist.
 */
export function resolveTaskGates(
  definition: CompanyDefinition,
  org: OrgState,
  kinds: readonly string[],
  named: readonly string[],
):
  | { readonly ok: true; readonly gates: string[] }
  | { readonly ok: false; readonly reason: string } {
  const unknown = named.filter((gate) => !org.departments[gate]);
  if (unknown.length > 0) {
    const reason = `There is no department "${unknown.join('", "')}"`;
    return { ok: false, reason: withDepartmentHint(org, reason, unknown[0] as string) };
  }
  const matched = definition.departments
    .filter((d) => org.departments[d.config.id])
    .filter((d) => d.config.review_gate?.applies_to.some((kind) => kinds.includes(kind)))
    .map((d) => d.config.id);
  return { ok: true, gates: [...new Set([...matched, ...named])].sort() };
}

/**
 * Who a stalled task escalates to, one per missed heartbeat after the first (ADR-0025): its
 * creator, then the sponsor of the assignee's department, then the Board. People who are not
 * active, or are the assignee, are skipped, and no one is asked twice.
 */
export function stallEscalationChain(org: OrgState, task: TaskRecord): string[] {
  const department = org.agents[task.assignee]?.department ?? null;
  const people = [task.createdBy, department ? sponsorOf(org, department) : null].filter(
    (c): c is string => c !== task.assignee && isActive(org, c),
  );
  return [...new Set([...people, 'board'])];
}

/**
 * Who a thrashing task escalates to: the sponsor of the assignee's department, then the CEO, then
 * the Board.
 */
export function thrashEscalationTarget(org: OrgState, task: TaskRecord): string {
  const department = org.agents[task.assignee]?.department ?? null;
  const candidates = [department ? sponsorOf(org, department) : null, ceoOf(org)];
  return candidates.find((c) => c !== task.assignee && isActive(org, c)) ?? 'board';
}

/**
 * Who a blocked task escalates to: its creator, or the Board if the Board created it. If the
 * creator is the assignee or not active, the sponsor of the assignee's department, then the CEO,
 * then the Board.
 */
export function blockedEscalationTarget(org: OrgState, task: TaskRecord): string {
  if (task.createdBy === 'board') return 'board';
  const department = org.agents[task.assignee]?.department ?? null;
  const candidates = [task.createdBy, department ? sponsorOf(org, department) : null, ceoOf(org)];
  return candidates.find((c) => c !== task.assignee && isActive(org, c)) ?? 'board';
}

function setGoal(state: WorkState, org: OrgState, event: SignedEvent): WorkResult {
  const parsed = parsePayload(goalSetPayloadSchema, event.payload);
  if (!parsed.ok) return { reject: parsed.reason };
  if (event.actor !== 'board') return { reject: 'Only the Board sets goals' };
  const p = parsed.value;
  if (state.goals[p.goal]) return { reject: 'The goal already exists' };
  const goal: GoalRecord = {
    id: p.goal,
    title: p.title,
    outcome: p.outcome,
    dod: p.dod,
    priority: p.priority,
    signOffRequired: p.signOffRequired,
    owner: ceoOf(org),
    status: 'planned',
    initiatives: [],
    audits: [],
    signOffs: [],
    cancellation: null,
    createdBy: event.actor,
    entry: event.id,
    createdAt: event.ts,
    updatedAt: event.ts,
  };
  return notify(
    { ...state, goals: { ...state.goals, [goal.id]: goal } },
    org,
    event,
    goal.owner,
    goal.id,
    'goal_set',
  );
}

function createInitiative(state: WorkState, org: OrgState, event: SignedEvent): WorkResult {
  const parsed = parsePayload(initiativeCreatedPayloadSchema, event.payload);
  if (!parsed.ok) return { reject: parsed.reason };
  const p = parsed.value;
  if (event.actor !== 'board' && event.actor !== ceoOf(org)) {
    return { reject: 'Only the CEO or the Board creates initiatives' };
  }
  if (state.initiatives[p.initiative]) return { reject: 'The initiative already exists' };
  const goal = state.goals[p.goal];
  if (!goal) return { reject: `There is no goal ${p.goal}` };
  if (goal.status !== 'planned' && goal.status !== 'active') {
    return { reject: `The goal is ${goal.status}` };
  }
  if (!isActive(org, p.owner) || !headedDepartment(org, p.owner)) {
    return { reject: 'The owner must be an active department head' };
  }
  const initiative: InitiativeRecord = {
    id: p.initiative,
    goal: goal.id,
    title: p.title,
    scope: p.scope,
    dod: p.dod,
    owner: p.owner,
    status: 'planned',
    tasks: [],
    audits: [],
    cancellation: null,
    createdBy: event.actor,
    entry: event.id,
    createdAt: event.ts,
    updatedAt: event.ts,
  };
  const after: WorkState = {
    ...state,
    goals: {
      ...state.goals,
      [goal.id]: {
        ...goal,
        status: 'active',
        initiatives: [...goal.initiatives, initiative.id],
        updatedAt: event.ts,
      },
    },
    initiatives: { ...state.initiatives, [initiative.id]: initiative },
  };
  return notify(after, org, event, initiative.owner, initiative.id, 'initiative_created');
}

/** Who may create tasks under an initiative, besides the Board. */
function taskCreators(org: OrgState, initiative: InitiativeRecord): (string | null)[] {
  const department = org.agents[initiative.owner]?.department ?? null;
  return [initiative.owner, department ? sponsorOf(org, department) : null, ceoOf(org)];
}

function createTask(state: WorkState, org: OrgState, event: SignedEvent): WorkResult {
  const parsed = parsePayload(taskCreatedPayloadSchema, event.payload);
  if (!parsed.ok) return { reject: parsed.reason };
  const p = parsed.value;
  if (state.tasks[p.task]) return { reject: 'The task already exists' };
  const initiative = state.initiatives[p.initiative];
  if (!initiative) return { reject: `There is no initiative ${p.initiative}` };
  if (event.actor !== 'board' && !taskCreators(org, initiative).includes(event.actor)) {
    return {
      reject: `Only the initiative's owner, its department's sponsor, the CEO or the Board creates tasks under it`,
    };
  }
  if (initiative.status !== 'planned' && initiative.status !== 'active') {
    return { reject: `The initiative is ${initiative.status}` };
  }
  const assignee = org.agents[p.assignee];
  if (assignee?.status !== 'active' || assignee.tier === 1) {
    return { reject: 'The assignee must be an active department head or individual contributor' };
  }
  const unknown = p.gates.filter((gate) => !org.departments[gate]);
  if (unknown.length > 0) return { reject: `There is no department "${unknown.join('", "')}"` };
  const task: TaskRecord = {
    id: p.task,
    initiative: initiative.id,
    goal: initiative.goal,
    title: p.title,
    description: p.description,
    dod: p.dod,
    assignee: p.assignee,
    kinds: p.kinds,
    gates: p.gates,
    due: p.due,
    status: 'ready',
    round: 0,
    changesRequested: 0,
    updates: [],
    submissions: [],
    reviews: [],
    activity: 1,
    lastActivityAt: event.ts,
    stalls: [],
    escalations: [],
    handoffs: [],
    cancellation: null,
    createdBy: event.actor,
    entry: event.id,
    createdAt: event.ts,
    updatedAt: event.ts,
  };
  const after: WorkState = {
    ...state,
    initiatives: {
      ...state.initiatives,
      [initiative.id]: {
        ...initiative,
        status: 'active',
        tasks: [...initiative.tasks, task.id],
        updatedAt: event.ts,
      },
    },
    tasks: { ...state.tasks, [task.id]: task },
  };
  return notify(after, org, event, task.assignee, task.id, 'task_assigned');
}

/**
 * Moves an offboarded agent's open tasks to its successor, who is told with the handoff note, and
 * drops the notices it had not seen (ADR-0027). Its goals and initiatives, which only directors
 * and heads own, cannot be handed over yet.
 */
function handOver(state: WorkState, org: OrgState, event: SignedEvent): WorkResult {
  const parsed = parsePayload(agentOffboardedPayloadSchema, event.payload);
  // Already checked by the org reducer.
  if (!parsed.ok) return state;
  const { agent, successor, handoff } = parsed.value;
  const owned = [...Object.values(state.goals), ...Object.values(state.initiatives)].filter(
    (item) =>
      item.owner === agent && ('initiatives' in item ? isOpenGoal(item) : isOpenInitiative(item)),
  );
  if (owned.length > 0) {
    return {
      reject: `${actorName(org, agent)} owns open goals or initiatives, so it cannot be offboarded yet`,
    };
  }
  const tasks = Object.values(state.tasks).filter((t) => t.assignee === agent && isOpenTask(t));
  if (tasks.length > 0 && org.agents[successor]?.tier === 1) {
    return { reject: 'A director cannot take over tasks: name a successor in the department' };
  }
  const { [agent]: _dropped, ...notices } = state.notices;
  let after: WorkState = { ...state, notices };
  for (const task of tasks) {
    const handoffRecord: HandoffRecord = {
      entry: event.id,
      from: agent,
      to: successor,
      note: handoff,
      at: event.ts,
    };
    after = putTask(after, {
      ...worked(task, event.ts),
      assignee: successor,
      handoffs: [...task.handoffs, handoffRecord],
    });
    after = notify(after, org, event, successor, task.id, 'task_handed_over');
  }
  return after;
}

/** Records that someone worked on a task, which clears any stall. */
function worked(task: TaskRecord, at: number): TaskRecord {
  return { ...task, activity: task.activity + 1, lastActivityAt: at, updatedAt: at };
}

const putTask = (state: WorkState, task: TaskRecord): WorkState => ({
  ...state,
  tasks: { ...state.tasks, [task.id]: task },
});

function assigneeTask(
  state: WorkState,
  org: OrgState,
  event: SignedEvent,
  id: string,
): TaskRecord | { reject: string } {
  const task = state.tasks[id];
  if (!task) return { reject: `There is no task ${id}` };
  if (event.actor !== task.assignee) {
    return { reject: `Only the assignee, ${actorName(org, task.assignee)}, works on the task` };
  }
  if (!OPEN_TASK.includes(task.status)) return { reject: `The task is ${task.status}` };
  return task;
}

function updateTask(state: WorkState, org: OrgState, event: SignedEvent): WorkResult {
  const parsed = parsePayload(taskUpdatedPayloadSchema, event.payload);
  if (!parsed.ok) return { reject: parsed.reason };
  const p = parsed.value;
  const task = assigneeTask(state, org, event, p.task);
  if ('reject' in task) return task;
  const update: TaskUpdateRecord = {
    entry: event.id,
    status: p.status,
    note: p.note,
    at: event.ts,
  };
  return putTask(state, {
    ...worked(task, event.ts),
    status: p.status ?? task.status,
    updates: [...task.updates, update],
  });
}

function submitTask(state: WorkState, org: OrgState, event: SignedEvent): WorkResult {
  const parsed = parsePayload(taskSubmittedPayloadSchema, event.payload);
  if (!parsed.ok) return { reject: parsed.reason };
  const p = parsed.value;
  const task = assigneeTask(state, org, event, p.task);
  if ('reject' in task) return task;
  if (p.round !== task.round + 1) return { reject: `Expected round ${task.round + 1}` };
  const submission: SubmissionRecord = {
    entry: event.id,
    round: p.round,
    summary: p.summary,
    result: p.result,
    at: event.ts,
  };
  const submitted: TaskRecord = {
    ...worked(task, event.ts),
    status: 'in_review',
    round: p.round,
    submissions: [...task.submissions, submission],
  };
  let after = putTask(state, submitted);
  for (const gate of requiredGates(submitted)) {
    const reviewer = reviewerOf(org, after, submitted, gate);
    after = notify(after, org, event, reviewer, task.id, 'review_requested');
  }
  return after;
}

function review(state: WorkState, org: OrgState, event: SignedEvent): WorkResult {
  const parsed = parsePayload(reviewSubmittedPayloadSchema, event.payload);
  if (!parsed.ok) return { reject: parsed.reason };
  const p = parsed.value;
  const task = state.tasks[p.task];
  if (!task) return { reject: `There is no task ${p.task}` };
  if (!requiredGates(task).includes(p.gate)) {
    return { reject: `"${p.gate}" is not a gate of this task` };
  }
  if (event.actor !== 'board') {
    const reviewer = reviewerOf(org, state, task, p.gate);
    if (event.actor !== reviewer) {
      return {
        reject: reviewer
          ? `${actorName(org, reviewer)} reviews the ${p.gate} gate of this task`
          : `Only the Board can review the ${p.gate} gate of this task`,
      };
    }
  }
  if (!isOpenTask(task)) return { reject: `The task is ${task.status}` };
  if (task.round === 0) return { reject: 'The task has not been submitted' };
  if (p.round !== task.round) {
    return {
      reject:
        p.round < task.round
          ? 'The review is for an earlier round'
          : 'The task has not been submitted for that round',
    };
  }
  const reviews = task.reviews.filter((r) => r.round === task.round);
  if (reviews.some((r) => r.gate === p.gate)) {
    return { reject: `The ${p.gate} gate was already reviewed in this round` };
  }
  const record: ReviewRecord = {
    entry: event.id,
    round: p.round,
    gate: p.gate,
    reviewer: event.actor,
    verdict: p.verdict,
    findings: p.findings,
    at: event.ts,
  };
  let next: TaskRecord = { ...worked(task, event.ts), reviews: [...task.reviews, record] };
  // Late reviews of a round that already failed are kept but change nothing else.
  if (task.status === 'in_review') {
    if (p.verdict === 'changes_requested') {
      next = { ...next, status: 'in_progress', changesRequested: task.changesRequested + 1 };
    } else {
      const passed = new Set(
        [...reviews, record].filter((r) => r.verdict === 'passed').map((r) => r.gate),
      );
      if (requiredGates(task).every((gate) => passed.has(gate))) next = { ...next, status: 'done' };
    }
  }
  const after = putTask(state, next);
  if (next.status === 'done') {
    return settleInitiative(forget(after, [task.id]), org, event, task.initiative);
  }
  if (task.status !== 'in_review' || next.status !== 'in_progress') return after;
  // The round failed: the other gates need not review it.
  const failed = forget(after, [task.id], ['review_requested']);
  return notify(failed, org, event, task.assignee, task.id, 'changes_requested');
}

/** Moves an active initiative to auditing once all its tasks are finished and one is done. */
function settleInitiative(
  state: WorkState,
  org: OrgState,
  event: SignedEvent,
  id: string,
): WorkState {
  const initiative = state.initiatives[id];
  if (initiative?.status !== 'active') return state;
  const tasks = initiative.tasks.map((t) => state.tasks[t]);
  if (tasks.some((t) => !t || isOpenTask(t)) || !tasks.some((t) => t?.status === 'done')) {
    return state;
  }
  const after: WorkState = {
    ...state,
    initiatives: {
      ...state.initiatives,
      [id]: { ...initiative, status: 'auditing', updatedAt: event.ts },
    },
  };
  return notify(after, org, event, auditorOf(org, after, id), id, 'initiative_audit');
}

/** The goal a goal, initiative or task belongs to; null for anything else. */
export function goalOf(state: WorkState, id: string): string | null {
  if (state.goals[id]) return id;
  return state.initiatives[id]?.goal ?? state.tasks[id]?.goal ?? null;
}

/** Whether a goal, initiative or task still needs anyone to act on it. */
export function isOpenItem(state: WorkState, id: string): boolean {
  const goal = state.goals[id];
  if (goal) return isOpenGoal(goal);
  const initiative = state.initiatives[id];
  if (initiative) return isOpenInitiative(initiative);
  const task = state.tasks[id];
  return task ? isOpenTask(task) : false;
}

/** Moves an active goal to auditing once all its initiatives are finished and one is closed. */
function settleGoal(state: WorkState, org: OrgState, event: SignedEvent, id: string): WorkState {
  const goal = state.goals[id];
  if (goal?.status !== 'active') return state;
  const initiatives = goal.initiatives.map((i) => state.initiatives[i]);
  if (
    initiatives.some((i) => !i || isOpenInitiative(i)) ||
    !initiatives.some((i) => i?.status === 'closed')
  ) {
    return state;
  }
  const after: WorkState = {
    ...state,
    goals: { ...state.goals, [id]: { ...goal, status: 'auditing', updatedAt: event.ts } },
  };
  return notify(after, org, event, auditorOf(org, after, id), id, 'goal_audit');
}

function audit(state: WorkState, org: OrgState, event: SignedEvent): WorkResult {
  const parsed = parsePayload(workAuditedPayloadSchema, event.payload);
  if (!parsed.ok) return { reject: parsed.reason };
  const p = parsed.value;
  const item = state.initiatives[p.item] ?? state.goals[p.item];
  if (!item) return { reject: `There is no ${workItemKind(p.item)} ${p.item}` };
  if (event.actor !== 'board') {
    const auditor = auditorOf(org, state, p.item);
    if (event.actor !== auditor) {
      return {
        reject: auditor ? `${actorName(org, auditor)} audits it` : 'Only the Board can audit it',
      };
    }
  }
  if (item.status !== 'auditing') return { reject: `It is ${item.status}, not auditing` };
  const record: AuditRecord = {
    entry: event.id,
    by: event.actor,
    verdict: p.verdict,
    notes: p.notes,
    at: event.ts,
  };
  // Whoever audited, the audit is done.
  const audited = forget(state, [p.item], ['initiative_audit', 'goal_audit']);
  const initiative = audited.initiatives[p.item];
  if (initiative) {
    const status = p.verdict === 'passed' ? 'closed' : 'active';
    const after: WorkState = {
      ...audited,
      initiatives: {
        ...state.initiatives,
        [initiative.id]: {
          ...initiative,
          status,
          audits: [...initiative.audits, record],
          updatedAt: event.ts,
        },
      },
    };
    return status === 'closed'
      ? settleGoal(forget(after, [initiative.id]), org, event, initiative.goal)
      : notify(after, org, event, initiative.owner, initiative.id, 'initiative_gaps');
  }
  const goal = audited.goals[p.item] as GoalRecord;
  const status: GoalStatus =
    p.verdict === 'gaps' ? 'active' : goal.signOffRequired ? 'awaiting_sign_off' : 'closed';
  const after: WorkState = {
    ...audited,
    goals: {
      ...state.goals,
      [goal.id]: { ...goal, status, audits: [...goal.audits, record], updatedAt: event.ts },
    },
  };
  if (status === 'active')
    return notify(after, org, event, goalOwner(org, goal), goal.id, 'goal_gaps');
  return status === 'closed' ? forget(after, [goal.id]) : after;
}

/** Who plans a goal: its owner, or the CEO if it had none. */
function goalOwner(org: OrgState, goal: GoalRecord): string | null {
  return goal.owner ?? ceoOf(org);
}

function signOff(state: WorkState, org: OrgState, event: SignedEvent): WorkResult {
  const parsed = parsePayload(goalSignedOffPayloadSchema, event.payload);
  if (!parsed.ok) return { reject: parsed.reason };
  const p = parsed.value;
  if (event.actor !== 'board') return { reject: 'Only the Board signs off goals' };
  const goal = state.goals[p.goal];
  if (!goal) return { reject: `There is no goal ${p.goal}` };
  if (goal.status !== 'awaiting_sign_off') {
    return { reject: `The goal is ${goal.status}, not awaiting sign-off` };
  }
  const record: SignOffRecord = {
    entry: event.id,
    approved: p.approved,
    note: p.note,
    at: event.ts,
  };
  const after: WorkState = {
    ...state,
    goals: {
      ...state.goals,
      [goal.id]: {
        ...goal,
        status: p.approved ? 'closed' : 'active',
        signOffs: [...goal.signOffs, record],
        updatedAt: event.ts,
      },
    },
  };
  return p.approved
    ? forget(after, [goal.id])
    : notify(after, org, event, goalOwner(org, goal), goal.id, 'goal_rejected');
}

function cancel(state: WorkState, org: OrgState, event: SignedEvent): WorkResult {
  const parsed = parsePayload(workCancelledPayloadSchema, event.payload);
  if (!parsed.ok) return { reject: parsed.reason };
  const p = parsed.value;
  const kind = workItemKind(p.item);
  const cancellation: Cancellation = {
    item: p.item,
    by: event.actor,
    reason: p.reason,
    entry: event.id,
    at: event.ts,
  };
  const ceo = ceoOf(org);
  const isBoard = event.actor === 'board';
  if (kind === 'goal') {
    const goal = state.goals[p.item];
    if (!goal) return { reject: `There is no goal ${p.item}` };
    if (!isBoard) return { reject: 'Only the Board cancels goals' };
    if (!isOpenGoal(goal)) return { reject: `The goal is ${goal.status}` };
    let next = state;
    for (const id of goal.initiatives) next = cancelInitiative(next, id, cancellation);
    next = {
      ...next,
      goals: {
        ...next.goals,
        [goal.id]: { ...goal, status: 'cancelled', cancellation, updatedAt: event.ts },
      },
    };
    return forget(next, cancelledBy(next, event.id));
  }
  if (kind === 'initiative') {
    const initiative = state.initiatives[p.item];
    if (!initiative) return { reject: `There is no initiative ${p.item}` };
    if (!isBoard && event.actor !== ceo) {
      return { reject: 'Only the CEO or the Board cancels initiatives' };
    }
    if (!isOpenInitiative(initiative)) return { reject: `The initiative is ${initiative.status}` };
    const next = cancelInitiative(state, initiative.id, cancellation);
    return settleGoal(forget(next, cancelledBy(next, event.id)), org, event, initiative.goal);
  }
  const task = state.tasks[p.item];
  if (!task) return { reject: `There is no task ${p.item}` };
  const owner = state.initiatives[task.initiative]?.owner;
  if (!isBoard && event.actor !== ceo && event.actor !== owner) {
    return { reject: "Only the initiative's owner, the CEO or the Board cancels its tasks" };
  }
  if (!isOpenTask(task)) return { reject: `The task is ${task.status}` };
  const next = forget(cancelTask(state, task.id, cancellation), [task.id]);
  return settleInitiative(next, org, event, task.initiative);
}

/** The items a cancellation entry cancelled. */
function cancelledBy(state: WorkState, entry: string): string[] {
  return [
    ...Object.values(state.goals),
    ...Object.values(state.initiatives),
    ...Object.values(state.tasks),
  ]
    .filter((item) => item.cancellation?.entry === entry)
    .map((item) => item.id);
}

function cancelTask(state: WorkState, id: string, cancellation: Cancellation): WorkState {
  const task = state.tasks[id];
  if (!task || !isOpenTask(task)) return state;
  return putTask(state, { ...task, status: 'cancelled', cancellation, updatedAt: cancellation.at });
}

function cancelInitiative(state: WorkState, id: string, cancellation: Cancellation): WorkState {
  const initiative = state.initiatives[id];
  if (!initiative || !isOpenInitiative(initiative)) return state;
  let next = state;
  for (const task of initiative.tasks) next = cancelTask(next, task, cancellation);
  return {
    ...next,
    initiatives: {
      ...next.initiatives,
      [id]: { ...initiative, status: 'cancelled', cancellation, updatedAt: cancellation.at },
    },
  };
}

/** The task a system entry is about, if the entry may be recorded about it. */
function systemTask(
  state: WorkState,
  org: OrgState,
  event: SignedEvent,
  id: string,
): TaskRecord | { reject: string } {
  if (event.actor !== 'system') return { reject: 'Only the system records stalls and escalations' };
  const task = state.tasks[id];
  if (!task) return { reject: `There is no task ${id}` };
  if (!isOpenTask(task)) return { reject: `The task is ${task.status}` };
  // One office decides, so two offices never raise the same stall (ADR-0025).
  if (event.office !== org.agents[task.assignee]?.homeOffice) {
    return { reject: "Only the assignee's home office records stalls and escalations" };
  }
  return task;
}

function stall(state: WorkState, org: OrgState, event: SignedEvent): WorkResult {
  const parsed = parsePayload(taskStalledPayloadSchema, event.payload);
  if (!parsed.ok) return { reject: parsed.reason };
  const p = parsed.value;
  const task = systemTask(state, org, event, p.task);
  if ('reject' in task) return task;
  if (task.status !== 'ready' && task.status !== 'in_progress') {
    return { reject: `A ${task.status} task does not stall` };
  }
  if (p.since !== task.lastActivityAt) return { reject: 'The task has had activity since' };
  if (missedHeartbeats(task) > 0) return { reject: 'The task is already stalled' };
  if (p.level !== 1) return { reject: 'A stall starts at level 1' };
  const record: StallRecord = {
    entry: event.id,
    since: p.since,
    level: p.level,
    activity: task.activity,
    at: event.ts,
  };
  const after = putTask(state, { ...task, stalls: [...task.stalls, record], updatedAt: event.ts });
  return notify(after, org, event, task.assignee, task.id, 'task_stalled');
}

function escalate(state: WorkState, org: OrgState, event: SignedEvent): WorkResult {
  const parsed = parsePayload(taskEscalatedPayloadSchema, event.payload);
  if (!parsed.ok) return { reject: parsed.reason };
  const p = parsed.value;
  const task = systemTask(state, org, event, p.task);
  if ('reject' in task) return task;
  if (p.to !== 'board' && !org.agents[p.to]) return { reject: `There is no agent ${p.to}` };
  const already = task.escalations.some(
    (e) => e.reason === p.reason && e.activity === task.activity && e.level === p.level,
  );
  if (already) return { reject: 'The task was already escalated' };
  switch (p.reason) {
    case 'stalled': {
      const missed = missedHeartbeats(task);
      if (missed === 0) return { reject: 'The task is not stalled' };
      if (p.level !== missed) return { reject: `Expected escalation level ${missed}` };
      break;
    }
    case 'blocked':
      if (task.status !== 'blocked') return { reject: 'The task is not blocked' };
      break;
    case 'thrash':
      if (task.changesRequested <= THRASH_ROUNDS) {
        return { reject: `Changes were requested in only ${task.changesRequested} rounds` };
      }
      break;
  }
  const record: EscalationRecord = {
    entry: event.id,
    to: p.to,
    level: p.level,
    reason: p.reason,
    activity: task.activity,
    at: event.ts,
  };
  const after = putTask(state, {
    ...task,
    escalations: [...task.escalations, record],
    updatedAt: event.ts,
  });
  return notify(after, org, event, p.to, task.id, 'task_escalated');
}
