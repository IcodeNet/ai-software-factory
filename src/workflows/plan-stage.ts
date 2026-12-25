import { redactGatePayload } from '../gate/redact';
import { GATE_APPROVER_ROLE, type GateStore } from '../gate/types';
import { newGateId } from '../gate/sqlite-gate-store';
import { redactWorkEvent } from '../hooks/redact';
import { untrustedBlock } from '../lib/untrusted-text';
import type { Logger } from '../logging/logger';
import type { Episode } from '../memory/sqlite-store';
import { checkOutput, OUTPUT_SCHEMAS } from '../personas/output-schemas';
import type { AgentRunnerPort } from '../ports/agent-runner';
import { GateRefusedError, type Gate } from '../ports/gate';
import type { NotifyPort } from '../ports/notify';
import type { PersonaRegistry } from '../ports/persona';
import type { WorkflowStepDefinition } from '../ports/workflow';
import type { WorkItem } from '../ports/work-item';
import { agentRunFailure } from '../gateway/engine';
import type { EngineStepResult, StepContext } from './types';

/** Where an accepted plan waits for a person: the `work-plan` gate (ADR 0130, build step 3). */
export interface PlanGateOptions {
  store: Pick<GateStore, 'open' | 'latestFor' | 'get' | 'resumePoint'>;
  /** True once a confirmed gate's resume job has finished; unset means a confirmed gate is never waited on again. */
  resumeFinished?: (gateId: string) => Promise<boolean>;
  /** Hours until the gate expires; the store refuses anything to do with it after that. */
  expiryHours: number;
  /** Sends "a plan waits for review"; unset sends nothing. */
  notify?: NotifyPort;
  /** Which round of changes this gate is and how many are allowed; kept in the resume point, never read from a request. Default round 0 of 0. */
  round?: PlanRound;
}

/** A plan gate's place in the "changes requested" loop (ADR 0130, step 4). */
export interface PlanRound {
  /** Change requests used before this gate; 0 for the first plan. */
  revision: number;
  /** How many a person may ask for, 0 to 2 (`plan.maxRevisions`). */
  maxRevisions: number;
}

/**
 * Turns on the optional plan stage for one run (ADR 0130). The gateway passes it only for webhook tickets, and always
 * with `gate`; without `gate`, which only tests do, an accepted plan goes straight to `implement`.
 */
export interface PlanOptions {
  /** Planner runs allowed; output that is not a valid plan uses one. 1 to 3, default 1. */
  maxAttempts?: number;
  gate?: PlanGateOptions;
  /** A reviewer's reason for asking for changes; it reaches the planner as untrusted text (ADR 0127). */
  feedback?: string;
}

/** The gate item type a plan is reviewed as; its gate holds the one plan, so a reviewer edits it and cannot add another. */
export const WORK_PLAN_TYPE = 'work-plan';

/** The step id and persona are fixed in code, so no data can point the plan stage at a persona that edits files. */
export const PLAN_PERSONA = 'planner';

export const PLAN_STEP: WorkflowStepDefinition = { id: 'plan', persona: PLAN_PERSONA, hookPoints: ['beforeAgentRun'] };

export type WorkPlan = { steps: { summary: string; files: string[] }[]; risks: string[] };

const MAX_JSON_STARTS = 50;

/** The planner prints prose around its answer, so the plan is the last JSON object in the text that fits the schema. */
export function extractPlan(text: string): WorkPlan | undefined {
  const end = text.lastIndexOf('}');
  let tried = 0;
  for (let start = text.lastIndexOf('{'); start >= 0 && tried < MAX_JSON_STARTS; start = text.lastIndexOf('{', start - 1), tried++) {
    if (end <= start) continue;
    let candidate: unknown;
    try {
      candidate = JSON.parse(text.slice(start, end + 1));
    } catch {
      continue;
    }
    const checked = checkOutput('work-plan', candidate);
    if (checked.ok) return checked.value as WorkPlan;
  }
  return undefined;
}

/** A stored plan from the `plan` step's output, or undefined when there is none. One that is there but unreadable is dropped with a warning naming only the step. */
export function planFromPrevious(previous: Readonly<Record<string, unknown>>, log?: Pick<Logger, 'warn'>): WorkPlan | undefined {
  const parsed = OUTPUT_SCHEMAS['work-plan'].safeParse(previous['plan']);
  if (!parsed.success && previous['plan'] !== undefined) log?.warn({ stepId: 'plan' }, 'an earlier step output could not be read; using the default');
  return parsed.success ? parsed.data : undefined;
}

