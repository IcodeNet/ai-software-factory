import path from 'node:path';
import { z } from 'zod';
import type { WorkItem } from '../ports/work-item';
import { redactGatePayload, redactGateText } from '../gate/redact';
import type { ConfirmedGateOutput, RuntimeFactory } from '../gate/resume';
import { newGateId } from '../gate/sqlite-gate-store';
import { GATE_APPROVER_ROLE, type GateStore } from '../gate/types';
import { redactText } from '../events/redact';
import { redactWorkEvent } from '../hooks/redact';
import type { Logger } from '../logging/logger';
import { resolveOwner, safeRepoPath, type OwnerResolution } from '../owner/resolvers';
import type { ModelPort } from '../ports/model';
import type { NotifyPort } from '../ports/notify';
import type { OwnerPort } from '../ports/owner';
import type { RetrievedItem, RetrieverPort } from '../ports/retriever';
import type { TicketPort } from '../ports/ticket';
import type { Workflow } from '../ports/workflow';
import type { RedactedWorkEvent, WorkEvent } from '../ports/work-event';
import { formatCitation } from '../retrieval/fts5-retriever';
import { runWorkflow, type RunOptions, type RunResult } from './engine';
import { runTicketToPr, type PipelineDeps, type TicketOutcome } from './ticket-to-pr';
import type { EngineStepResult, StepContext, WorkflowRuntime } from './types';
import { untrustedBlock } from '../lib/untrusted-text';

const DEFECT_CHANNEL = 'defects';
const RETRIEVAL_LIMIT = 8;

export const DEFECT_RESPONDER_ID = 'defect-responder';

/** Every step reads earlier results from `previous` only, so a fresh runtime can pick the run up after a gate. */
export const defectResponderWorkflow: Workflow = {
  id: DEFECT_RESPONDER_ID,
  trigger: { kinds: ['defect'] },
  steps: [
    { id: 'triage', hookPoints: [] },
    { id: 'retrieve', hookPoints: [] },
    { id: 'diagnose', hookPoints: [] },
    { id: 'assign', hookPoints: [] },
    { id: 'suggest', hookPoints: [] },
    { id: 'gate', hookPoints: [], gate: 'fix-approval' },
    { id: 'fix', hookPoints: [] },
  ],
};

export interface DefectFix {
  /** Runs ticket-to-pr for the proposed fix. */
  run(item: WorkItem): Promise<TicketOutcome>;
}

export interface DefectResponderDeps {
  logger: Logger;
  model: Pick<ModelPort, 'complete'>;
  retriever: RetrieverPort;
  owners: readonly OwnerPort[];
  /** Absent until the notify adapters land; the suggestion is then kept in the run output only. */
  notify?: NotifyPort;
  ticket?: TicketPort;
  /** Tracker key to comment on; no key means no ticket comment. */
  ticketRefFor?: (event: RedactedWorkEvent) => string | undefined;
  /** Leave out to turn the gate off; with no gate the fix step never runs. */
  gates?: Pick<GateStore, 'open'>;
  gateExpiryHours: number;
  /** Leave out to make the workflow suggest-only. */
  fix?: DefectFix;
  /** 0..1. A fix is tried only at or above this, and only after a confirmed gate. */
  fixConfidence: number;
  /** Post a notice only when the diagnosis is confident enough to act on; the ticket comment is always written. */
  notifyQuiet?: boolean;
  /** How many diagnoses to ask for at once; each is checked, and the best accepted one wins. */
  hypotheses?: number;
  /** Where a reviewer goes to decide, for example the gate API base URL. */
  gateUrlFor?: (gateId: string) => string;
}

export interface TriageOutput {
  query: string;
  severity: string;
  service?: string;
  environment?: string;
}

export interface RetrieveOutput {
  hits: RetrievedItem[];
}

const claimSchema = z.object({
  text: z.string().min(1).max(2_000),
  /** 1-based numbers of the retrieved hits the claim relies on. */
  citations: z.array(z.number().int().min(1)).max(20).default([]),
  hypothesis: z.boolean().default(false),
});

