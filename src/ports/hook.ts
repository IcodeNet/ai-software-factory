import type { DiffPaths } from '../lib/diff-paths';
import type { RedactedWorkEvent } from './work-event';

/** Pipeline hooks: small checks the gateway calls at fixed points. They can stop or annotate a run, never change it. */
export const HOOK_POINTS = ['beforeTriage', 'afterTriage', 'beforeAgentRun', 'afterVerify', 'beforeReview', 'beforePullRequest', 'afterOutcome'] as const;

export type HookPoint = (typeof HOOK_POINTS)[number];

/** fail-open: a hook error or timeout lets the run go on. fail-closed: it blocks the run. */
export type HookFailureMode = 'fail-open' | 'fail-closed';

/** Everything a hook can see. Read-only and already redacted: no tokens, no raw payload, no paths outside the run. */
export interface HookContext {
  readonly point: HookPoint;
  readonly workflowId: string;
  readonly stepId?: string;
  readonly event: Readonly<RedactedWorkEvent>;
  /** Present from afterVerify on. */
  readonly diff?: string;
  /** The paths the diff touches, read before masking so a masked span cannot hide a file. Present with `diff`. */
  readonly diffPaths?: DiffPaths;
  /** Present at afterOutcome. */
  readonly outcome?: string;
  readonly annotations: readonly string[];
}

export type HookResult = { action: 'continue' } | { action: 'block'; reason: string } | { action: 'annotate'; note: string };

export interface Hook {
  id: string;
  points: HookPoint[];
  failureMode: HookFailureMode;
  /** The gateway aborts the hook after this; the failure mode decides what happens next. */
  timeoutMs: number;
  run(context: HookContext, signal: AbortSignal): Promise<HookResult>;
}
