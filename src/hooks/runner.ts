import { parseDiffPaths } from '../lib/diff-paths';
import type { Logger } from '../logging/logger';
import { HOOK_POINTS, type Hook, type HookContext, type HookPoint, type HookResult } from '../ports/hook';
import type { WorkEvent } from '../ports/work-event';
import { redactDiff, redactText, redactWorkEvent } from './redact';

export type HookLogger = Pick<Logger, 'info' | 'warn' | 'error'>;

/** What the caller knows at a point. The runner redacts it and adds the annotations so far. */
export interface HookCall {
  point: HookPoint;
  workflowId: string;
  stepId?: string;
  event: WorkEvent;
  diff?: string;
  outcome?: string;
}

export type HookVerdict = { action: 'continue' } | { action: 'block'; hookId: string; reason: string };

export class HookRegistrationError extends Error {
  constructor(hookId: string, reason: string) {
    super(`hook ${hookId} rejected: ${reason}`);
    this.name = 'HookRegistrationError';
  }
}

const MAX_HOOK_TIMEOUT_MS = 60_000;

function checkHook(hook: Hook, seen: Set<string>): void {
  if (seen.has(hook.id)) throw new HookRegistrationError(hook.id, 'duplicate id');
  if (hook.points.length === 0) throw new HookRegistrationError(hook.id, 'no hook points');
  const unknown = hook.points.filter((point) => !HOOK_POINTS.includes(point));
  if (unknown.length > 0) throw new HookRegistrationError(hook.id, `unknown hook point ${unknown.join(', ')}`);
  const timeoutInRange = Number.isInteger(hook.timeoutMs) && hook.timeoutMs > 0 && hook.timeoutMs <= MAX_HOOK_TIMEOUT_MS;
  if (!timeoutInRange) throw new HookRegistrationError(hook.id, `timeoutMs must be 1-${MAX_HOOK_TIMEOUT_MS}`);
}

class HookTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`timed out after ${timeoutMs}ms`);
  }
}

/** Aborts the hook's signal at the deadline and settles at once, so a hook that ignores its signal cannot stall a run. */
async function runWithTimeout(hook: Hook, context: HookContext): Promise<HookResult> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new HookTimeoutError(hook.timeoutMs));
    }, hook.timeoutMs);
  });
  try {
    return await Promise.race([hook.run(context, controller.signal), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

function isHookResult(value: unknown): value is HookResult {
  if (typeof value !== 'object' || value === null || !('action' in value)) return false;
  if (value.action === 'continue') return true;
  if (value.action === 'block') return 'reason' in value && typeof value.reason === 'string';
  if (value.action === 'annotate') return 'note' in value && typeof value.note === 'string';
  return false;
}

/**
 * Runs pipeline hooks in-process, in registration order. A hook error or timeout is logged; it blocks the run only
 * when the hook is fail-closed. The first block wins and later hooks at that point do not run.
 */
export class HookRunner {
  private readonly hooks: readonly Hook[];
  private readonly notes: string[] = [];

  constructor(
    hooks: readonly Hook[],
    private readonly logger: HookLogger,
  ) {
    const seen = new Set<string>();
    for (const hook of hooks) {
      checkHook(hook, seen);
      seen.add(hook.id);
    }
    this.hooks = hooks;
  }

  get annotations(): readonly string[] {
    return [...this.notes];
  }

  has(point: HookPoint): boolean {
    return this.hooks.some((hook) => hook.points.includes(point));
  }

  /** A fresh runner per run keeps annotations from leaking between runs. */
  fork(): HookRunner {
    return new HookRunner(this.hooks, this.logger);
  }

  async run(call: HookCall): Promise<HookVerdict> {
    const atPoint = this.hooks.filter((hook) => hook.points.includes(call.point));
    if (atPoint.length === 0) return { action: 'continue' };
    /** Read from the raw diff: masking can swallow a whole file section, and a path is a repository name, not ticket text. */
    const diffPaths = call.diff === undefined ? undefined : Object.freeze(parseDiffPaths(call.diff));
    const event = redactWorkEvent(call.event);
    const diff = call.diff === undefined ? undefined : redactDiff(call.diff);
    for (const hook of atPoint) {
      const context: HookContext = Object.freeze({ point: call.point, workflowId: call.workflowId, stepId: call.stepId, event, diff, diffPaths, outcome: call.outcome, annotations: Object.freeze([...this.notes]) });
      const verdict = await this.runOne(hook, context);
      if (verdict.action === 'block') return verdict;
    }
    return { action: 'continue' };
  }

  private async runOne(hook: Hook, context: HookContext): Promise<HookVerdict> {
    const fields = { hookId: hook.id, point: context.point, workflowId: context.workflowId, stepId: context.stepId };
    let result: unknown;
    try {
      result = await runWithTimeout(hook, context);
    } catch (error) {
      return this.onFailure(hook, fields, error instanceof Error ? error.message : 'unknown error');
    }
    if (!isHookResult(result)) return this.onFailure(hook, fields, 'returned an invalid result');
    if (result.action === 'annotate') {
      this.notes.push(`[${hook.id}] ${redactText(result.note)}`);
      return { action: 'continue' };
    }
    if (result.action === 'block') {
      const reason = redactText(result.reason);
      this.logger.warn({ ...fields, reason }, 'hook blocked the run');
      return { action: 'block', hookId: hook.id, reason };
    }
    return { action: 'continue' };
  }

  private onFailure(hook: Hook, fields: Record<string, unknown>, reason: string): HookVerdict {
    if (hook.failureMode === 'fail-closed') {
      this.logger.error({ ...fields, reason }, 'fail-closed hook failed; blocking the run');
      return { action: 'block', hookId: hook.id, reason: `hook failed: ${reason}` };
    }
    this.logger.warn({ ...fields, reason }, 'fail-open hook failed; continuing');
    return { action: 'continue' };
  }
}
