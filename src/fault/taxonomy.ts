/** Why a workflow run stopped before it finished. */
export type StopCause = 'failed' | 'blocked' | 'idle_timeout' | 'cancelled';

export const RETRY_RULES = ['after_backoff', 'after_human', 'never'] as const;
export type RetryRule = (typeof RETRY_RULES)[number];

export const FAULT_SEVERITIES = ['info', 'warning', 'error'] as const;
export type FaultSeverity = (typeof FAULT_SEVERITIES)[number];

/** Why a run stopped, in a form the monitor, the CLI and the event stream all show the same way. */
export interface Fault {
  code: string;
  retry: RetryRule;
  severity: FaultSeverity;
  /** One plain sentence telling a person what to do next. */
  action: string;
}

interface FaultRule {
  matches: (cause: StopCause, reason: string) => boolean;
  fault: Fault;
}

const startsWith = (prefix: string) => (_cause: StopCause, reason: string) => reason.startsWith(prefix);
const contains = (text: string) => (_cause: StopCause, reason: string) => reason.includes(text);

/** First match wins, so the narrow rules come before the broad ones. */
const RULES: readonly FaultRule[] = [
  { matches: (cause) => cause === 'cancelled', fault: { code: 'RUN_CANCELLED', retry: 'after_human', severity: 'info', action: 'A person stopped this run. The work so far is on the quarantine branch; resume it or close it.' } },
  { matches: (cause) => cause === 'idle_timeout', fault: { code: 'STEP_IDLE', retry: 'after_backoff', severity: 'error', action: 'Run it again. If it repeats, check whether the agent or the tool it calls is hung.' } },
  { matches: startsWith('workspace preparation failed'), fault: { code: 'PREPARE_FAILED', retry: 'after_human', severity: 'error', action: 'Fix the PREPARE_COMMANDS setting or the tool it needs, then resume the ticket.' } },
  { matches: startsWith('baseline check failed'), fault: { code: 'BASELINE_RED', retry: 'after_human', severity: 'error', action: 'The checks already fail before the agent changes anything. Fix the repository (or the VERIFY_COMMANDS setting), then send the ticket again. Set BASELINE_CHECK=false to skip this check.' } },
  { matches: startsWith('delivery check failed'), fault: { code: 'DELIVERY_CHECK_FAILED', retry: 'after_human', severity: 'error', action: 'Read the check output. Fix the cause on the quarantine branch (or the DELIVERY_CHECK_COMMANDS setting), then resume the ticket.' } },
  { matches: startsWith('change risk is high'), fault: { code: 'CHANGE_RISK_HELD', retry: 'after_human', severity: 'warning', action: 'A person reviews the held branch, then resumes the ticket or closes it.' } },
  { matches: (_cause, reason) => /^plan gate \S+ expired/.test(reason), fault: { code: 'GATE_EXPIRED', retry: 'after_human', severity: 'warning', action: 'No one answered the plan gate in time. Send the ticket again to plan afresh, or raise workflows.ticketToPr.plan.gate.expiryHours.' } },
  { matches: startsWith('paused at gate'), fault: { code: 'GATE_WAITING', retry: 'after_human', severity: 'info', action: 'A person answers the open gate in the review page.' } },
  { matches: contains('could not start'), fault: { code: 'AGENT_NOT_STARTED', retry: 'after_human', severity: 'error', action: 'Install the agent program or fix its setting, then check with `factory doctor`.' } },
  { matches: contains('is not the change the review approved'), fault: { code: 'REVIEWED_CHANGE_MOVED', retry: 'after_human', severity: 'error', action: 'A file changed between the review and the push. Find what edited it (a delivery check or a hook), then resume the ticket so the change is reviewed again.' } },
  { matches: contains('spending limit reached'), fault: { code: 'COST_LIMIT_REACHED', retry: 'after_human', severity: 'warning', action: 'The spending limit for this period is used up. Raise COST_LIMIT, or wait for the next period, then resume the ticket.' } },
  { matches: startsWith('agent run timed out'), fault: { code: 'AGENT_TIMED_OUT', retry: 'after_backoff', severity: 'error', action: 'Run it again. If it repeats, raise the agent time limit or split the ticket.' } },
  { matches: startsWith('agent run failed'), fault: { code: 'AGENT_FAILED', retry: 'after_backoff', severity: 'error', action: 'Read the reason, fix the cause (keys, network, quota), then run it again.' } },
  { matches: startsWith('no progress'), fault: { code: 'NO_PROGRESS', retry: 'after_human', severity: 'warning', action: 'The same failure came back twice. A person reads the branch and fixes it, then resumes.' } },
  { matches: contains('classified as unfixable'), fault: { code: 'VERIFY_UNFIXABLE', retry: 'after_human', severity: 'error', action: 'The failure is outside the change, for example a missing tool. Fix the environment, then resume.' } },
  { matches: startsWith('verification still failing'), fault: { code: 'VERIFY_FAILING', retry: 'after_human', severity: 'warning', action: 'A person fixes the quarantine branch, then resumes the ticket.' } },
  { matches: startsWith('review gate rejected'), fault: { code: 'REVIEW_REJECTED', retry: 'after_human', severity: 'warning', action: 'Read the reviewer findings on the branch, fix them, then resume the ticket.' } },
  { matches: (cause) => cause === 'blocked', fault: { code: 'HOOK_BLOCKED', retry: 'after_human', severity: 'warning', action: 'A hook refused this change. Read its reason, fix the branch or the hook setting, then resume.' } },
];

const UNKNOWN_FAULT: Fault = { code: 'UNCLASSIFIED', retry: 'after_human', severity: 'error', action: 'Read the reason and the run log. No rule covers this stop yet.' };

/** Pure: the same stop always gets the same fault, and nothing from the reason text is copied into the result. */
export function classifyStop(cause: StopCause, reason: string): Fault {
  return RULES.find((rule) => rule.matches(cause, reason))?.fault ?? UNKNOWN_FAULT;
}

export const FAULT_CODES: readonly string[] = [...RULES.map((rule) => rule.fault.code), UNKNOWN_FAULT.code];

/** The fixed fault for a code, so a report can explain a stored code without the reason text; undefined for an unknown code. */
export function faultForCode(code: string): Fault | undefined {
  return code === UNKNOWN_FAULT.code ? UNKNOWN_FAULT : RULES.find((rule) => rule.fault.code === code)?.fault;
}
