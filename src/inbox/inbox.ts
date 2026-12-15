import type { Gate } from '../ports/gate';
import type { JobSummary } from '../ledger/job-ledger';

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
  /** A doc in this repository that explains the next step. */
  guide?: string;
}

export interface InboxItem {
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
  expiresAt?: string;
  branch?: string;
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
};

const KEPT_ON = /kept on (\S+)$/;
const CHANGE_RISK = /change risk is high/;
const GATE_ROUTE_TOKEN = 'GATE_APPROVE_TOKEN';
const TRIAGE_GUIDE = 'docs/runbooks/quarantined-branch-triage.md';

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? '' : 's'}`;
}

function gateItem({ gate, workTitle }: PendingGate): InboxItem {
  const route = `/gates/${encodeURIComponent(gate.id)}`;
  const workflow = WORKFLOW_LABEL[gate.workflowId] ?? `Workflow "${gate.workflowId}"`;
  const decided = gate.state === 'decided';
  const asks = decided
    ? 'Every item has a decision. Confirm it so the run carries on.'
    : (STEP_ASK[`${gate.workflowId}/${gate.stepId}`] ?? `Review ${plural(gate.items.length, 'item')} at the "${gate.stepId}" step, then approve or reject.`);
  return {
    kind: 'gate',
    ticket: gate.correlationId,
    title: `${workflow} waits for a decision: ${workTitle ?? `the work for ${gate.correlationId}`}`,
    asks,
    since: gate.openedAt,
    gateId: gate.id,
    expiresAt: gate.expiresAt,
    actions: [
      { label: 'See what it asks', method: 'GET', route, token: GATE_ROUTE_TOKEN },
      decided ? { label: 'Confirm', method: 'POST', route: `${route}/confirm`, token: GATE_ROUTE_TOKEN } : { label: 'Approve all and confirm', method: 'POST', route: `${route}/approve`, token: GATE_ROUTE_TOKEN },
      { label: 'Reject all (a reason is needed)', method: 'POST', route: `${route}/reject`, token: GATE_ROUTE_TOKEN },
    ],
  };
}

/** The ledger's result line reads like `held (FAULT): reason; kept on quarantine/x`; the reason and branch come from it. */
function heldItem(job: JobSummary): InboxItem {
  const line = job.result ?? job.lastError ?? '';
  const branch = KEPT_ON.exec(line)?.[1];
  const reason = line.replace(/; kept on \S+$/, '').replace(/^held(?: \([^)]*\))?: ?/, '') || 'no reason was recorded';
  const risky = CHANGE_RISK.test(line);
  const actions: InboxAction[] = [{ label: 'How to look at a held branch', guide: TRIAGE_GUIDE }];
  if (branch !== undefined) actions.push({ label: 'After fixing the branch, carry on from it', command: `npm run factory -- resume --ticket <ticket file> --from ${branch}` });
  return {
    kind: risky ? 'held-for-risk' : 'quarantined',
    ticket: job.key,
    title: `${risky ? 'Held because the change looks risky' : 'Stopped and kept for a person'}: ${job.summary}`,
    asks: risky
      ? 'Read the change on its branch and decide whether it should become a pull request.'
      : 'Find out why it stopped, fix the branch or the ticket, then run it again or close it.',
    since: job.updatedAt,
    ...(branch === undefined ? {} : { branch }),
    reason,
    actions,
  };
}

/**
 * Everything waiting on a person, oldest first. A ticket held only because it paused at a gate that is still pending
 * is left out, because the gate item already covers it.
 */
export function buildInbox(input: { gates: readonly PendingGate[]; heldJobs: readonly JobSummary[] }): InboxItem[] {
  const gateIds = input.gates.map(({ gate }) => gate.id);
  const held = input.heldJobs.filter((job) => !gateIds.some((id) => (job.result ?? '').includes(id)));
  return [...input.gates.map(gateItem), ...held.map(heldItem)].sort((a, b) => a.since.localeCompare(b.since) || a.ticket.localeCompare(b.ticket));
}

/** One count per kind, zero included. */
export function countByKind(items: readonly InboxItem[]): Record<InboxKind, number> {
  const counts = Object.fromEntries(INBOX_KINDS.map((kind) => [kind, 0])) as Record<InboxKind, number>;
  for (const item of items) counts[item.kind] += 1;
  return counts;
}
