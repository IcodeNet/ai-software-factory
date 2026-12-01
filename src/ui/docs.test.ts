import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { isSafeDocPath, listDocs, plainText, readDoc, searchDocs } from './docs';

const made: string[] = [];

function makeDocs(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'factory-docs-'));
  made.push(root);
  const docs = path.join(root, 'docs');
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(docs, name)), { recursive: true });
    fs.writeFileSync(path.join(docs, name), text);
  }
  return docs;
}

afterEach(() => {
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('isSafeDocPath', () => {
  it('should accept a plain markdown path with folders', () => {
    expect(isSafeDocPath('architecture/overview.md')).toBe(true);
  });

  it.each(['../secret.md', 'a/../../b.md', '/etc/passwd.md', '-rf.md', 'a b.md', 'notes.txt', 'a\\b.md', 'a.md\0', ''])('should refuse %j', (candidate) => {
    expect(isSafeDocPath(candidate)).toBe(false);
  });
});

describe('plainText', () => {
  it('should take off heading marks, list marks, code ticks, bold and link targets', () => {
    expect(plainText('- **`pipeline.ts`**: steps, see [the ADR](a.md)')).toBe('pipeline.ts: steps, see the ADR');
  });

  it('should drop strike-through marks', () => {
    expect(plainText('~~Should it stay?~~ No.')).toBe('Should it stay? No.');
  });
});

describe('listDocs', () => {
  it('should use a level-three heading as the title when the page has no level-one heading', () => {
    expect(listDocs(makeDocs({ 'start.md': '### What this repo is\ntext' }))[0]?.title).toBe('What this repo is');
  });

  it('should list pages with the first heading as title and the folder as section', () => {
    const docs = makeDocs({ 'faq.md': '# Questions\n', 'architecture/overview.md': '# The whole system\n' });

    expect(listDocs(docs)).toEqual([
      { path: 'architecture/overview.md', title: 'The whole system', section: 'architecture' },
      { path: 'faq.md', title: 'Questions', section: 'docs' },
    ]);
  });

  it('should use the path as title when a page has no heading', () => {
    expect(listDocs(makeDocs({ 'plain.md': 'no heading here' }))[0]?.title).toBe('plain.md');
  });

  it('should return an empty list when the docs folder is missing', () => {
    expect(listDocs('/nonexistent-docs-folder')).toEqual([]);
  });

  it('should skip hidden folders and files that are not markdown', () => {
    const docs = makeDocs({ '.hidden/a.md': '# a', 'b.txt': 'b', 'c.md': '# c' });

    expect(listDocs(docs).map((entry) => entry.path)).toEqual(['c.md']);
  });
});

describe('readDoc', () => {
  it('should return the text of a listed page', () => {
    expect(readDoc(makeDocs({ 'faq.md': '# Questions\nbody' }), 'faq.md')).toBe('# Questions\nbody');
  });

  it('should return undefined for a path that climbs out of the folder', () => {
    const docs = makeDocs({ 'faq.md': '# q' });
    fs.writeFileSync(path.join(path.dirname(docs), 'secret.md'), 'secret');

    expect(readDoc(docs, '../secret.md')).toBeUndefined();
  });

  it('should return undefined when a link inside docs leads outside it', () => {
    const docs = makeDocs({ 'faq.md': '# q' });
    const outside = path.join(path.dirname(docs), 'outside.md');
    fs.writeFileSync(outside, 'outside text');
    fs.symlinkSync(outside, path.join(docs, 'link.md'));

    expect(readDoc(docs, 'link.md')).toBeUndefined();
  });

  it('should return undefined for a missing page', () => {
    expect(readDoc(makeDocs({ 'faq.md': '# q' }), 'nope.md')).toBeUndefined();
  });
});

describe('searchDocs', () => {
  const docs = () => makeDocs({ 'a.md': '# Quarantine\nA failed ticket ends on a quarantine branch.', 'b.md': '# Other\nWe mention the quarantine word once.', 'c.md': '# Nothing\nunrelated' });

  it('should put a title match before a body match', () => {
    expect(searchDocs(docs(), 'quarantine').map((hit) => hit.path)).toEqual(['a.md', 'b.md']);
  });

  it('should need every word of the query', () => {
    expect(searchDocs(docs(), 'quarantine branch').map((hit) => hit.path)).toEqual(['a.md']);
  });

  it('should show the matching line as the snippet', () => {
    expect(searchDocs(docs(), 'once')[0]?.snippet).toBe('We mention the quarantine word once.');
  });

  it('should return nothing for a one-letter query', () => {
    expect(searchDocs(docs(), 'q')).toEqual([]);
  });
});
