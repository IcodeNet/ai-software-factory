import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileNotifyAdapter } from './file';
import { makeMockNotification } from './__mocks__/makeMockNotification.mock';

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'file-notify-'));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('FileNotifyAdapter', () => {
  it('should write one markdown file under the channel folder when a notice is sent', async () => {
    const adapter = new FileNotifyAdapter({ dir, now: () => new Date('2026-10-22T09:00:00.000Z'), newId: () => 'abc' });

    const result = await adapter.send(makeMockNotification());

    expect(result).toEqual({ provider: 'file', delivered: true, messageId: '2026-10-22T09-00-00-000Z-abc' });
    expect(fs.readdirSync(path.join(dir, 'team-shop'))).toEqual(['2026-10-22T09-00-00-000Z-abc.md']);
  });

  it('should not deliver when the channel name could escape the folder', async () => {
    const adapter = new FileNotifyAdapter({ dir });

    expect(await adapter.send({ ...makeMockNotification(), channel: '../outside' })).toEqual({ provider: 'file', delivered: false });
  });
});