export const diagnosisSchema = z.object({
  summary: z.string().min(1).max(2_000),
  claims: z.array(claimSchema).min(1).max(20),
  proposal: z.string().min(1).max(4_000),
  files: z.array(z.string().min(1).max(300)).max(50).default([]),
  confidence: z.number().min(0).max(1),
});

export type Diagnosis = z.infer<typeof diagnosisSchema>;

export interface DiagnoseOutput {
  diagnosis: Diagnosis;
  /** Citation strings resolved from the claim numbers, for example `docs/runbooks/cache.md:10-39`. */
  cited: string[];
  provider: string;
}

export interface SuggestOutput {
  body: string;
  delivered: { via: 'ticket' | 'notify'; ok: boolean; ref?: string }[];
}

export type GateStepOutput = { status: 'not_needed'; reason: string };

export type FixOutput = { status: 'not_attempted'; reason: string } | { status: 'attempted'; outcome: TicketOutcome };

export type DiagnosisCheck = { ok: true; diagnosis: Diagnosis; cited: string[] } | { ok: false; reason: string };

/** Models often wrap JSON in a fenced block or add a sentence around it, so the outermost object is taken. */
export function extractJson(text: string): unknown {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) return undefined;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return undefined;
  }
}

/**
 * A diagnosis is accepted only when it cites what was retrieved: every claim that is not marked `hypothesis`
 * must cite at least one hit, every cited number must exist, and at least one claim must be cited.
 */
export function checkDiagnosis(raw: unknown, hits: readonly RetrievedItem[]): DiagnosisCheck {
  const parsed = diagnosisSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, reason: `diagnosis does not match the schema: ${parsed.error.issues.map((issue) => issue.path.join('.') || 'root').join(', ')}` };
  const diagnosis = parsed.data;
  const unknownRefs = diagnosis.claims.flatMap((claim) => claim.citations).filter((ref) => ref > hits.length);
  if (unknownRefs.length > 0) return { ok: false, reason: `diagnosis cites hits that were not retrieved: ${[...new Set(unknownRefs)].join(', ')}` };
  const uncited = diagnosis.claims.filter((claim) => !claim.hypothesis && claim.citations.length === 0).length;
  if (uncited > 0) return { ok: false, reason: `${uncited} claim(s) have no citation and are not marked hypothesis` };
  const refs = [...new Set(diagnosis.claims.flatMap((claim) => claim.citations))].sort((left, right) => left - right);
  if (refs.length === 0) return { ok: false, reason: 'diagnosis cites none of the retrieved hits' };
  const cited = refs.map((ref) => formatCitation(hits[ref - 1] as RetrievedItem));
  /** Claims are renumbered to their place in `cited`, so the numbers a reader sees match the Sources list. */
  const claims = diagnosis.claims.map((claim) => ({ ...claim, citations: claim.citations.map((ref) => refs.indexOf(ref) + 1) }));
  return { ok: true, diagnosis: { ...diagnosis, claims, files: diagnosis.files.flatMap((file) => safeRepoPath(file) ?? []) }, cited };
}

/** The first try keeps the original low temperature; later tries spread out so they are not copies of it. */
export function hypothesisTemperature(index: number): number {
  return index === 0 ? 0.1 : Math.min(0.1 + index * 0.25, 1);
}

/** Highest confidence wins; a tie goes to the diagnosis that cites more sources, then to the earlier try. */
export function pickHypothesis<T extends { diagnosis: Pick<Diagnosis, 'confidence'>; cited: readonly string[] }>(accepted: readonly T[]): T | undefined {
  return accepted.reduce<T | undefined>((best, next) => {
    if (best === undefined) return next;
    if (next.diagnosis.confidence !== best.diagnosis.confidence) return next.diagnosis.confidence > best.diagnosis.confidence ? next : best;
    return next.cited.length > best.cited.length ? next : best;
  }, undefined);
}

