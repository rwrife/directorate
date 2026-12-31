import {
  ACCEPTANCE_GATE,
  type Actor,
  type AuditVerdict,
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
  type WorkPriority,
  workAuditedPayloadSchema,
  workCancelledPayloadSchema,
  workItemKind,
} from '@directorate/shared';
import type { OrgState } from './org.js';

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
}

export interface WorkState {
  readonly goals: Readonly<Record<string, GoalRecord>>;
  readonly initiatives: Readonly<Record<string, InitiativeRecord>>;
  readonly tasks: Readonly<Record<string, TaskRecord>>;
}

export const emptyWork = (): WorkState => ({ goals: {}, initiatives: {}, tasks: {} });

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

/** `@handle` for an agent, or a name for the Board and the system. */
export function actorName(org: OrgState, actor: string): string {
  if (actor === 'board') return 'the Board';
  if (actor === 'system') return 'the system';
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
      return signOff(state, event);
    case EVENT_TYPES.workCancelled:
      return cancel(state, org, event);
    case EVENT_TYPES.taskStalled:
      return stall(state, org, event);
    case EVENT_TYPES.taskEscalated:
      return escalate(state, org, event);
    default:
      return state;
  }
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
  const event = {
    type: draft.type,
    actor: draft.actor,
    payload: draft.payload,
    office: context.office,
    ts: context.ts,
    id: '0'.repeat(64),
  } as SignedEvent;
  const result = applyWorkEvent(work, org, event);
  return 'reject' in result ? result.reject : null;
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
  return { ...state, goals: { ...state.goals, [goal.id]: goal } };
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
  return {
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
    cancellation: null,
    createdBy: event.actor,
    entry: event.id,
    createdAt: event.ts,
    updatedAt: event.ts,
  };
  return {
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
  return putTask(state, {
    ...worked(task, event.ts),
    status: 'in_review',
    round: p.round,
    submissions: [...task.submissions, submission],
  });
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
  return next.status === 'done' ? settleInitiative(after, task.initiative, event.ts) : after;
}

/** Moves an active initiative to auditing once all its tasks are finished and one is done. */
function settleInitiative(state: WorkState, id: string, at: number): WorkState {
  const initiative = state.initiatives[id];
  if (initiative?.status !== 'active') return state;
  const tasks = initiative.tasks.map((t) => state.tasks[t]);
  if (tasks.some((t) => !t || isOpenTask(t)) || !tasks.some((t) => t?.status === 'done')) {
    return state;
  }
  return {
    ...state,
    initiatives: {
      ...state.initiatives,
      [id]: { ...initiative, status: 'auditing', updatedAt: at },
    },
  };
}

/** Moves an active goal to auditing once all its initiatives are finished and one is closed. */
function settleGoal(state: WorkState, id: string, at: number): WorkState {
  const goal = state.goals[id];
  if (goal?.status !== 'active') return state;
  const initiatives = goal.initiatives.map((i) => state.initiatives[i]);
  if (
    initiatives.some((i) => !i || isOpenInitiative(i)) ||
    !initiatives.some((i) => i?.status === 'closed')
  ) {
    return state;
  }
  return {
    ...state,
    goals: { ...state.goals, [id]: { ...goal, status: 'auditing', updatedAt: at } },
  };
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
  const initiative = state.initiatives[p.item];
  if (initiative) {
    const status = p.verdict === 'passed' ? 'closed' : 'active';
    const after: WorkState = {
      ...state,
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
    return status === 'closed' ? settleGoal(after, initiative.goal, event.ts) : after;
  }
  const goal = state.goals[p.item] as GoalRecord;
  const status: GoalStatus =
    p.verdict === 'gaps' ? 'active' : goal.signOffRequired ? 'awaiting_sign_off' : 'closed';
  return {
    ...state,
    goals: {
      ...state.goals,
      [goal.id]: { ...goal, status, audits: [...goal.audits, record], updatedAt: event.ts },
    },
  };
}

function signOff(state: WorkState, event: SignedEvent): WorkResult {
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
  return {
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
    return {
      ...next,
      goals: {
        ...next.goals,
        [goal.id]: { ...goal, status: 'cancelled', cancellation, updatedAt: event.ts },
      },
    };
  }
  if (kind === 'initiative') {
    const initiative = state.initiatives[p.item];
    if (!initiative) return { reject: `There is no initiative ${p.item}` };
    if (!isBoard && event.actor !== ceo) {
      return { reject: 'Only the CEO or the Board cancels initiatives' };
    }
    if (!isOpenInitiative(initiative)) return { reject: `The initiative is ${initiative.status}` };
    return settleGoal(
      cancelInitiative(state, initiative.id, cancellation),
      initiative.goal,
      event.ts,
    );
  }
  const task = state.tasks[p.item];
  if (!task) return { reject: `There is no task ${p.item}` };
  const owner = state.initiatives[task.initiative]?.owner;
  if (!isBoard && event.actor !== ceo && event.actor !== owner) {
    return { reject: "Only the initiative's owner, the CEO or the Board cancels its tasks" };
  }
  if (!isOpenTask(task)) return { reject: `The task is ${task.status}` };
  return settleInitiative(cancelTask(state, task.id, cancellation), task.initiative, event.ts);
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
  return putTask(state, { ...task, stalls: [...task.stalls, record], updatedAt: event.ts });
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
  return putTask(state, {
    ...task,
    escalations: [...task.escalations, record],
    updatedAt: event.ts,
  });
}
