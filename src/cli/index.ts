#!/usr/bin/env node
import '../lib/node-guard';
import { formatText } from './format';
import { writeErr, writeOut } from './output';
import { runCli } from './run';

/** `npm run` moves to the package folder; INIT_CWD is where the person typed the command, so paths resolve there. */
const cwd = process.env.INIT_CWD ?? process.cwd();

/** Thin shell around runCli: print, then set the exit code. All logic lives in importable functions. */
async function main(): Promise<void> {
  const { json, result } = await runCli(process.argv.slice(2), process.env, cwd);
  if (json) writeOut(JSON.stringify(result, null, 2));
  else {
    const text = formatText(result);
    if (text.length > 0) (result.exitCode === 2 ? writeErr : writeOut)(text);
  }
  process.exitCode = result.exitCode;
}

main().catch((error: unknown) => {
  writeErr(`factory: unexpected error: ${error instanceof Error ? error.message : 'unknown'}`);
  process.exitCode = 1;
});
