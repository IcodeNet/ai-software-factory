import type { Gate } from '../ports/gate';
import type { JobSummary } from '../ledger/job-ledger';
import { JOB_KEY_PATTERN } from '../ledger/resumed-run';

/** What a person is asked for: a gate to decide, a quarantined run to look at, or a change held because its risk is high. */
export const INBOX_KINDS = ['gate', 'quarantined', 'held-for-risk'] as const;

export type InboxKind = (typeof INBOX_KINDS)[number];

/** One way to act on an item: a gateway route (with the token it needs) or a command to run. */
export interface InboxAction {
  label: string;
  method?: 'GET' | 'POST';
  route?: string;
  /** The setting that holds the bearer token the route needs. */
  token?: string;
  command?: string;
  /** A doc in this repository that explains the next step, as its path under `docs/`. */
  guide?: string;
}

export interface InboxItem {
  /** The gate id or the job id; stable while the item waits. */
  id: string;
  kind: InboxKind;
  /** The ticket, defect or signal id the work came from. Always shown next to `title`. */
  ticket: string;
  /** Plain English: what the work is. */
  title: string;
  /** Plain English: what the person is asked to do. */
  asks: string;
  /** When it started waiting (ISO-8601). */
  since: string;
  actions: InboxAction[];
  gateId?: string;
  /** Gates only: `<workflow>/<step>`, for example `ticket-to-pr/plan`, so a screen can count one kind of gate. */
  gateStep?: string;
  expiresAt?: string;
  /** Held runs: every branch the work was kept on (one per held run of the job). */
  branches?: string[];
  reason?: string;
}

/** A pending gate with the title of the work it paused, read from its resume point when one was saved. */
export interface PendingGate {
  gate: Gate;
  workTitle?: string | undefined;
}

const WORKFLOW_LABEL: Record<string, string> = { 'defect-responder': 'Defect fix', 'risk-capture': 'Risk capture', 'ticket-to-pr': 'Ticket' };

const STEP_ASK: Record<string, string> = {
  'defect-responder/gate': 'Approve or reject the proposed fix before the factory makes it.',
  'risk-capture/signal-review': 'Review the risk signals found; approve the ones worth scoring and reject the rest.',
  'risk-capture/ticket-review': 'Review the ticket drafts; approve the ones to create in the tracker and reject the rest.',
  'ticket-to-pr/plan': 'Approve the plan, or edit it and confirm, before any code is written. Reject all with a reason asks for a new plan, and that one reject starts an agent run, while change requests are left (workflows.ticketToPr.plan.maxRevisions in factory.json); after that, a reject ends the run.',
};

/** Said whatever the gate's state, because Reject all is offered in both. */
const STEP_REJECT_NOTE: Record<string, string> = {
  'ticket-to-pr/plan': ' Reject all instead asks for a new plan, and that one reject starts an agent run while change requests are left.',
};

