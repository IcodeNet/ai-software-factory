import { describe, expect, it, vi } from 'vitest';
import type { TicketDraft } from '../ports/ticket';
import { createQueueTicketAdapter, workItemFrom } from './queue-ticket';

const DRAFT: TicketDraft = { project: '', title: 'Add a test for the limit edge', body: 'Cover spend equal to the limit.', type: 'Task', labels: ['factory-scan'], correlationId: 'scan-1234:cost/limit-test' };

describe('workItemFrom', () => {
  it('should turn the draft into a ticket with a stable id from its fingerprint', () => {
    expect(workItemFrom(DRAFT)).toEqual({ id: 'improve-cost-limit-test', title: 'Add a test for the limit edge', description: 'Cover spend equal to the limit.', acceptanceCriteria: 'The change described above is made, and the existing checks pass.' });
  });

  it('should give the same id for the same suggestion from another scan run', () => {
    expect(workItemFrom({ ...DRAFT, correlationId: 'scan-9999:cost/limit-test' }).id).toBe('improve-cost-limit-test');
  });
});

describe('createQueueTicketAdapter', () => {
  it('should queue the suggestion and answer with its id when not a dry run', async () => {
    const submit = vi.fn(() => 'accepted' as const);

    const ref = await createQueueTicketAdapter(submit).create(DRAFT);

    expect({ ref, submitted: submit.mock.calls.length }).toEqual({ ref: { ref: 'improve-cost-limit-test', url: 'queue:improve-cost-limit-test' }, submitted: 1 });
  });

  it('should queue nothing in a dry run', async () => {
    const submit = vi.fn(() => 'accepted' as const);

    const preview = await createQueueTicketAdapter(submit).create(DRAFT, { dryRun: true });

    expect({ mode: preview.mode, submitted: submit.mock.calls.length }).toEqual({ mode: 'dry-run', submitted: 0 });
  });

  it('should fail when the queue is closed, so the scan releases the fingerprint and tries again later', async () => {
    await expect(createQueueTicketAdapter(() => 'closed').create(DRAFT)).rejects.toThrow('the factory queue is closed');
  });
});