export function planPrompt(item: WorkItem, lessons: readonly Episode[], feedback?: string): string {
  const requirements = item.acceptanceCriteria || item.description;
  const lessonLines = lessons.map((lesson) => `- ${lesson.remedy} (seen before: ${lesson.failureReason})`).join('\n');
  return [
    untrustedBlock('ticket', `Ticket ${item.id}: ${item.title}\nRequirements:\n${requirements}`),
    ...(lessons.length === 0 ? [] : ['Lessons from earlier runs in this repository:', untrustedBlock('lessons from earlier runs', lessonLines)]),
    ...(feedback === undefined ? [] : ['A person asked for changes to the last plan:', untrustedBlock('reviewer findings', feedback)]),
    'Plan the change. Do not edit any file; a changed file ends the run.',
    'Answer with one JSON object and nothing after it:',
    '{"steps": [{"summary": "what to change", "files": ["path"]}], "risks": ["what could go wrong"]}',
  ].join('\n');
}

/** The plan as the implement agent reads it: model output, so it steers the work but sits in an untrusted block. */
export function planSection(plan: WorkPlan | undefined): string {
  if (plan === undefined) return '';
  const steps = plan.steps.map((step, index) => `${index + 1}. ${step.summary}${step.files.length === 0 ? '' : ` (files: ${step.files.join(', ')})`}`);
  const risks = plan.risks.length === 0 ? [] : ['Risks:', ...plan.risks.map((risk) => `- ${risk}`)];
  return `\nA plan written before any code (a guide, not a rule; the acceptance criteria still decide):\n${untrustedBlock('plan', [...steps, ...risks].join('\n'))}`;
}

export interface PlanStageDeps {
  launchAgent: AgentRunnerPort;
  workspace: { createReadOnly?(workspacePath: string): Promise<string>; readOnlyChanges?(workspacePath: string, head: string): Promise<string[]>; remove(workspacePath: string): Promise<void> };
  personas?: Pick<PersonaRegistry, 'get'>;
}

export interface PlanStageContext {
  item: WorkItem;
  lessons: readonly Episode[];
  tier: 'low' | 'high';
  agentName: string;
  /** The reviewer's reason when this is a revision round. */
  feedback?: string;
  /** Where the temporary read-only checkout goes; it is removed before the step returns. */
  planPath: string;
  log: Pick<Logger, 'warn'>;
}

/** A plan is a JSON list of steps, each naming the files it touches, plus a list of risks: the `work-plan` output schema. */
const NOT_A_PLAN = 'the planner did not answer with a valid plan (a JSON object listing the steps, each with the files it touches, and the risks)';

function refuse(reason: string): EngineStepResult {
  return { status: 'failed', reason, retryable: false };
}

/**
 * One planner run in a temporary detached checkout of the base branch. The run is refused when no persona registry
 * is given (nothing could check the persona), when the persona may write files, or when it leaves a change behind.
 * A refusal from the persona guard ends the step the same way, with no retry; nothing was pushed, so there is no
 * edit to keep out of a quarantine branch. Output that is not a valid plan, before or after masking, uses an attempt.
 * The accepted plan is masked by the gate redactor before it becomes the step output. A checkout that cannot be
 * removed refuses an accepted plan, so no run goes on, or pauses, with it left behind.
 */
export async function runPlanStep(deps: PlanStageDeps, context: PlanStageContext, input: StepContext): Promise<EngineStepResult> {
  const persona = PLAN_PERSONA;
  if (deps.personas === undefined) return refuse(`the plan step needs the persona registry to check that the ${persona} persona cannot write files. Fix: pass the loaded personas in the pipeline dependencies (\`personas\`)`);
  const allowedTools = deps.personas.get(persona)?.allowedTools;
  if (allowedTools === undefined) return refuse(`the ${persona} persona is not loaded. Fix: restore personas/${persona}.md`);
  if (allowedTools.includes('write-file')) return refuse(`the ${persona} persona lists write-file, but a plan run must be read-only. Fix: remove write-file from allowedTools in the ${persona} persona file`);
  const createReadOnly = deps.workspace.createReadOnly?.bind(deps.workspace);
  const readOnlyChanges = deps.workspace.readOnlyChanges?.bind(deps.workspace);
  if (createReadOnly === undefined || readOnlyChanges === undefined) return refuse('the workspace cannot make a read-only checkout for the planner');
  const gate = await input.hook('beforeAgentRun');
  if (gate.blocked) return { status: 'blocked', reason: gate.reason };
  let result: EngineStepResult;
  let removed = true;
  try {
    result = await planInCheckout(deps, context, input, createReadOnly, readOnlyChanges);
  } finally {
    removed = await deps.workspace.remove(context.planPath).then(
      () => true,
      (error: unknown) => {
        context.log.warn({ reason: error instanceof Error ? error.message : 'unknown' }, 'plan checkout cleanup failed');
        return false;
      },
    );
  }
  if (!removed && result.status === 'done') return refuse(`the read-only checkout ${context.planPath} could not be removed, so the run does not go on with it left behind. Fix: remove that folder, then send the ticket again; the next plan run also clears it first`);
  return result;
}

