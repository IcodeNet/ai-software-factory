/**
 * One command that starts every local stand-in and keeps them up until Ctrl+C:
 * a fake model server, a local git remote with a seeded clone, and an env file that points the factory at both.
 * Nothing here is a real secret. The manifest file says where everything is, so a person or an agent can read it.
 *
 *   npm run standins            # prints the env file and manifest paths
 *   npm run factory -- --file <env file> config check
 */
import fs from 'node:fs';
import path from 'node:path';
import { createGitSandbox } from '../src/standins/git-sandbox';
import { startModelServer } from '../src/standins/model-server';

const STAND_IN_WEBHOOK_SECRET = 'stand-in-webhook-secret-not-real-0123456789';

async function main(): Promise<void> {
  const sandbox = createGitSandbox();
  const model = await startModelServer();
  const envFile = path.join(sandbox.root, '.env');
  const lines = [
    'DECISION_PROVIDER=keyword',
    'MODEL_LOW_PROVIDER=openai-compatible',
    `MODEL_LOW_URL=${model.url}`,
    'MODEL_HIGH_PROVIDER=openai-compatible',
    `MODEL_HIGH_URL=${model.url}`,
    `REPO_PATH=${sandbox.repoPath}`,
    `VERIFY_COMMANDS=${sandbox.verifyCommand}`,
    'VCS_PROVIDER=none',
    `SQLITE_DB_PATH=${path.join(sandbox.root, 'memory.db')}`,
  ];
  fs.writeFileSync(envFile, `${lines.join('\n')}\n`);
  const manifest = path.join(sandbox.root, 'standins.json');
  fs.writeFileSync(manifest, JSON.stringify({ root: sandbox.root, envFile, modelUrl: model.url, repoPath: sandbox.repoPath, originPath: sandbox.originPath, webhookSecret: STAND_IN_WEBHOOK_SECRET }, null, 2));
  console.log(`env file: ${envFile}`);
  console.log(`manifest: ${manifest}`);
  console.log(`stand-in model server: ${model.url}`);
  console.log('Set WEBHOOK_SECRET in the shell that starts the gateway (the value is in the manifest). Press Ctrl+C to stop and remove everything.');

  const stop = (): void => {
    void model.close().then(() => {
      sandbox.remove();
      process.exit(0);
    });
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
