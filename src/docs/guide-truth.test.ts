import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { listSettings } from '../cli/settings';

const GUIDE = join(process.cwd(), 'docs', 'guide');
const SECTIONS = ['## What it is for', '## How to turn it on', '## What happens, step by step', '## Where you see the result', '## How to turn it off'];

const pages = readdirSync(GUIDE)
  .filter((name) => name.endsWith('.md') && !name.startsWith('_') && name !== 'README.md')
  .map((name) => ({ name, text: readFileSync(join(GUIDE, name), 'utf8') }));

/** Names written in backticks that look like settings: capitals, digits and underscores, with at least one underscore. */
function settingNames(text: string): string[] {
  return [...new Set([...text.matchAll(/`([A-Z][A-Z0-9]*_[A-Z0-9_]+)(?:=[^`]*)?`/g)].map((match) => match[1] ?? ''))];
}

/** Names the guide may mention that are not factory settings: env vars of the shell or of other tools. */
const NOT_SETTINGS = new Set(['FACTORY_ENV_FILE', 'NODE_OPTIONS', 'UI_CHECK_SHOTS']);

describe('plain guide pages', () => {
  it('should have guide pages when the docs are read', () => {
    expect(pages.length).toBeGreaterThan(0);
  });

  it.each(pages.map((page) => [page.name, page.text]))('should keep the five plain sections in order in %s', (_name, text) => {
    const positions = SECTIONS.map((heading) => text.indexOf(heading));

    expect(positions.every((position, index) => position >= 0 && (index === 0 || position > (positions[index - 1] ?? 0)))).toBe(true);
  });

  it.each(pages.map((page) => [page.name, page.text]))('should name only real settings in %s', (_name, text) => {
    const known = new Set(listSettings().map((setting) => setting.name));

    expect(settingNames(text).filter((name) => !known.has(name) && !NOT_SETTINGS.has(name))).toEqual([]);
  });

  it('should list every guide page in the guide index', () => {
    const index = readFileSync(join(GUIDE, 'README.md'), 'utf8');

    expect(pages.filter((page) => !index.includes(`(${page.name})`)).map((page) => page.name)).toEqual([]);
  });
});
