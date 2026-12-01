import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CliContext } from '../types';

/** A context rooted in a fresh temp folder, with an empty shell env so the developer's own settings never leak in. */
export function makeMockCliContext(overrides: Partial<CliContext> = {}): CliContext {
  const cwd = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'factory-cli-test-'));
  return { cwd, env: {}, envFile: path.join(cwd, '.env'), ...overrides };
}

/** An invented secret-shaped value; tests assert it never appears in any output. */
export const MOCK_SECRET_VALUE = 'planted-marker-7f3a9c2e5b1d';
