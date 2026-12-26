import { failureMessage } from '../bench/bench';
import { GOLDEN_DIR, readGoldenDir, replayGolden } from '../bench/golden';
import type { PersonaFolders } from './open-pr';

/** Paths in an error (a temporary folder differs per run) are replaced, so two runs that fail alike give the same line. */
const withoutPaths = (text: string) => text.replace(/(?:[A-Za-z]:)?[\\/][^\s:'",]+/g, '<path>');

/**
 * One line per golden ticket: its name and what the replay observed, or how it failed, run in process with the given
 * persona folders. Offline, as `npm run replay:golden` is (ADR 0136). The scripted agent ignores the persona's words,
 * so equal lines before and after a change prove the folders load and nothing the replay sees changed, not that the
 * line helps.
 */
export async function goldenOutcomes(folders: PersonaFolders, dir: string = GOLDEN_DIR): Promise<string[]> {
  // Silent for this replay only: its log lines would land on stdout and break `improve propose --json`; `factory bench` keeps its own level.
  const settings = { LOG_LEVEL: 'silent', PERSONAS_DIR: folders.defaultsDir, ...(folders.projectDir === undefined ? {} : { PERSONAS_PROJECT_DIR: folders.projectDir }) };
  const lines: string[] = [];
  for (const file of readGoldenDir(dir)) {
    if ('problems' in file) {
      lines.push(`${file.name}: invalid file`);
      continue;
    }
    try {
      lines.push(`${file.name}: ${JSON.stringify((await replayGolden(file.golden, settings)).observed)}`);
    } catch (error) {
      lines.push(`${file.name}: threw ${withoutPaths(failureMessage(error))}`);
    }
  }
  return lines;
}

/**
 * How many golden tickets ran to the end and how many stopped with an error, read from goldenOutcomes' lines;
 * `policyStops` counts the stops where a persona refused a file outside its policy.
 */
export function goldenSummary(lines: readonly string[]): { total: number; completed: number; stopped: number; policyStops: number } {
  const stops = lines.filter((line) => /^[^:]+: (threw |invalid file$)/.test(line));
  return { total: lines.length, completed: lines.length - stops.length, stopped: stops.length, policyStops: stops.filter((line) => line.includes('changed files outside its policy')).length };
}
