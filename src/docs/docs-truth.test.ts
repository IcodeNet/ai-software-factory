import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, normalize } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = process.cwd();

function walk(dir: string, keep: (file: string) => boolean): string[] {
  const found: string[] = [];
  for (const name of readdirSync(join(ROOT, dir))) {
    const relative = join(dir, name);
    if (statSync(join(ROOT, relative)).isDirectory()) {
      found.push(...walk(relative, keep));
    } else if (keep(relative)) {
      found.push(relative);
    }
  }
  return found;
}

const docFiles = ['README.md', ...walk('docs', (file) => file.endsWith('.md'))];
const sourceFiles = walk('src', (file) => file.endsWith('.ts') && !file.endsWith('.test.ts'));
const withoutFences = (text: string): string => text.replace(/```[\s\S]*?```/g, '');

describe('docs match the repo', () => {
  it('should resolve every relative markdown link when the docs are read', () => {
    const broken: string[] = [];
    for (const file of docFiles) {
      const text = withoutFences(readFileSync(join(ROOT, file), 'utf8'));
      for (const match of text.matchAll(/\]\(([^)#\s]+)(?:#[^)]*)?\)/g)) {
        const target = match[1] ?? '';
        if (/^(https?:|mailto:)/.test(target)) continue;
        if (!existsSync(normalize(join(ROOT, dirname(file), target)))) broken.push(`${file} -> ${target}`);
      }
    }
    expect(broken).toEqual([]);
  });

  it('should point at real source files when a doc names a src path', () => {
    const missing: string[] = [];
    for (const file of docFiles) {
      if (file.startsWith('docs/decisions/') || file.startsWith('docs/experiments/')) continue;
      const text = withoutFences(readFileSync(join(ROOT, file), 'utf8'));
      for (const match of text.matchAll(/`(src\/[A-Za-z0-9_./-]+\.ts)`/g)) {
        const target = match[1] ?? '';
        if (!existsSync(join(ROOT, target))) missing.push(`${file} -> ${target}`);
      }
    }
    expect(missing).toEqual([]);
  });

  it('should explain every database table in the glossary when a store creates one', () => {
    const glossary = readFileSync(join(ROOT, 'docs/glossary.md'), 'utf8');
    const unexplained: string[] = [];
    for (const file of sourceFiles) {
      const text = readFileSync(join(ROOT, file), 'utf8');
      for (const match of text.matchAll(/CREATE (?:VIRTUAL )?TABLE IF NOT EXISTS (\w+)/g)) {
        const table = match[1] ?? '';
        if (!glossary.includes(`\`${table}\``)) unexplained.push(`${file}: ${table}`);
      }
    }
    expect(unexplained).toEqual([]);
  });

  it('should explain every PRAGMA setting in the glossary when a store sets one', () => {
    const glossary = readFileSync(join(ROOT, 'docs/glossary.md'), 'utf8');
    const unexplained: string[] = [];
    for (const file of sourceFiles) {
      const text = readFileSync(join(ROOT, file), 'utf8');
      for (const match of text.matchAll(/\.pragma\(\s*[`'](\w+)/g)) {
        const setting = match[1] ?? '';
        if (!glossary.includes(setting)) unexplained.push(`${file}: ${setting}`);
      }
    }
    expect(unexplained).toEqual([]);
  });
});

describe('architecture and decision pages', () => {
  it('should give every decision record a known status when the records are read', () => {
    const odd: string[] = [];
    for (const file of walk('docs/decisions', (name) => /\/\d{4}-.*\.md$/.test(name) && !name.includes('0000-template'))) {
      const status = /^- \*\*Status:\*\* (.+)$/m.exec(readFileSync(join(ROOT, file), 'utf8'))?.[1] ?? 'missing';
      if (!/^(accepted|proposed|superseded by \d{4})$/.test(status)) odd.push(`${file}: ${status}`);
    }
    expect(odd).toEqual([]);
  });

  it('should not call a built workflow "planned" when an architecture page is read', () => {
    const stale: string[] = [];
    for (const file of walk('docs/architecture', (name) => name.endsWith('.md'))) {
      if (/^Implementation status: planned\b/m.test(readFileSync(join(ROOT, file), 'utf8'))) stale.push(file);
    }
    expect(stale).toEqual([]);
  });
});

describe('faq page', () => {
  const faq = readFileSync(join(ROOT, 'docs/faq.md'), 'utf8');
  const envSource = readFileSync(join(ROOT, 'src/config/env.ts'), 'utf8');
  const scripts = (JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { scripts: Record<string, string> }).scripts;

  it('should only name settings that exist when the faq cites an UPPER_CASE setting', () => {
    const settings = [...new Set([...faq.matchAll(/`([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)(?:=[^`]*)?`/g)].map((match) => match[1] ?? ''))];
    const unknown = settings.filter((name) => !envSource.includes(name));
    expect(unknown).toEqual([]);
  });

  it('should only name npm scripts that exist when the faq shows an npm run command', () => {
    const named = [...faq.matchAll(/npm run ([\w:-]+)/g)].map((match) => match[1] ?? '');
    const missing = named.filter((name) => scripts[name] === undefined);
    expect(missing).toEqual([]);
  });
});
