import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface GitSandbox {
  root: string;
  /** The bare repository that stands in for a hosted remote. */
  originPath: string;
  /** The clone the factory works in: put this in `REPO_PATH`. */
  repoPath: string;
  /** A passing check command for `VERIFY_COMMANDS`. */
  verifyCommand: string;
  remove: () => void;
}

const CHECK_JS = "console.log('check passed');\n";

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'user.name=Stand-in', '-c', 'user.email=stand-in@users.noreply.local', ...args], { cwd, stdio: 'ignore' });
}

/** A local bare remote, a seeded clone and a tiny passing check, all under a throwaway folder. */
export function createGitSandbox(parent = process.env.TMPDIR ?? os.tmpdir()): GitSandbox {
  const root = fs.mkdtempSync(path.join(parent, 'factory-standin-'));
  const originPath = path.join(root, 'origin.git');
  const seedPath = path.join(root, 'seed');
  const repoPath = path.join(root, 'work');
  execFileSync('git', ['init', '--bare', '-b', 'main', originPath], { stdio: 'ignore' });
  fs.mkdirSync(seedPath);
  fs.writeFileSync(path.join(seedPath, 'check.js'), CHECK_JS);
  git(seedPath, 'init', '-b', 'main');
  git(seedPath, 'add', '-A');
  git(seedPath, 'commit', '-m', 'seed');
  git(seedPath, 'remote', 'add', 'origin', originPath);
  git(seedPath, 'push', 'origin', 'main');
  git(root, 'clone', originPath, repoPath);
  return { root, originPath, repoPath, verifyCommand: 'node check.js', remove: () => fs.rmSync(root, { recursive: true, force: true }) };
}