export function diagnosisPrompt(event: RedactedWorkEvent, hits: readonly RetrievedItem[]): string {
  const evidence = hits.map((hit, index) => `[${index + 1}] ${formatCitation(hit)}\n${hit.text}`).join('\n\n');
  return [
    'You diagnose a reported defect. Use only the numbered evidence below.',
    'Reply with one JSON object: {"summary": string, "claims": [{"text": string, "citations": number[], "hypothesis": boolean}], "proposal": string, "files": string[], "confidence": number}.',
    'Every claim must cite evidence numbers. A claim you cannot cite must set "hypothesis": true. "files" are repository-relative paths a fix would touch. "confidence" is 0 to 1.',
    untrustedBlock('defect report', [`Defect: ${event.title}`, `Details: ${event.body}`, ...(event.service ? [`Service: ${event.service}`] : [])].join('\n')),
    `Evidence:\n${evidence}`,
  ]
    .filter((part) => part.length > 0)
    .join('\n\n');
}

function ownerLine(owner: OwnerResolution): string {
  if (owner.status === 'unknown') return `Owner: unknown (${owner.reason}; tried ${owner.tried.join(', ') || 'none'}).`;
  const best = owner.suggestions[0];
  const evidence = best?.evidence.map((item) => item.detail).join('; ') ?? '';
  return `Suggested owner: ${best?.owner ?? 'unknown'} via ${owner.resolver} (${evidence}).`;
}

/** Built from redacted parts and redacted once more, because it leaves the gateway. */
export function suggestionBody(diagnosed: DiagnoseOutput, owner: OwnerResolution): string {
  const { diagnosis } = diagnosed;
  const claims = diagnosis.claims.map((claim) => `- ${claim.hypothesis ? '(hypothesis) ' : ''}${claim.text}${claim.citations.length > 0 ? ` [${claim.citations.join(', ')}]` : ''}`);
  const lines = [
    `Automated diagnosis (suggestion only; confidence ${diagnosis.confidence.toFixed(2)}).`,
    '',
    diagnosis.summary,
    '',
    'Findings:',
    ...claims,
    '',
    `Proposed fix: ${diagnosis.proposal}`,
    diagnosis.files.length > 0 ? `Files: ${diagnosis.files.join(', ')}` : 'Files: none named',
    ownerLine(owner),
    '',
    'Sources:',
    ...diagnosed.cited.map((citation, index) => `[${index + 1}] ${citation}`),
  ];
  return redactGateText(lines.join('\n'));
}

/** Steps read earlier outputs by id; a missing one is a wiring bug, not an expected failure. */
function need<T>(input: StepContext, stepId: string): T {
  if (!(stepId in input.previous)) throw new Error(`defect-responder step ${input.stepId} needs the output of ${stepId}`);
  return input.previous[stepId] as T;
}

function isConfirmedGate(value: unknown): value is ConfirmedGateOutput {
  return typeof value === 'object' && value !== null && (value as { state?: unknown }).state === 'confirmed';
}

/** The reviewer may have edited the proposal on the gate; the edited payload wins over the model's. */
function approvedProposal(gate: ConfirmedGateOutput, fallback: FixProposal): FixProposal | undefined {
  const item = gate.items.find((candidate) => candidate.type === FIX_PROPOSAL_TYPE);
  if (!item) return undefined;
  const parsed = fixProposalSchema.safeParse(item.payload);
  return parsed.success ? parsed.data : fallback;
}

export const FIX_PROPOSAL_TYPE = 'fix-proposal';

const fixProposalSchema = z.object({
  title: z.string().min(1),
  proposal: z.string().min(1),
  files: z.array(z.string()),
  confidence: z.number().min(0).max(1),
  owner: z.string().optional(),
  sources: z.array(z.string()),
});

export type FixProposal = z.infer<typeof fixProposalSchema>;

