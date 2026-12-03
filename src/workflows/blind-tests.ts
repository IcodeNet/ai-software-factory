import type { WorkItem } from '../ports/work-item';
import { untrustedBlock } from '../lib/untrusted-text';

/** What an independent test run is told. It carries the ticket and nothing else, so the author of the tests can not copy the code's mistakes. */
export function blindTestTask(item: Pick<WorkItem, 'id' | 'title' | 'description' | 'acceptanceCriteria'>, testFile: string): string {
  const requirements = item.acceptanceCriteria.trim() === '' ? item.description : item.acceptanceCriteria;
  return [
    'You write tests only. You have not seen the code that implements this ticket, and you must not look for it.',
    'Write ONE test file from the ticket text below. Name each test for the behaviour it guarantees: "should <behaviour> when <condition>". Assert against literal values. Put no loops or branches in a test.',
    `Write the file to exactly this path and nowhere else: ${testFile}`,
    'Import only what the ticket names. If the ticket does not name a function, file or export, write no test for it and say so in one line at the end.',
    '',
    untrustedBlock('ticket', `Ticket ${item.id}: ${item.title}\nRequirements:\n${requirements}`),
  ].join('\n');
}

/** Where the blind test file is written, inside the empty scratch folder. Fixed, so nothing the ticket says can choose another path. */
export const BLIND_TEST_FILE = 'blind.test.ts';
