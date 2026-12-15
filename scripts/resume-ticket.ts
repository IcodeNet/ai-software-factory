/**
 * Runs one quarantined ticket again from its branch. `factory resume` starts this script with the merged settings in
 * its environment and the ticket file path in RESUME_TICKET_FILE. It prints one JSON line: the ticket outcome.
 * With RESUME_JOB_KEY set (by `factory resume`, not by `factory pr fix`) and the job ledger on, the outcome is also
 * recorded as a finished ledger row for that job key, so the "waiting on you" inbox stops listing the old hold.
 * Usage: RESUME_TICKET_FILE=./ticket.json RESUME_FROM_BRANCH=quarantine/proj-1 npx tsx scripts/resume-ticket.ts
 */
import '../src/lib/node-guard';
import { explainSystemError } from '../src/lib/explain-error';
import fs from 'node:fs';
import { z } from 'zod';
import { loadConfig } from '../src/config/env';
import { wire } from '../src/gateway/index';
import type { WorkItem } from '../src/ports/work-item';
import { recordResumedRun } from '../src/ledger/resumed-run';
import { createLogger } from '../src/logging/logger';
import { runTicketToPr } from '../src/workflows/ticket-to-pr';

const ticketSchema = z.object({ id: z.string(), title: z.string(), description: z.string(), acceptanceCriteria: z.string() });

async function main(): Promise<void> {
  const file = process.env.RESUME_TICKET_FILE;
  const fromBranch = process.env.RESUME_FROM_BRANCH;
  if (!file || !fromBranch) throw new Error('RESUME_TICKET_FILE and RESUME_FROM_BRANCH are required');
  const item: WorkItem = ticketSchema.parse(JSON.parse(fs.readFileSync(file, 'utf8')));
  const config = loadConfig(process.env);
  const logger = createLogger(config.LOG_LEVEL);
  const { memory, workspace, pipelineDeps } = wire(config, logger);
  try {
    await workspace.ensureClone(config.REPO_URL);
    const feedback = process.env.RESUME_FEEDBACK;
    const existingPullRequest = process.env.RESUME_PULL_REQUEST;
    const outcome = await runTicketToPr(item, pipelineDeps, { resumeFromBranch: fromBranch, ...(feedback ? { feedback } : {}), ...(existingPullRequest ? { existingPullRequest } : {}) });
    const jobKey = process.env.RESUME_JOB_KEY;
    if (jobKey) {
      try {
        const jobId = recordResumedRun(config, jobKey, item, outcome);
        if (jobId !== undefined) logger.info({ jobId, ticketId: jobKey }, 'resumed run recorded in the job ledger');
      } catch (error) {
        logger.warn({ ticketId: jobKey, reason: error instanceof Error ? error.message : 'unknown' }, 'could not record the resumed run in the job ledger; the old hold stays in the inbox');
      }
    }
    process.stdout.write(`${JSON.stringify(outcome)}\n`);
  } finally {
    memory.close();
  }
}

main().catch((error: unknown) => {
  const explained = explainSystemError(error);
  process.stderr.write(`resume failed: ${explained ?? (error instanceof Error ? error.message : 'unknown error')}\n`);
  process.exitCode = 1;
});
