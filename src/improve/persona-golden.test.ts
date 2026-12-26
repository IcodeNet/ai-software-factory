import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { defaultPersonasDir } from '../personas/loader';
import { addLesson } from './persona-lessons';
import { goldenOutcomes, goldenSummary } from './persona-golden';

const temp: string[] = [];
const copyOfShipped = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'persona-golden-'));
  temp.push(dir);
  fs.cpSync(defaultPersonasDir(), dir, { recursive: true });
  return dir;
};
afterEach(() => {
  for (const dir of temp.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('goldenOutcomes', () => {
  it('should give the same lines before and after a lesson is added to the coder', async () => {
    const dir = copyOfShipped();
    const before = await goldenOutcomes({ defaultsDir: dir });
    const coder = path.join(dir, 'coder.md');
    const added = addLesson({ source: fs.readFileSync(coder, 'utf8'), file: coder, lessonId: 'review-rejected-1' });
    fs.writeFileSync(coder, added.ok ? added.source : '');

    expect({ count: before.length, same: JSON.stringify(await goldenOutcomes({ defaultsDir: dir })) === JSON.stringify(before) }).toEqual({ count: 5, same: true });
  }, 120_000);

  it('should give other lines when the persona folder does not load', async () => {
    const dir = copyOfShipped();
    const before = await goldenOutcomes({ defaultsDir: dir });
    fs.rmSync(path.join(dir, 'fixer.md'));

    expect(JSON.stringify(await goldenOutcomes({ defaultsDir: dir })) === JSON.stringify(before)).toBe(false);
  }, 120_000);

  it('should print nothing on stdout when LOG_LEVEL is info, so --json stays valid', () => {
    const root = path.join(__dirname, '..', '..');
    const code = `import { goldenOutcomes } from ${JSON.stringify(path.join(__dirname, 'persona-golden.ts'))}; goldenOutcomes({ defaultsDir: ${JSON.stringify(defaultPersonasDir())} }).then(() => undefined);`;
    const stdout = execFileSync(path.join(root, 'node_modules', '.bin', 'tsx'), ['-e', code], { cwd: root, env: { ...process.env, LOG_LEVEL: 'info' }, stdio: ['ignore', 'pipe', 'ignore'] }).toString();

    expect(stdout).toBe('');
  }, 120_000);

});

describe('goldenSummary', () => {
  it('should count the tickets that ran to the end and the ones that stopped with an error', () => {
    expect(goldenSummary(['gold-1.json: {"status":"pr_opened"}', 'gold-2.json: threw persona coder changed files outside its policy: greet.js', 'gold-3.json: invalid file'])).toEqual({ total: 3, completed: 1, stopped: 2, policyStops: 1 });
  });
});
