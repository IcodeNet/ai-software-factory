/**
 * Starts the real `factory ui` against an isolated env file and writes the link to a file, so a browser-driving
 * agent can read it without scraping terminal output.
 *
 *   npm run standins:ui -- <env file> <port> <link file>
 *
 * The link holds the session token: keep it out of chat and logs.
 */
import fs from 'node:fs';
import { runCli } from '../src/cli/run';

async function main(): Promise<void> {
  const [envFile, port, linkFile] = process.argv.slice(2);
  if (envFile === undefined || port === undefined || linkFile === undefined) {
    console.error('usage: npm run standins:ui -- <env file> <port> <link file>');
    process.exitCode = 2;
    return;
  }
  const { result } = await runCli(['--file', envFile, 'ui', '--port', port], process.env, process.cwd());
  const data = result.data as { url?: string } | undefined;
  if (result.exitCode !== 0 || data?.url === undefined) {
    console.error(`ui did not start: ${result.problems.map((problem) => problem.message).join('; ')}`);
    process.exitCode = 1;
    return;
  }
  fs.writeFileSync(linkFile, data.url, { mode: 0o600 });
  console.log(`link written to ${linkFile}. Press Ctrl+C to stop.`);
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