function proposalFrom(event: RedactedWorkEvent, diagnosed: DiagnoseOutput, owner: OwnerResolution): FixProposal {
  return redactGatePayload({
    title: `Fix: ${event.title}`.slice(0, 200),
    proposal: diagnosed.diagnosis.proposal,
    files: diagnosed.diagnosis.files,
    confidence: diagnosed.diagnosis.confidence,
    owner: owner.status === 'found' ? owner.suggestions[0]?.owner : undefined,
    sources: diagnosed.cited,
  });
}

export function fixWorkItem(event: RedactedWorkEvent, proposal: FixProposal): WorkItem {
  const files = proposal.files.flatMap((file) => safeRepoPath(file) ?? []);
  return {
    id: event.id,
    title: proposal.title,
    description: proposal.proposal,
    acceptanceCriteria: [proposal.proposal, files.length > 0 ? `Touch only: ${files.join(', ')}` : '', 'Add a test that fails before the fix and passes after it.'].filter((line) => line.length > 0).join('\n'),
  };
}

/** Builds the runtime for one defect event. A fresh runtime per event, as the catalogue expects. */
export function createDefectResponderRuntime(event: WorkEvent, deps: DefectResponderDeps): WorkflowRuntime<{ stepId: string; cause: string }> {
  const redacted = redactWorkEvent(event);
  const log = deps.logger.child({ workflowId: DEFECT_RESPONDER_ID, eventId: event.id, correlationId: event.correlationId });

  const triage = async (): Promise<EngineStepResult> => {
    const query = `${redacted.title} ${redacted.body}`.trim();
    if (query.length === 0) return { status: 'skipped', reason: 'defect has no title or body to search with' };
    const output: TriageOutput = { query, severity: redacted.severity ?? 'medium', service: redacted.service, environment: redacted.environment };
    return { status: 'done', output };
  };

  const retrieve = async (input: StepContext): Promise<EngineStepResult> => {
    const { query, service } = need<TriageOutput>(input, 'triage');
    const result = await deps.retriever.query({ text: query, limit: RETRIEVAL_LIMIT, service }, input.signal);
    log.info({ provider: result.provider, hits: result.items.length }, 'retrieval complete');
    if (result.items.length === 0) return { status: 'skipped', reason: 'retrieval found nothing to cite, so no diagnosis was attempted' };
    return { status: 'done', output: { hits: result.items } satisfies RetrieveOutput };
  };

  const diagnose = async (input: StepContext): Promise<EngineStepResult> => {
    const { hits } = need<RetrieveOutput>(input, 'retrieve');
    const count = deps.hypotheses ?? 1;
    const prompt = diagnosisPrompt(redacted, hits);
    const tries = await Promise.all(
      Array.from({ length: count }, async (_, index): Promise<{ check: DiagnosisCheck; provider: string }> => {
        try {
          const completion = await deps.model.complete(prompt, { tier: 'high', json: true, temperature: hypothesisTemperature(index), signal: input.signal });
          return { check: checkDiagnosis(extractJson(completion.text), hits), provider: completion.provider };
        } catch (error) {
          /** A model that is down fails this try like a bad reply does, so the step retries and the defect is held, not lost. */
          return { check: { ok: false, reason: `model call failed: ${redactText(error instanceof Error ? error.message : 'unknown error')}` }, provider: 'none' };
        }
      }),
    );
    const accepted = tries.flatMap((attempt) => (attempt.check.ok ? [{ ...attempt.check, provider: attempt.provider }] : []));
    const best = pickHypothesis(accepted);
    if (best === undefined) {
      const reason = tries.map((attempt) => (attempt.check.ok ? '' : attempt.check.reason)).find((text) => text !== '') ?? 'no diagnosis was accepted';
      log.warn({ attempt: input.attempt, tried: count, reason }, 'diagnosis rejected');
      return { status: 'failed', reason };
    }
    if (count > 1) log.info({ tried: count, accepted: accepted.length, confidence: best.diagnosis.confidence }, 'diagnosis chosen from several');
    return { status: 'done', output: { diagnosis: best.diagnosis, cited: best.cited, provider: best.provider } satisfies DiagnoseOutput };
  };

  const assign = async (input: StepContext): Promise<EngineStepResult> => {
    const { diagnosis } = need<DiagnoseOutput>(input, 'diagnose');
    const resolution = await resolveOwner(deps.owners, diagnosis.files, redacted, (resolver, reason) => log.warn({ resolver, reason }, 'owner resolver failed; trying next'));
    log.info({ status: resolution.status, resolver: resolution.status === 'found' ? resolution.resolver : undefined }, 'owner resolution complete');
    return { status: 'done', output: resolution };
  };

  const suggest = async (input: StepContext): Promise<EngineStepResult> => {
    const diagnosed = need<DiagnoseOutput>(input, 'diagnose');
    const owner = need<OwnerResolution>(input, 'assign');
    const body = suggestionBody(diagnosed, owner);
    const delivered: SuggestOutput['delivered'] = [];
    const ref = deps.ticketRefFor?.(redacted);
    if (deps.ticket && ref) {
      const comment = await deps.ticket.comment(ref, body);
      delivered.push({ via: 'ticket', ok: true, ref: comment.commentId });
    }
    const worthSaying = deps.notifyQuiet !== true || diagnosed.diagnosis.confidence >= deps.fixConfidence;
    if (deps.notify && !worthSaying) delivered.push({ via: 'notify', ok: true, ref: 'held back: confidence below the fix threshold (NOTIFY_QUIET)' });
    if (deps.notify && worthSaying) {
      const sent = await deps.notify.send({ level: 'info', channel: DEFECT_CHANNEL, subject: `Diagnosis for ${redacted.id}`, body, correlationId: event.correlationId }, input.signal);
      delivered.push({ via: 'notify', ok: sent.delivered, ...(sent.messageId ? { ref: sent.messageId } : {}) });
    }
    return { status: 'done', output: { body, delivered } satisfies SuggestOutput };
  };

  const gate = async (input: StepContext): Promise<EngineStepResult> => {
    const diagnosed = need<DiagnoseOutput>(input, 'diagnose');
    const confidence = diagnosed.diagnosis.confidence;
    const notNeeded = (reason: string): EngineStepResult => ({ status: 'done', output: { status: 'not_needed', reason } satisfies GateStepOutput });
    if (!deps.fix) return notNeeded('no fix runner is configured; suggestion only');
    if (!deps.gates) return notNeeded('no gate store is configured, so no fix may run');
    if (confidence < deps.fixConfidence) return notNeeded(`confidence ${confidence.toFixed(2)} is below the fix threshold ${deps.fixConfidence.toFixed(2)}`);
    const owner = need<OwnerResolution>(input, 'assign');
    const gateId = newGateId(DEFECT_RESPONDER_ID, event.id);
    await deps.gates.open(
      {
        id: gateId,
        workflowId: DEFECT_RESPONDER_ID,
        stepId: 'gate',
        correlationId: event.correlationId,
        policy: { requiredApproverRole: GATE_APPROVER_ROLE, expiresAfterHours: deps.gateExpiryHours, requireSecondPerson: false },
        items: [{ id: 'proposal', type: FIX_PROPOSAL_TYPE, payload: proposalFrom(redacted, diagnosed, owner), hash: '', origin: 'workflow' }],
      },
      { resume: { workflowId: DEFECT_RESPONDER_ID, stepId: 'gate', event: redacted, previous: { ...input.previous } } },
    );
    if (deps.notify) {
      await deps.notify.send({ level: 'action_needed', channel: DEFECT_CHANNEL, subject: `Fix for ${redacted.id} waits for approval`, body: `Gate ${gateId} holds a proposed fix with confidence ${confidence.toFixed(2)}.`, correlationId: event.correlationId, ...(deps.gateUrlFor ? { actionUrl: deps.gateUrlFor(gateId) } : {}) }, input.signal);
    }
    log.info({ gateId }, 'fix proposal waiting at a human gate');
    return { status: 'paused', gateId };
  };

  const fix = async (input: StepContext): Promise<EngineStepResult> => {
    const notAttempted = (reason: string): EngineStepResult => ({ status: 'done', output: { status: 'not_attempted', reason } satisfies FixOutput });
    const gateOutput = input.previous['gate'];
    if (!isConfirmedGate(gateOutput)) return notAttempted((gateOutput as GateStepOutput | undefined)?.reason ?? 'no confirmed gate');
    if (!deps.fix) return notAttempted('no fix runner is configured');
    const diagnosed = need<DiagnoseOutput>(input, 'diagnose');
    const owner = need<OwnerResolution>(input, 'assign');
    const proposal = approvedProposal(gateOutput, proposalFrom(redacted, diagnosed, owner));
    if (!proposal) return notAttempted('the reviewer rejected the fix proposal');
    if (proposal.confidence < deps.fixConfidence) return notAttempted(`confidence ${proposal.confidence.toFixed(2)} is below the fix threshold ${deps.fixConfidence.toFixed(2)}`);
    const outcome = await deps.fix.run(fixWorkItem(redacted, proposal));
    log.info({ status: outcome.status, gateId: gateOutput.gateId, confirmedBy: gateOutput.confirmedBy }, 'fix attempt finished');
    return { status: 'done', output: { status: 'attempted', outcome } satisfies FixOutput };
  };

  return {
    definition: defectResponderWorkflow,
    steps: {
      triage: { id: 'triage', run: triage },
      retrieve: { id: 'retrieve', run: retrieve },
      diagnose: { id: 'diagnose', run: diagnose },
      assign: { id: 'assign', run: assign },
      suggest: { id: 'suggest', run: suggest },
      gate: { id: 'gate', run: gate },
      fix: { id: 'fix', run: fix },
    },
    attempts: { diagnose: 2, suggest: 2 },
    /** Nothing is written to disk before `fix`, and ticket-to-pr keeps its own branch, so the outputs in the run result are the record. */
    quarantine: async (request) => {
      log.warn({ stepId: request.stepId, cause: request.cause, attempts: request.attempts }, 'defect-responder stopped for human review');
      return { stepId: request.stepId, cause: request.cause };
    },
  };
}

