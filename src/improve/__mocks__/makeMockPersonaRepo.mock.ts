import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defaultPersonasDir } from '../../personas/loader';
import type { FailedJob } from '../evidence';

/** A folder standing in for a repository: `.git`, factory.json and a copy of the shipped personas. */
export function makeMockPersonaRepo(): { repo: string; personasDir: string; definitionFile: string } {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'persona-dry-run-')));
  // A `.git` folder, so the named-checkout check finds this folder as the repository.
  fs.mkdirSync(path.join(repo, '.git'));
  const personasDir = path.join(repo, 'personas');
  fs.cpSync(defaultPersonasDir(), personasDir, { recursive: true });
  const definitionFile = path.join(repo, 'factory.json');
  fs.writeFileSync(definitionFile, '{"schemaVersion":1,"name":"acme-widgets"}');
  return { repo, personasDir, definitionFile };
}

/** `count` tickets held by the reviewer, each a run created on `day` (2026-12-DD), with `reason` as its stored error. */
export function makeMockRejectedJobs(count: number, day = '10', reason = 'review gate rejected: the change misses an acceptance criterion'): FailedJob[] {
  return Array.from({ length: count }, (_, n) => ({ id: `job-${n + 1}`, key: `ACME-${n + 1}`, state: 'quarantined' as const, createdAt: `2026-12-${day}T10:00:00.000Z`, result: `held (REVIEW_REJECTED): ${reason}`, lastError: reason }));
}
