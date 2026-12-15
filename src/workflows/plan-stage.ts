import { redactGatePayload } from '../gate/redact';
import { untrustedBlock } from '../lib/untrusted-text';
import type { Logger } from '../logging/logger';
import type { Episode } from '../memory/sqlite-store';
import { checkOutput, OUTPUT_SCHEMAS } from '../personas/output-schemas';
import type { AgentRunnerPort } from '../ports/agent-runner';
import type { PersonaRegistry } from '../ports/persona';
import type { WorkflowStepDefinition } from '../ports/workflow';
import type { WorkItem } from '../ports/work-item';
import { agentRunFailure } from '../gateway/engine';
import type { EngineStepResult, StepContext } from './types';

/**
 * Turns on the optional plan stage for one run (ADR 0130, build step 2). Only tests pass it for now: no setting or
 * `factory.json` field reaches it, and there is no gate yet, so an accepted plan goes straight to `implement`.
 */
export interface PlanOptions {
  /** Planner runs allowed; output that is not a valid plan uses one. 1 to 3, default 1. */
  maxAttempts?: number;
}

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

/** A stored plan from the `plan` step's output, or undefined when there is none or it is not a valid plan. */
export function planFromPrevious(previous: Readonly<Record<string, unknown>>): WorkPlan | undefined {
  const parsed = OUTPUT_SCHEMAS['work-plan'].safeParse(previous['plan']);
  return parsed.success ? parsed.data : undefined;
}

export function planPrompt(item: WorkItem, lessons: readonly Episode[]): string {
  const requirements = item.acceptanceCriteria || item.description;
  const lessonLines = lessons.map((lesson) => `- ${lesson.remedy} (seen before: ${lesson.failureReason})`).join('\n');
  return [
    untrustedBlock('ticket', `Ticket ${item.id}: ${item.title}\nRequirements:\n${requirements}`),
    ...(lessons.length === 0 ? [] : ['Lessons from earlier runs in this repository:', untrustedBlock('lessons from earlier runs', lessonLines)]),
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
  workspace: { createReadOnly?(workspacePath: string): Promise<void>; diffAgainstBase(workspacePath: string): Promise<string>; remove(workspacePath: string): Promise<void> };
  personas?: Pick<PersonaRegistry, 'get'>;
}

export interface PlanStageContext {
  item: WorkItem;
  lessons: readonly Episode[];
  tier: 'low' | 'high';
  agentName: string;
  /** Where the temporary read-only checkout goes; it is removed before the step returns. */
  planPath: string;
  log: Pick<Logger, 'warn'>;
}

/**
 * One planner run in a temporary detached checkout of the base branch. The run is refused when the persona may write
 * files or when it leaves a change behind. Output that is not a valid `work-plan` uses an attempt. The accepted plan
 * is masked by the gate redactor before it becomes the step output.
 */
export async function runPlanStep(deps: PlanStageDeps, context: PlanStageContext, input: StepContext): Promise<EngineStepResult> {
  const persona = PLAN_PERSONA;
  if (deps.personas?.get(persona)?.allowedTools.includes('write-file') === true) {
    return { status: 'failed', reason: `the ${persona} persona lists write-file, but a plan run must be read-only. Fix: remove write-file from allowedTools in the ${persona} persona file`, retryable: false };
  }
  const createReadOnly = deps.workspace.createReadOnly?.bind(deps.workspace);
  if (createReadOnly === undefined) return { status: 'failed', reason: 'the workspace cannot make a read-only checkout for the planner', retryable: false };
  const gate = await input.hook('beforeAgentRun');
  if (gate.blocked) return { status: 'blocked', reason: gate.reason };
  try {
    await createReadOnly(context.planPath);
    const run = await deps.launchAgent({ agentName: context.agentName, taskInstruction: planPrompt(context.item, context.lessons), workspacePath: context.planPath, tier: context.tier, role: 'plan', persona, captureOutput: true, onOutput: input.heartbeat, signal: input.signal });
    const failure = agentRunFailure(run, persona);
    if (failure?.status === 'stopped') return { status: 'failed', reason: failure.reason, retryable: false };
    if (failure) return { status: 'failed', reason: failure.reason };
    if ((await deps.workspace.diffAgainstBase(context.planPath)).trim() !== '') return { status: 'failed', reason: `the ${persona} changed files in its read-only checkout; a plan run must not edit`, retryable: false };
    const plan = extractPlan(run.status === 'ok' ? (run.output ?? '') : '');
    if (plan === undefined) return { status: 'failed', reason: 'the planner did not answer with a valid work-plan object' };
    return { status: 'done', output: redactGatePayload(plan) };
  } finally {
    await deps.workspace.remove(context.planPath).catch((error: unknown) => {
      context.log.warn({ reason: error instanceof Error ? error.message : 'unknown' }, 'plan checkout cleanup failed');
    });
  }
}
