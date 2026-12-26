import { createHash } from 'node:crypto';
import fs from 'node:fs';

/** A small persona file for the lesson tests; `body` is everything after the front matter. */
export function makeMockPersonaFile(options: { id?: string; tools?: string; deny?: string; body?: string } = {}): string {
  return [
    '---',
    `id: ${options.id ?? 'coder'}`,
    'job: Make the code change a ticket asks for.',
    'tone: Careful.',
    'tier: high',
    `allowedTools: [${options.tools ?? 'read-file, write-file, run-verify'}]`,
    'filePolicy:',
    '  allow:',
    '    - "src/**"',
    '  deny:',
    `    - "${options.deny ?? '**/.env'}"`,
    'inputs: [event]',
    'outputSchemaRef: change-summary',
    '---',
    options.body ?? 'Change only what the ticket needs.',
    '',
  ].join('\n');
}

/** `count` lines in the factory's `- [<id>] ` form, for the section cap. */
export function makeMockFactoryLines(count: number): string {
  return Array.from({ length: count }, (_, n) => `- [person-${n}] A line a person wrote.`).join('\n');
}

/** The SHA-256 of a file's bytes as they are now, to compare with a hash taken earlier. */
export function makeMockFileSha256(file: string): string {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}
