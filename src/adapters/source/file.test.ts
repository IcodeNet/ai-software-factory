import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeMockLogger } from '../../logging/__mocks__/makeMockLogger.mock';
import { SourceAuthError } from '../../ports/source';
import { createFileSource } from './file';
import { MOCK_NOW } from './__mocks__/makeMockInboundRequest.mock';

const WINDOW = { project: 'shop', from: '2000-01-01T00:00:00.000Z', to: '2100-01-01T00:00:00.000Z' };
const EVENT = { version: 1, id: 'drop-1', kind: 'signal', title: 'Customer says the lamp page is blank' };

let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'file-source-'));
  fs.mkdirSync(path.join(root, 'shop'));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function source() {
  return createFileSource({ dir: root, projects: ['shop'], logger: makeMockLogger(), now: () => MOCK_NOW });
}

describe('file source', () => {
  it('should read a dropped file and move it to processed when the file is valid', async () => {
    fs.writeFileSync(path.join(root, 'shop', 'a.json'), JSON.stringify(EVENT));

    const events = await source().collect?.(WINDOW);

    expect(events?.map((event) => event.id)).toEqual(['file:drop-1']);
    expect(fs.readdirSync(path.join(root, 'shop', 'processed'))).toEqual(['a.json']);
  });

  it('should move a bad file to rejected with a reason when the file is not valid JSON', async () => {
    fs.writeFileSync(path.join(root, 'shop', 'b.json'), '{not json');

    const events = await source().collect?.(WINDOW);

    expect(events).toEqual([]);
    expect(fs.readFileSync(path.join(root, 'shop', 'rejected', 'b.json.reason.txt'), 'utf8')).toBe('file is not valid JSON\n');
  });

  it('should refuse a project when it is not on the allow-list', async () => {
    await expect(source().collect?.({ ...WINDOW, project: '../etc' })).rejects.toBeInstanceOf(SourceAuthError);
  });

  it('should refuse webhooks when the source is pull only', async () => {
    await expect(source().handleWebhook({ headers: {}, rawBody: Buffer.from('{}'), path: '/' })).rejects.toBeInstanceOf(SourceAuthError);
  });

  it('should skip a symbolic link when one sits in the drop folder', async () => {
    fs.writeFileSync(path.join(root, 'outside.json'), JSON.stringify(EVENT));
    fs.symlinkSync(path.join(root, 'outside.json'), path.join(root, 'shop', 'link.json'));

    const events = await source().collect?.(WINDOW);

    expect(events).toEqual([]);
  });
});
