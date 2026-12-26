import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { FailedJob } from '../evidence';

/** The definition text the workflow tests start from: the plan stage on, the gate expiry unset. */
export const MOCK_PLAN_DEFINITION = '{"schemaVersion":1,"name":"acme-widgets","workflows":{"ticketToPr":{"plan":{"enabled":true}}}}\n';

/** A folder standing in for a repository: `.git` and factory.json with `definition` as its text. */
export function makeMockWorkflowRepo(definition: string = MOCK_PLAN_DEFINITION): { repo: string; definitionFile: string } {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-dry-run-')));
  fs.mkdirSync(path.join(repo, '.git'));
  const definitionFile = path.join(repo, 'factory.json');
  fs.writeFileSync(definitionFile, definition);
  return { repo, definitionFile };
}

/** `count` tickets whose plan gate expired, each a run created on `day` (2026-12-DD), with `reason` as its stored error. */
export function makeMockExpiredJobs(count: number, day = '10', reason = 'plan gate gate-1 expired after 72 hours'): FailedJob[] {
  return Array.from({ length: count }, (_, n) => ({ id: `job-${n + 1}`, key: `ACME-${n + 1}`, state: 'failed' as const, createdAt: `2026-12-${day}T10:00:00.000Z`, result: `held (GATE_EXPIRED): ${reason}`, lastError: reason }));
}
