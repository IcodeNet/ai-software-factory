import type { WindowJob } from '../../ledger/job-ledger';

/** A ticket accepted at 09:00 and finished as done with a pull request at 09:30; override the fields under test. */
export function makeMockWindowJob(overrides: Partial<WindowJob> = {}): WindowJob {
  return {
    id: 'job-1',
    key: 'ACME-1',
    source: 'jira-or-ado',
    summary: 'Add greet helper',
    state: 'done',
    attempts: 1,
    recoveries: 0,
    createdAt: '2026-11-20T09:00:00.000Z',
    updatedAt: '2026-11-20T09:30:00.000Z',
    result: 'pull request https://example.test/acme/widgets/pull/7',
    ticket: true,
    ...overrides,
  };
}
