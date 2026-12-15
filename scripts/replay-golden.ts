/**
 * Golden-ticket replay: runs each examples/golden/*.json ticket through the real ticket-to-pr workflow, offline,
 * and compares what happened with what the file expects. Keyword decisions, the fake model, the scripted runner,
 * a throwaway git repo per ticket and VCS_PROVIDER=none, so no network and no paid service is touched.
 * A ticket whose run throws gets a FAIL line with the masked error and the rest still run.
 * Exits 1 when any outcome differs or any run throws. Usage: npx tsx scripts/replay-golden.ts [<dir>]
 */
import path from 'node:path';
import { failureMessage } from '../src/bench/bench';
import { differences, GOLDEN_DIR, readGoldenDir, replayGolden } from '../src/bench/golden';

async function main(): Promise<void> {
  const dir = path.resolve(process.argv[2] ?? GOLDEN_DIR);
  const files = readGoldenDir(dir);
  if (files.length === 0) {
    console.error(`no golden tickets in ${dir}`);
    process.exitCode = 1;
    return;
  }
  let failed = 0;
  for (const file of files) {
    if ('problems' in file) {
      failed += 1;
      console.log(`FAIL  ${file.name}  invalid file: ${file.problems.join('; ')}`);
      continue;
    }
    let diff: string[];
    try {
      diff = differences(file.golden.expected, (await replayGolden(file.golden)).observed);
    } catch (error) {
      diff = [`the run threw: ${failureMessage(error)}`];
    }
    if (diff.length > 0) failed += 1;
    console.log(`${diff.length === 0 ? 'ok  ' : 'FAIL'}  ${file.name}${diff.length === 0 ? '' : `\n      ${diff.join('\n      ')}`}`);
  }
  console.log(`\n${files.length - failed}/${files.length} golden tickets match`);
  if (failed > 0) process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
