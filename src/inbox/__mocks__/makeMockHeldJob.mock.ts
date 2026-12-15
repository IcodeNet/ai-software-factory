import type { JobSummary } from '../../ledger/job-ledger';

/** A ticket quarantined after three failed checks, kept on its quarantine branch; override the fields under test. */
export function makeMockHeldJob(overrides: Partial<JobSummary> = {}): JobSummary {
  return {
    id: 'job-1',
    key: 'ACME-7',
    source: 'generic-json',
    summary: 'Add greet helper',
    state: 'quarantined',
    attempts: 1,
    recoveries: 0,
    createdAt: '2026-12-01T09:00:00.000Z',
    updatedAt: '2026-12-01T09:30:00.000Z',
    result: 'held (VERIFY_FAILING): tests failed 3 times; kept on quarantine/acme-7',
    ...overrides,
  };
}
