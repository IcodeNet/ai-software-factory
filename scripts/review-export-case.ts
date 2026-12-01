/**
 * Turns a real branch, such as a held ticket's quarantine branch, into a review catch-rate case: the files it
 * changed, before and after, against the base branch. The case has no label: a person adds `planted` (what was
 * wrong, in which file, in which words) before it counts, because a held ticket says that it failed, not why.
 * Usage: npm run review:export-case -- --repo <path> --branch <branch> --base <base> --criteria <text> --out <file>
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { reviewCaseSchema } from '../src/review-eval/score';

const MAX_FILE_BYTES = 50_000;
const SAFE_REF = /^[A-Za-z0-9._/-]+$/;

function arg(name: string): string {
  const index = process.argv.indexOf(name);
  const value = index === -1 ? undefined : process.argv[index + 1];
  if (value === undefined || value.startsWith('--')) throw new Error(`${name} is required`);
  return value;
}

function git(repo: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8', maxBuffer: 20_000_000, stdio: ['ignore', 'pipe', 'pipe'] });
}

/** A file's text at a ref, or undefined when it did not exist there. Binary or huge files are left out. */
function fileAt(repo: string, ref: string, file: string): string | undefined {
  try {
    const text = git(repo, 'show', `${ref}:${file}`);
    return text.length > MAX_FILE_BYTES || text.includes('\u0000') ? undefined : text;
  } catch {
    return undefined;
  }
}

function main(): void {
  const repo = path.resolve(arg('--repo'));
  const branch = arg('--branch');
  const base = arg('--base');
  for (const ref of [branch, base]) if (!SAFE_REF.test(ref) || ref.startsWith('-') || ref.includes('..')) throw new Error(`not a plain branch name: ${ref}`);
  const mergeBase = git(repo, 'merge-base', base, branch).trim();
  const changed = git(repo, 'diff', '--name-only', mergeBase, branch).split('\n').filter((line) => line !== '');
  const before: Record<string, string> = {};
  const after: Record<string, string> = {};
  for (const file of changed) {
    const old = fileAt(repo, mergeBase, file);
    const now = fileAt(repo, branch, file);
    if (old !== undefined) before[file] = old;
    if (now !== undefined) after[file] = now;
  }
  const id = branch.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const reviewCase = reviewCaseSchema.parse({ id, acceptanceCriteria: arg('--criteria'), before, after });
  fs.writeFileSync(path.resolve(arg('--out')), `${JSON.stringify(reviewCase, null, 2)}\n`);
  console.log(`wrote ${changed.length} changed file(s) from ${branch}; add "planted" before using it as a planted case`);
}

main();
