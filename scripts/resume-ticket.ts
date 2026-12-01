/**
 * Runs one quarantined ticket again from its branch. `factory resume` starts this script with the merged settings in
 * its environment and the ticket file path in RESUME_TICKET_FILE. It prints one JSON line: the ticket outcome.
 * Usage: RESUME_TICKET_FILE=./ticket.json RESUME_FROM_BRANCH=quarantine/proj-1 npx tsx scripts/resume-ticket.ts
 */
import '../src/lib/node-guard';
import { explainSystemError } from '../src/lib/explain-error';
import fs from 'node:fs';
import { z } from 'zod';
import { loadConfig } from '../src/config/env';
import { wire } from '../src/gateway/index';
import type { WorkItem } from '../src/ports/work-item';
import { createLogger } from '../src/logging/logger';
import { runTicketToPr } from '../src/workflows/ticket-to-pr';

const ticketSchema = z.object({ id: z.string(), title: z.string(), description: z.string(), acceptanceCriteria: z.string() });

async function main(): Promise<void> {
  const file = process.env.RESUME_TICKET_FILE;
  const fromBranch = process.env.RESUME_FROM_BRANCH;
  if (!file || !fromBranch) throw new Error('RESUME_TICKET_FILE and RESUME_FROM_BRANCH are required');
  const item: WorkItem = ticketSchema.parse(JSON.parse(fs.readFileSync(file, 'utf8')));
  const config = loadConfig(process.env);
  const { memory, workspace, pipelineDeps } = wire(config, createLogger(config.LOG_LEVEL));
  try {
    await workspace.ensureClone(config.REPO_URL);
    const feedback = process.env.RESUME_FEEDBACK;
    const existingPullRequest = process.env.RESUME_PULL_REQUEST;
    const outcome = await runTicketToPr(item, pipelineDeps, { resumeFromBranch: fromBranch, ...(feedback ? { feedback } : {}), ...(existingPullRequest ? { existingPullRequest } : {}) });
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
