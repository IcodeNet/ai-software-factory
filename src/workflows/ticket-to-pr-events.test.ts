import { describe, expect, it, vi } from 'vitest';
import { FAILING_RUN, PASSING_RUN } from '../gateway/__mocks__/makeMockEngineDeps.mock';
import { makeMockWorkItem } from '../ports/__mocks__/makeMockWorkItem.mock';
import type { RunEventInput } from '../ports/run-event';
import type { WorkItem } from '../ports/work-item';
import { makeMockPipelineDeps } from './__mocks__/makeMockPipelineDeps.mock';
import { runTicketToPr, type PipelineDeps } from './ticket-to-pr';

/**
 * The ordered run events of fixture tickets (ADR 0130, build step 1). Later build steps add an optional plan stage;
 * with it off, these sequences must not change. Only type, step, outcome, attempt, cause and the skip flag are compared, never ids or times.
 */
type Seen = Pick<RunEventInput, 'type' | 'step' | 'outcome'> & { attempt?: unknown; cause?: unknown; skipped?: unknown };

async function eventsOf(overrides: Partial<PipelineDeps>, item: WorkItem = makeMockWorkItem()): Promise<Seen[]> {
  const events: RunEventInput[] = [];
  await runTicketToPr(item, makeMockPipelineDeps({ ...overrides, events: { emit: (event) => void events.push(event) } }));
  return events.map(({ type, step, outcome, payload }) => ({ type, step, outcome, attempt: payload?.['attempt'], cause: payload?.['cause'], skipped: payload?.['skipped'] }));
}

const started = (step: string, attempt = 1): Seen => ({ type: 'step.started', step, outcome: undefined, attempt, cause: undefined, skipped: undefined });
const finished = (step: string, attempt = 1): Seen => ({ type: 'step.finished', step, outcome: undefined, attempt, cause: undefined, skipped: undefined });
const failed = (step: string, attempt: number, cause: string): Seen => ({ type: 'step.failed', step, outcome: undefined, attempt, cause, skipped: undefined });
const run = (type: 'run.started' | 'run.finished', outcome?: 'succeeded' | 'failed'): Seen => ({ type, step: undefined, outcome, attempt: undefined, cause: undefined, skipped: undefined });
const skippedTriage: Seen = { type: 'step.finished', step: 'triage', outcome: undefined, attempt: 1, cause: undefined, skipped: true };

describe('ticket-to-pr run events', () => {
  it('should emit every step once when a ticket passes first time', async () => {
    await expect(eventsOf({})).resolves.toEqual([run('run.started'), started('triage'), finished('triage'), started('recall'), finished('recall'), started('implement'), finished('implement'), started('verify'), finished('verify'), started('dispatch'), finished('dispatch'), run('run.finished', 'succeeded')]);
  });

  it('should emit a failed and a passed verify try when a ticket heals once', async () => {
    const verify = vi.fn().mockResolvedValueOnce(FAILING_RUN).mockResolvedValueOnce(PASSING_RUN);

    await expect(eventsOf({ verify })).resolves.toEqual([run('run.started'), started('triage'), finished('triage'), started('recall'), finished('recall'), started('implement'), finished('implement'), started('verify'), failed('verify', 1, 'failed'), started('verify', 2), finished('verify', 2), started('dispatch'), finished('dispatch'), run('run.finished', 'succeeded')]);
  });

  it('should emit three failed verify tries and a failed run when a ticket is quarantined', async () => {
    await expect(eventsOf({ verify: vi.fn(async () => FAILING_RUN) })).resolves.toEqual([run('run.started'), started('triage'), finished('triage'), started('recall'), finished('recall'), started('implement'), finished('implement'), started('verify'), failed('verify', 1, 'failed'), started('verify', 2), failed('verify', 2, 'failed'), started('verify', 3), failed('verify', 3, 'failed'), run('run.finished', 'failed')]);
  });

  it('should emit one failed verify try when the ticket asks for max attempts: 1', async () => {
    const item = makeMockWorkItem({ acceptanceCriteria: 'greet("Ada") returns "Hello, Ada"\nmax attempts: 1' });

    await expect(eventsOf({ verify: vi.fn(async () => FAILING_RUN) }, item)).resolves.toEqual([run('run.started'), started('triage'), finished('triage'), started('recall'), finished('recall'), started('implement'), finished('implement'), started('verify'), failed('verify', 1, 'failed'), run('run.finished', 'failed')]);
  });

  it('should end after a skipped triage when triage routes the ticket to skip', async () => {
    const triage = vi.fn(async () => ({ needsCode: false, routing: 'skip' as const, confidence: 0.2, provider: 'keyword', needsHuman: true }));

    await expect(eventsOf({ triage })).resolves.toEqual([run('run.started'), started('triage'), skippedTriage, run('run.finished', 'succeeded')]);
  });

  it('should stop at implement with no agent run when the baseline check fails', async () => {
    const baselineCheck = vi.fn(async () => ({ passed: false, output: 'main is red' }));

    await expect(eventsOf({ baselineCheck })).resolves.toEqual([run('run.started'), started('triage'), finished('triage'), started('recall'), finished('recall'), started('implement'), failed('implement', 1, 'failed'), run('run.finished', 'failed')]);
  });

  it('should stop at implement as idle when the agent goes silent past the idle limits', async () => {
    const launchAgent = vi.fn(() => new Promise<never>(() => undefined));

    await expect(eventsOf({ launchAgent, agentIdleTimeoutMs: 20, verifyIdleTimeoutMs: 1000 })).resolves.toEqual([run('run.started'), started('triage'), finished('triage'), started('recall'), finished('recall'), started('implement'), failed('implement', 1, 'idle_timeout'), run('run.finished', 'failed')]);
  });
});
