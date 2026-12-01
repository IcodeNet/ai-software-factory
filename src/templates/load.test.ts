import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeMockDefectTemplate, makeMockTicketTemplate } from './__mocks__/makeMockTicketTemplate.mock';
import { loadTemplates, parseTemplate, selectTemplate, TemplateLoadError } from './load';

const SHIPPED_DIR = path.resolve(__dirname, '../../templates');

describe('parseTemplate', () => {
  it('should reject a field when it sets both from and marker', () => {
    const text = JSON.stringify({ kind: 'ticket', version: 1, fields: [{ name: 'summary', required: true, from: 'title', marker: 'Summary' }] });

    expect(parseTemplate(text, 'ticket.json')).toEqual({ ok: false, issues: ['ticket.json: fields.0 set exactly one of from or marker'] });
  });

  it('should reject the file when it is not JSON', () => {
    expect(parseTemplate('kind: ticket', 'ticket.json')).toEqual({ ok: false, issues: ['ticket.json: is not valid JSON'] });
  });

  it('should reject the file when two fields share a name', () => {
    const field = { name: 'summary', required: true, from: 'title' };
    const text = JSON.stringify({ kind: 'ticket', version: 1, fields: [field, field] });

    expect(parseTemplate(text, 'ticket.json')).toEqual({ ok: false, issues: ['ticket.json: fields duplicate field name(s) summary'] });
  });
});

describe('loadTemplates', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'factory-templates-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('should load all three shipped example templates when pointed at the templates folder', () => {
    expect(Object.keys(loadTemplates(SHIPPED_DIR)).sort()).toEqual(['defect', 'signal', 'ticket']);
  });

  it('should fail the whole load when one file is invalid', () => {
    fs.writeFileSync(path.join(dir, 'ticket.json'), JSON.stringify(makeMockTicketTemplate()));
    fs.writeFileSync(path.join(dir, 'defect.json'), '{');

    expect(() => loadTemplates(dir)).toThrow(TemplateLoadError);
  });

  it('should fail when two files declare the same kind', () => {
    fs.writeFileSync(path.join(dir, 'a.json'), JSON.stringify(makeMockTicketTemplate()));
    fs.writeFileSync(path.join(dir, 'b.json'), JSON.stringify(makeMockTicketTemplate()));

    expect(() => loadTemplates(dir)).toThrow('b.json: a second template for kind ticket');
  });

  it('should fail when the folder holds no templates', () => {
    expect(() => loadTemplates(dir)).toThrow('holds no .json template files');
  });

  it('should skip a symlinked file when it points outside the folder', () => {
    const outside = path.join(dir, '..', `${path.basename(dir)}-outside.json`);
    fs.writeFileSync(outside, JSON.stringify(makeMockDefectTemplate()));
    fs.writeFileSync(path.join(dir, 'ticket.json'), JSON.stringify(makeMockTicketTemplate()));
    fs.symlinkSync(outside, path.join(dir, 'defect.json'));

    expect(Object.keys(loadTemplates(dir))).toEqual(['ticket']);
    fs.rmSync(outside);
  });
});

describe('selectTemplate', () => {
  const set = { ticket: makeMockTicketTemplate(), defect: makeMockDefectTemplate() };

  it('should pick the template that lists the tracker type when one does', () => {
    expect(selectTemplate(set, 'bug')?.kind).toBe('defect');
  });

  it('should fall back to the ticket template when no template lists the type', () => {
    expect(selectTemplate(set, 'Epic')?.kind).toBe('ticket');
  });

  it('should return undefined when there is no ticket template and the type is unknown', () => {
    expect(selectTemplate({ defect: makeMockDefectTemplate() }, undefined)).toBeUndefined();
  });
});
