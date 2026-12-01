import type { RunResult } from '../../lib/run-command';
import type { DoctorCommandDeps } from '../commands/doctor';

export const MOCK_FOUND: RunResult = { exitCode: 0, stdout: 'tool 1.0.0', stderr: '' };
export const MOCK_MISSING: RunResult = { exitCode: 1, stdout: '', stderr: 'spawn tool ENOENT' };

/** A runner that finds only the named binaries; any other is reported missing as execFile would. */
export function makeMockRunner(present: string[]): DoctorCommandDeps['tools']['runner'] {
  return async (command) => (present.includes(command) ? MOCK_FOUND : MOCK_MISSING);
}

function notExpected(): never {
  throw new Error('loader called although its setting is unset');
}

/** Every tool present; file loaders throw, because the default mock context leaves their settings unset. */
export function makeMockDoctorCommandDeps(overrides: Partial<DoctorCommandDeps> = {}): DoctorCommandDeps {
  return {
    tools: { runner: async () => MOCK_FOUND, sqliteProbe: () => ({ version: '3.50.0', matches: 1 }), pathExists: () => true, loadTemplates: () => ({}) },
    routing: { loadRules: notExpected },
    personas: { load: notExpected },
    risk: { loadTaxonomy: notExpected },
    scan: { programFound: () => true },
    defect: { pathExists: () => true, loadStaticMap: notExpected },
    ...overrides,
  };
}
