import { headTail } from '../lib/truncate';
import { PersonaPolicyError } from '../personas/guard';
import { checkOutput } from '../personas/output-schemas';
import type { AgentRunnerPort } from '../ports/agent-runner';
import { MAX_REASKS, type ReviewFinding } from '../ports/reviewer';
import { DIFF_EXCERPT_BYTES, PARTIAL_DIFF_NOTE, type ReviewContext, type ReviewGate, type ReviewResult } from './review';
import { untrustedBlock } from '../lib/untrusted-text';

/** Most JSON starting points tried when looking for the verdict in the agent's text. */
const MAX_JSON_STARTS = 50;

type Verdict = { approved: boolean; findings: ReviewFinding[]; summary: string };

/** The agent prints prose around its answer, so the verdict is the last JSON object in the text that fits the schema. */
export function extractVerdict(text: string): Verdict | undefined {
  const starts: number[] = [];
  for (let index = text.lastIndexOf('{'); index >= 0 && starts.length < MAX_JSON_STARTS; index = text.lastIndexOf('{', index - 1)) starts.push(index);
  const end = text.lastIndexOf('}');
  for (const start of starts) {
    if (end <= start) continue;
    let candidate: unknown;
    try {
      candidate = JSON.parse(text.slice(start, end + 1));
    } catch {
      continue;
    }
    const checked = checkOutput('review-verdict', candidate);
    if (checked.ok) return checked.value as Verdict;
  }
  return undefined;
}

export function reviewPrompt(acceptanceCriteria: string, diff: string, correction?: string, pitfalls: readonly string[] = []): string {
  const excerpt = headTail(diff, DIFF_EXCERPT_BYTES);
  return [
    'Review this change. Do not edit any file; a changed file ends the run.',
    `Acceptance criteria:\n${untrustedBlock('acceptance criteria', acceptanceCriteria)}`,
    `Diff${excerpt === diff ? '' : ' (head and tail only)'}:\n${excerpt}`,
    ...(pitfalls.length === 0 ? [] : ['Failures seen before in this repository; reject if the change repeats one:', untrustedBlock('lessons from earlier runs', pitfalls.map((pitfall) => `- ${pitfall}`).join('\n'))]),
    'Answer with one JSON object and nothing after it:',
    '{"approved": true or false, "findings": [{"file": "path", "note": "what is wrong"}], "summary": "one sentence"}',
    'When you reject, list at least one finding with a file and a note.',
    ...(correction === undefined ? [] : [`Your last answer could not be used: ${correction} Answer again with the JSON object only.`]),
  ].join('\n');
}

/** Why an answer cannot be used, or undefined when it can. Only a malformed answer is worth asking about again. */
function unusableReason(verdict: Verdict | undefined): string | undefined {
  if (verdict === undefined) return 'it was not a valid verdict object.';
  if (!verdict.approved && verdict.findings.length === 0) return 'a rejection must list at least one finding.';
  return undefined;
}

async function reviewWithPersona(persona: string, launchAgent: AgentRunnerPort, diff: string, acceptanceCriteria: string, context: ReviewContext, maxReasks: number): Promise<ReviewResult> {
  const provider = `agent:${persona}`;
  let correction: string | undefined;
  for (let ask = 0; ; ask++) {
    const result = await launchAgent({ agentName: context.agentName, taskInstruction: reviewPrompt(acceptanceCriteria, diff, correction, context.pitfalls), workspacePath: context.workspacePath, tier: 'high', role: 'review', persona, captureOutput: true, onOutput: context.onOutput, signal: context.signal });
    if (result.status === 'policy_refused') throw new PersonaPolicyError(persona, result.reason);
    if (result.status !== 'ok') return { approved: false, feedback: `Reviewer ${persona} could not finish: ${result.reason}`, provider, ...(result.status === 'failed' && result.notStarted === true ? { notStarted: true as const } : {}) };
    const verdict = extractVerdict(result.output ?? '');
    correction = unusableReason(verdict);
    if (correction === undefined && verdict !== undefined) {
      return { approved: verdict.approved, feedback: verdict.summary === '' ? `Reviewer ${persona} ${verdict.approved ? 'approved' : 'rejected'} the change.` : `${persona}: ${verdict.summary}`, provider, findings: verdict.findings };
    }
    if (ask >= maxReasks) {
      const feedback = verdict === undefined ? `Reviewer ${persona} did not return a valid verdict.` : `Reviewer ${persona} rejected the change without findings.`;
      return { approved: false, feedback: ask === 0 ? feedback : `${feedback} (asked ${ask + 1} times)`, provider };
    }
  }
}

/**
 * Runs each named reviewer persona in turn, read-only under the persona guard, and approves only when all of them
 * do. Every reviewer runs even after one rejects, so the repair run sees all findings at once. A diff cut to fit the
 * budget is flagged in the feedback, as the score-based gate does. When `maxReasks` is above zero, a reviewer whose
 * answer is malformed is asked again, with the problem named, up to that many times (capped at `MAX_REASKS`).
 */
export function createAgentReviewGate(personas: readonly string[], launchAgent: AgentRunnerPort, maxReasks = 0): ReviewGate {
  return async (diff, acceptanceCriteria, context) => {
    if (context === undefined) throw new Error('the agent review gate needs a workspace to run in');
    const partialNote = headTail(diff, DIFF_EXCERPT_BYTES) === diff ? '' : ` ${PARTIAL_DIFF_NOTE}`;
    const results: ReviewResult[] = [];
    for (const persona of personas) results.push(await reviewWithPersona(persona, launchAgent, diff, acceptanceCriteria, context, Math.min(Math.max(maxReasks, 0), MAX_REASKS)));
    return {
      approved: results.every((result) => result.approved),
      feedback: `${results.map((result) => result.feedback).join(' ')}${partialNote}`,
      provider: results.map((result) => result.provider).join('+'),
      findings: results.flatMap((result, index) => (result.findings ?? []).map((finding) => (personas.length > 1 ? { file: finding.file, note: `(${personas[index]}) ${finding.note}` } : finding))),
      verdicts: results.map((result, index) => ({ reviewer: personas[index] ?? result.provider, approved: result.approved, findings: result.findings?.length ?? 0 })),
      ...(results.some((result) => result.notStarted === true) ? { notStarted: true as const } : {}),
    };
  };
}
