import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { listPrTemplates, loadPrTemplate, PrTemplateLoadError } from './loader';

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-templates-'));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('listPrTemplates', () => {
  it('should return no names when the directory does not exist', () => {
    expect(listPrTemplates(path.join(dir, 'missing'))).toEqual([]);
  });

  it('should return no names when the directory is empty', () => {
    expect(listPrTemplates(dir)).toEqual([]);
  });

  it('should list each .md file by name, sorted, excluding readme.md', () => {
    fs.writeFileSync(path.join(dir, 'compliance.md'), 'x');
    fs.writeFileSync(path.join(dir, 'standard.md'), 'x');
    fs.writeFileSync(path.join(dir, 'README.md'), 'x');
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'x');

    expect(listPrTemplates(dir)).toEqual(['compliance', 'standard']);
  });
});

describe('loadPrTemplate', () => {
  it('should read the named file as the template body', () => {
    fs.writeFileSync(path.join(dir, 'compliance.md'), 'Ticket: {{ticketId}}');

    expect(loadPrTemplate(dir, 'compliance')).toEqual({ name: 'compliance', body: 'Ticket: {{ticketId}}' });
  });

  it('should throw when the named file does not exist', () => {
    expect(() => loadPrTemplate(dir, 'missing')).toThrow(PrTemplateLoadError);
  });

  it('should throw when the file is over the size limit', () => {
    fs.writeFileSync(path.join(dir, 'big.md'), 'x'.repeat(17 * 1024));

    expect(() => loadPrTemplate(dir, 'big')).toThrow(/limit/);
  });
});
