import type { DecisionAnswer, DecisionPort, DecisionRequest, DecisionResult } from '../../ports/decision';
import { DecisionUnavailableError } from '../../ports/decision';

const CODE_SIGNALS = /\b(bug|fix|error|exception|crash|implement|add|endpoint|api|function|refactor|test|typo|lint|rename|regression|feature|build|compile)\b/i;
const NON_CODE_SIGNALS = /\b(access request|meeting|onboard(ing)?|licen[cs]e|manual qa|password reset|invoice|holiday|question)\b/i;
const SIMPLE_SIGNALS = /\b(typo|readme|docs?|documentation|comment|rename|lint|bump|copy change|markdown)\b/i;
const COMPLEX_SIGNALS = /\b(refactor|race|concurren\w*|migration|architecture|security|auth\w*|state|async|performance|multi[- ]file|integration)\b/i;
const LONG_TICKET_CHARS = 1200;

const UNFIXABLE_SIGNALS = /\b(EACCES|EPERM|ENOSPC|ENOMEM|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|permission denied|out of memory|no space left)\b|missing (env|environment|secret)/i;
const SIMPLE_FAILURE_SIGNALS = /\bTS(2304|2305|2307|2552|1005|1128|1109)\b|Cannot find (module|name)|SyntaxError|is not defined|Unexpected token|lint|eslint|oxlint|prettier|Missing semicolon/i;

const SECRET_PATTERNS = /(-----BEGIN [A-Z ]*PRIVATE KEY-----|AKIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{20,}|sk-ant-[A-Za-z0-9-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})/;

const SEVERITY_SIGNALS: Array<[RegExp, number]> = [
  [/\b(outage|down|data loss|all (users|customers)|security breach|sev ?1|p0)\b/i, 1],
  [/\b(error spike|failing|5\d\d|crash|sev ?2|p1|degraded)\b/i, 0.66],
  [/\b(slow|intermittent|warning|sev ?3|p2)\b/i, 0.33],
];

export function triageAnswers(state: Record<string, string>): Record<string, DecisionAnswer> {
  const title = state.title ?? '';
  const text = `${title}\n${state.description ?? ''}\n${state.acceptance_criteria ?? ''}`;
  const looksNonCode = NON_CODE_SIGNALS.test(text) && !CODE_SIGNALS.test(title);
  const needsCode = title.trim().length > 0 && CODE_SIGNALS.test(text) && !looksNonCode;
  const isComplex = COMPLEX_SIGNALS.test(text) || text.length > LONG_TICKET_CHARS;
  const isSimple = SIMPLE_SIGNALS.test(text) && !isComplex;
  const routing = !needsCode ? 'skip' : isSimple ? 'low' : 'high';
  return { needs_code: { probability: needsCode ? 1 : 0 }, routing: { choice: routing } };
}

export function repairAnswers(state: Record<string, string>): Record<string, DecisionAnswer> {
  const log = state.error_snippet ?? '';
  const tier = UNFIXABLE_SIGNALS.test(log) ? 'unfixable' : SIMPLE_FAILURE_SIGNALS.test(log) ? 'low_fix' : 'high_fix';
  return { repair_tier: { choice: tier } };
}

/** Without a scorer the criteria match is unknown, so only empty diffs and obvious secrets are judged. */
export function reviewAnswers(state: Record<string, string>): Record<string, DecisionAnswer> {
  const added = (state.diff ?? '')
    .split('\n')
    .filter((line) => line.startsWith('+') && !line.startsWith('+++'))
    .join('\n');
  const isEmpty = added.trim() === '';
  const hasSecret = SECRET_PATTERNS.test(added);
  return {
    satisfies_criteria: { probability: isEmpty ? 0 : 1 },
    has_critical_flaws: { probability: hasSecret ? 1 : 0 },
  };
}

export function severityScore(text: string, levels: number): number {
  const match = SEVERITY_SIGNALS.find(([pattern]) => pattern.test(text));
  return Math.round((match?.[1] ?? 0) * (levels - 1));
}

/** Deterministic, offline, free. The default decision adapter and the safe last link of any chain. */
export function createKeywordAdapter(): DecisionPort {
  return {
    id: 'keyword',
    async decide(request: DecisionRequest): Promise<DecisionResult> {
      if (request.task === 'triage') return { provider: 'keyword', answers: triageAnswers(request.state) };
      if (request.task === 'repair_tier') return { provider: 'keyword', answers: repairAnswers(request.state) };
      if (request.task === 'review') return { provider: 'keyword', answers: reviewAnswers(request.state) };
      if (request.task === 'severity') {
        const text = Object.values(request.state).join('\n');
        const answers = Object.fromEntries(
          Object.entries(request.questions)
            .filter(([, question]) => question.type === 'score')
            .map(([name, question]) => [name, { score: severityScore(text, question.type === 'score' ? question.levels.length : 1) }]),
        );
        return { provider: 'keyword', answers };
      }
      throw new DecisionUnavailableError('keyword', `no rules for task ${request.task}`);
    },
  };
}

export const KEYWORD_SECRET_PATTERNS = SECRET_PATTERNS;