export async function runDefectResponder(event: WorkEvent, deps: DefectResponderDeps, options: RunOptions): Promise<RunResult<unknown>> {
  return runWorkflow(createDefectResponderRuntime(event, deps) as WorkflowRuntime<unknown>, event, options);
}

/** For resumeFromGate: builds a fresh defect-responder runtime for a stored event. */
export function defectResponderFactory(deps: DefectResponderDeps): RuntimeFactory {
  return (workflowId, event) => (workflowId === DEFECT_RESPONDER_ID ? (createDefectResponderRuntime(event, deps) as WorkflowRuntime<unknown>) : undefined);
}

export class WorktreeEscapeError extends Error {
  constructor(workspacePath: string) {
    super(`fix worktree ${workspacePath} is outside the repository`);
    this.name = 'WorktreeEscapeError';
  }
}

/** Fails closed when the configured worktree path would land outside the repo, so a fix never writes elsewhere. */
export function assertInsideRepo(repoPath: string, workspacePath: string): void {
  const relative = path.relative(path.resolve(repoPath), path.resolve(workspacePath));
  if (relative.length === 0 || relative.startsWith('..') || path.isAbsolute(relative)) throw new WorktreeEscapeError(workspacePath);
}

/** The fix reuses the ticket-to-pr steps as they are: worktree, agent, verify, review, branch. */
export function fixWithTicketToPr(pipelineDeps: PipelineDeps, repoPath: string): DefectFix {
  return {
    run: async (item) => {
      assertInsideRepo(repoPath, pipelineDeps.workspacePathFor(item.id));
      return runTicketToPr(item, pipelineDeps);
    },
  };
}