const GATE_ROUTE_TOKEN = 'GATE_APPROVE_TOKEN';
const TRIAGE_GUIDE = 'runbooks/quarantined-branch-triage.md';
/** Fault codes from `src/fault/taxonomy.ts` that the ledger's result line carries in brackets. */
const RISK_FAULT = 'CHANGE_RISK_HELD';
const GATE_FAULT = 'GATE_WAITING';
/** `resultOf` in `src/gateway/job-result.ts` joins one line per run with this. */
const RUN_SEPARATOR = ' | ';
const HELD_PART = /^held(?: \(([A-Z_]+)\))?(?:: (.*))?$/;
const KEPT_ON = /;? ?kept on (\S+)$/;

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? '' : 's'}`;
}

/** Gate ids only hold `A-Za-z0-9._:-` (GATE_ID_PATTERN), so the route shows the id as it is. */
function gateItem({ gate, workTitle }: PendingGate): InboxItem {
  const route = `/gates/${gate.id}`;
  const workflow = WORKFLOW_LABEL[gate.workflowId] ?? `Workflow "${gate.workflowId}"`;
  const decided = gate.state === 'decided';
  const asks = decided
    ? `Every item has a decision. Confirm it so the run carries on.${STEP_REJECT_NOTE[`${gate.workflowId}/${gate.stepId}`] ?? ''}`
    : (STEP_ASK[`${gate.workflowId}/${gate.stepId}`] ?? `Review ${plural(gate.items.length, 'item')} at the "${gate.stepId}" step, then approve or reject.`);
  return {
    id: gate.id,
    kind: 'gate',
    ticket: gate.correlationId,
    title: `${workflow} waits for a decision: ${workTitle ?? `the work for ${gate.correlationId}`}`,
    asks,
    since: gate.openedAt,
    gateId: gate.id,
    gateStep: `${gate.workflowId}/${gate.stepId}`,
    expiresAt: gate.expiresAt,
    actions: [
      { label: 'See what it asks', method: 'GET', route, token: GATE_ROUTE_TOKEN },
      decided ? { label: 'Confirm', method: 'POST', route: `${route}/confirm`, token: GATE_ROUTE_TOKEN } : { label: 'Approve all and confirm', method: 'POST', route: `${route}/approve`, token: GATE_ROUTE_TOKEN },
      { label: 'Reject all (send a JSON body with a "reason"; it is required)', method: 'POST', route: `${route}/reject`, token: GATE_ROUTE_TOKEN },
    ],
  };
}

interface HeldPart {
  fault?: string;
  reason: string;
  branch?: string;
}

/** One run's part of the result line, `held (FAULT): reason; kept on quarantine/x`; a part that is not a hold gives nothing. */
function heldPart(part: string): HeldPart | undefined {
  const match = HELD_PART.exec(part.trim());
  if (match === null) return undefined;
  const rest = match[2] ?? '';
  const branch = KEPT_ON.exec(rest)?.[1];
  return { ...(match[1] === undefined ? {} : { fault: match[1] }), reason: rest.replace(KEPT_ON, ''), ...(branch === undefined ? {} : { branch }) };
}

/**
 * A job's holds, without the ones that only paused at a gate: a pending gate is its own item, and a gate no longer
 * pending was answered or expired. A job with no hold in its result line falls back to its ledger error as one hold.
 */
function holdsOf(job: JobSummary): HeldPart[] {
  const parts = (job.result ?? '').split(RUN_SEPARATOR).map(heldPart).filter((part): part is HeldPart => part !== undefined);
  if (parts.length === 0) return [{ reason: job.lastError ?? job.result ?? '' }];
  return parts.filter((part) => part.fault !== GATE_FAULT);
}

function heldItem(job: JobSummary, holds: readonly HeldPart[]): InboxItem {
  const branches = holds.flatMap((hold) => (hold.branch === undefined ? [] : [hold.branch]));
  const risky = holds.every((hold) => hold.fault === RISK_FAULT);
  const reason = holds.map((hold) => hold.reason).filter((text) => text !== '').join('; ') || 'no reason was recorded';
  // --job makes the resumed run's ledger row replace this hold even when the job key is an event id, not the ticket id.
  const jobFlag = JOB_KEY_PATTERN.test(job.key) ? ` --job ${job.key}` : '';
  const actions: InboxAction[] = [
    { label: 'How to look at a held branch', guide: TRIAGE_GUIDE },
    ...branches.map((branch) => ({
      label: "After fixing the branch, carry on from it (<ticket file> is a JSON file you write with the ticket's id, title, description and acceptanceCriteria; --job records the result against this item, so the item leaves this list)",
      command: `npm run factory -- resume --ticket <ticket file> --from ${branch}${jobFlag}`,
    })),
  ];
  return {
    id: job.id,
    kind: risky ? 'held-for-risk' : 'quarantined',
    ticket: job.key,
    title: `${risky ? 'Held because the change looks risky' : 'Stopped and kept for a person'}: ${job.summary}`,
    asks: risky
      ? 'Read the change on its branch and decide whether it should become a pull request.'
      : 'Find out why it stopped, fix the branch or the ticket, then run it again or close it.',
    since: job.updatedAt,
    ...(branches.length === 0 ? {} : { branches }),
    reason,
    actions,
  };
}

/** Everything waiting on a person, oldest first. A job whose only holds were gate pauses is left out. */
export function buildInbox(input: { gates: readonly PendingGate[]; heldJobs: readonly JobSummary[] }): InboxItem[] {
  const held = input.heldJobs.flatMap((job) => {
    const holds = holdsOf(job);
    return holds.length === 0 ? [] : [heldItem(job, holds)];
  });
  return [...input.gates.map(gateItem), ...held].sort((a, b) => a.since.localeCompare(b.since) || a.id.localeCompare(b.id));
}

/** One count per kind, zero included. */
export function countByKind(items: readonly InboxItem[]): Record<InboxKind, number> {
  const counts = Object.fromEntries(INBOX_KINDS.map((kind) => [kind, 0])) as Record<InboxKind, number>;
  for (const item of items) counts[item.kind] += 1;
  return counts;
}