async function planInCheckout(deps: PlanStageDeps, context: PlanStageContext, input: StepContext, createReadOnly: (workspacePath: string) => Promise<string>, readOnlyChanges: (workspacePath: string, head: string) => Promise<string[]>): Promise<EngineStepResult> {
  const persona = PLAN_PERSONA;
  const head = await createReadOnly(context.planPath);
  const run = await deps.launchAgent({ agentName: context.agentName, taskInstruction: planPrompt(context.item, context.lessons, context.feedback), workspacePath: context.planPath, tier: context.tier, role: 'plan', persona, captureOutput: true, onOutput: input.heartbeat, signal: input.signal });
  if (run.status === 'policy_refused') return refuse(`persona policy refused the plan run: ${run.reason}`);
  const failure = agentRunFailure(run, persona);
  if (failure?.status === 'stopped') return refuse(failure.reason);
  if (failure) return { status: 'failed', reason: failure.reason };
  const changes = await readOnlyChanges(context.planPath, head);
  if (changes.length > 0) return refuse(`the ${persona} changed its read-only checkout (${changes.join(', ')}); a plan run must not edit`);
  const plan = extractPlan(run.status === 'ok' ? (run.output ?? '') : '');
  if (plan === undefined) return { status: 'failed', reason: NOT_A_PLAN };
  // Masking can lengthen a line past the schema's limit, and a reviewer must be able to confirm the plan as shown.
  const masked = redactGatePayload(plan);
  if (!checkOutput('work-plan', masked).ok) return { status: 'failed', reason: `${NOT_A_PLAN}, once values that look like secrets or email addresses were masked` };
  return { status: 'done', output: masked };
}

/** Notices about plans waiting for review go to this logical channel; the notify adapter maps it to a real room. */
const PLAN_CHANNEL = 'plans';

export interface PlanGateContext {
  item: WorkItem;
  workflowId: string;
  plan: WorkPlan;
  /** Planner attempts per round, kept for a revision round. */
  maxAttempts: number;
  log: Pick<Logger, 'info' | 'warn'>;
}

/**
 * Opens the `work-plan` gate and pauses the run. The resume point keeps the masked ticket and the triage and recall
 * outputs, so the run can carry on at `implement` once a person confirms. No worktree exists yet, so nothing is left
 * behind while it waits. A notice that fails to send is logged; the gate is still open.
 */
export async function openPlanGate(gate: PlanGateOptions, context: PlanGateContext, input: StepContext): Promise<EngineStepResult> {
  const { item, workflowId } = context;
  const gateId = newGateId(workflowId, item.id);
  const workItem = { id: item.id, title: item.title, description: item.description, acceptanceCriteria: item.acceptanceCriteria, ...(item.origin === undefined ? {} : { origin: item.origin }) };
  try {
    await gate.store.open(
      {
        id: gateId,
        workflowId,
        stepId: PLAN_STEP.id,
        correlationId: input.event.correlationId,
        policy: { requiredApproverRole: GATE_APPROVER_ROLE, expiresAfterHours: gate.expiryHours, requireSecondPerson: false },
        items: [{ id: 'plan', type: WORK_PLAN_TYPE, payload: context.plan, hash: '', origin: 'workflow' }],
      },
      { resume: { workflowId, stepId: PLAN_STEP.id, event: redactWorkEvent(input.event), previous: { triage: input.previous['triage'], recall: input.previous['recall'] }, workItem, plan: { ...(gate.round ?? { revision: 0, maxRevisions: 0 }), maxAttempts: context.maxAttempts }, runId: input.runId } },
    );
  } catch (error) {
    return refuse(`the plan gate could not be opened: ${error instanceof Error ? error.message : 'unknown error'}`);
  }
  if (gate.notify !== undefined) {
    const body = `Gate ${gateId} holds a work plan with ${context.plan.steps.length} step(s). Approve it, or edit it and confirm, before any code is written.`;
    await gate.notify.send({ level: 'action_needed', channel: PLAN_CHANNEL, subject: `Plan for ${item.id} waits for review`, body, correlationId: input.event.correlationId }, input.signal).catch((error: unknown) => {
      context.log.warn({ gateId, reason: error instanceof Error ? error.message : 'unknown' }, 'plan review notice not sent');
    });
  }
  context.log.info({ gateId }, 'work plan waiting at a human gate');
  return { status: 'paused', gateId };
}

/**
 * A reviewer's edit is untrusted text like the planner's own answer (ADR 0127), so every plan on the gate must still be
 * a valid `work-plan` before it is confirmed. The store has already masked the edit; this refuses one of the wrong shape.
 */
export function assertPlansValid(gate: Pick<Gate, 'id' | 'items'>): void {
  for (const item of gate.items.filter((each) => each.type === WORK_PLAN_TYPE)) {
    if (!checkOutput('work-plan', item.payload).ok) throw new GateRefusedError(gate.id, `the plan in item ${item.id} is not a valid work plan (a JSON object listing the steps, each with a summary and the files it touches, and the risks); edit it again before confirming`);
  }
}
