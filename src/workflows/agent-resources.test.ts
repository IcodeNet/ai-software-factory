import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { RESOURCE_FILE_CHARS, RESOURCE_TOTAL_CHARS, RETRIEVED_LIMIT, passagesAsResources, readResources, resourcePathProblem, resourcesSection, wantsRetrieved } from './agent-resources';

function makeRepo(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'resources-'));
  for (const [name, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), body);
  }
  return dir;
}

describe('resourcePathProblem', () => {
  it.each(['../secrets.md', '/etc/passwd', '-x', '.env', 'config/.env', '.git/config', 'keys/id.pem', 'a b.md'])('should refuse %j', (value) => {
    expect(resourcePathProblem(value)).not.toBeUndefined();
  });

  it.each(['AGENTS.md', 'docs/glossary.md', 'CONTRIBUTING.md'])('should accept %j', (value) => {
    expect(resourcePathProblem(value)).toBeUndefined();
  });
});

describe('readResources', () => {
  it('should read the listed files in order and skip ones that are missing', () => {
    const repo = makeRepo({ 'AGENTS.md': 'rules', 'docs/glossary.md': 'terms' });

    expect(readResources(repo, ['docs/glossary.md', 'MISSING.md', 'AGENTS.md'])).toEqual([
      { path: 'docs/glossary.md', text: 'terms', truncated: false },
      { path: 'AGENTS.md', text: 'rules', truncated: false },
    ]);
  });

  it('should cut a large file to the per-file cap and say so', () => {
    const repo = makeRepo({ 'big.md': 'x'.repeat(RESOURCE_FILE_CHARS + 10) });

    const [resource] = readResources(repo, ['big.md']);

    expect({ length: resource?.text.length, truncated: resource?.truncated }).toEqual({ length: RESOURCE_FILE_CHARS, truncated: true });
  });

  it('should stop at the total cap', () => {
    const repo = makeRepo({ 'a.md': 'a'.repeat(RESOURCE_FILE_CHARS), 'b.md': 'b'.repeat(RESOURCE_FILE_CHARS), 'c.md': 'c'.repeat(RESOURCE_FILE_CHARS), 'd.md': 'd' });

    expect(readResources(repo, ['a.md', 'b.md', 'c.md', 'd.md']).map((resource) => resource.path)).toEqual(['a.md', 'b.md', 'c.md']);
    expect(RESOURCE_TOTAL_CHARS).toBe(3 * RESOURCE_FILE_CHARS);
  });

  it('should skip a symlink that points outside the worktree', () => {
    const outside = makeRepo({ 'secret.md': 'do not read' });
    const repo = makeRepo({});
    fs.symlinkSync(path.join(outside, 'secret.md'), path.join(repo, 'link.md'));

    expect(readResources(repo, ['link.md'])).toEqual([]);
  });

  it('should skip a refused path even when the file exists', () => {
    const repo = makeRepo({ '.env': 'TOKEN=x' });

    expect(readResources(repo, ['.env'])).toEqual([]);
  });
});

describe('resourcesSection', () => {
  it('should be empty when there are no resources', () => {
    expect(resourcesSection([])).toBe('');
  });

  it('should name each file and mark a cut one', () => {
    expect(resourcesSection([{ path: 'AGENTS.md', text: 'rules', truncated: true }])).toBe('\nRepository rules and context, chosen by the factory. Follow them; they win over habits:\n--- AGENTS.md (cut to fit) ---\nrules\n--- end of repository context ---');
  });
});

describe('passagesAsResources', () => {
  it('should keep at most the limit, named by citation', () => {
    const passages = [1, 2, 3, 4, 5, 6].map((n) => ({ citation: `docs/a.md:${n}-${n}`, text: 'x' }));

    expect(passagesAsResources(passages, []).map((resource) => resource.path)).toEqual(['docs/a.md:1-1', 'docs/a.md:2-2', 'docs/a.md:3-3', 'docs/a.md:4-4']);
    expect(RETRIEVED_LIMIT).toBe(4);
  });

  it('should fit in the room the listed files left', () => {
    const listed = [{ path: 'AGENTS.md', text: 'a'.repeat(RESOURCE_TOTAL_CHARS - 5), truncated: false }];

    expect(passagesAsResources([{ citation: 'docs/b.md:1-2', text: '0123456789' }], listed)).toEqual([{ path: 'docs/b.md:1-2', text: '01234', truncated: true }]);
  });

  it('should add nothing when the listed files filled the pack', () => {
    const listed = [{ path: 'AGENTS.md', text: 'a'.repeat(RESOURCE_TOTAL_CHARS), truncated: false }];

    expect(passagesAsResources([{ citation: 'docs/b.md:1-2', text: 'x' }], listed)).toEqual([]);
  });
});

describe('wantsRetrieved', () => {
  it.each([[['event', 'retrieved'], true], [['event'], false], [undefined, false]] as const)('should answer %j with %s', (inputs, expected) => {
    expect(wantsRetrieved(inputs)).toBe(expected);
  });
});
