import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ticketSlug } from './ticket-slug';

describe('ticketSlug', () => {
  it.each([
    ['PROJ-1', 'proj-1'],
    ['DEMO-42', 'demo-42'],
    ['gold.1_a', 'gold.1_a'],
  ])('should only lower-case the plain id %s', (id, expected) => {
    expect(ticketSlug(id)).toBe(expected);
  });

  it('should replace a colon and add a hash of the original id', () => {
    expect(ticketSlug('generic-json:curl-1')).toMatch(/^generic-json-curl-1-[0-9a-f]{8}$/);
  });

  it('should keep two ids that clean to the same text apart', () => {
    expect(ticketSlug('a:b')).not.toBe(ticketSlug('a-b'));
  });

  it('should give the same slug each time for the same id', () => {
    expect(ticketSlug('x:y')).toBe(ticketSlug('x:y'));
  });

  it.each(['../../etc/passwd', 'a/b', '/abs', 'a\\b', '..', '.hidden', '-flag', 'has space', 'a..b', 'x.lock', 'trailing.', 'a~b', 'a^b', 'a?b', 'a*b', 'a[b'])('should give %j a name with no path or git-special characters', (id) => {
    const slug = ticketSlug(id);

    expect(slug).toMatch(/^[a-z0-9][a-z0-9._-]*$/);
    expect(slug).not.toContain('..');
    expect(slug.endsWith('.lock')).toBe(false);
    expect(slug.endsWith('.')).toBe(false);
  });

  it('should still give a name when the whole id is made of odd characters', () => {
    expect(ticketSlug(':::')).toMatch(/^ticket-[0-9a-f]{8}$/);
  });
});

describe('ticketSlug with real git', () => {
  const IDS = ['generic-json:curl-1', 'PROJ-1', '../../etc/passwd', 'a b', 'x.lock', 'a~b^c?d*e[f', '-flag', 'a..b', ':::'];

  it.each(IDS)('should make %j a branch name that git accepts', (id) => {
    const dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'slug-git-'));
    execFileSync('git', ['init', '-q'], { cwd: dir });
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'x'], { cwd: dir });

    execFileSync('git', ['check-ref-format', '--branch', `ai-factory/${ticketSlug(id)}`], { cwd: dir });
    execFileSync('git', ['branch', `quarantine/${ticketSlug(id)}`], { cwd: dir });

    fs.rmSync(dir, { recursive: true, force: true });
  });
});
