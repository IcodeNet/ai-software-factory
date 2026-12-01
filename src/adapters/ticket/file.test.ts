import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TicketUnavailableError } from '../../ports/ticket';
import { FileTicketAdapter } from './file';
import { makeMockTicketDraft } from './__mocks__/makeMockTicketDraft.mock';

const NOW = new Date('2026-10-22T09:00:00.000Z');
let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'file-ticket-'));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('FileTicketAdapter', () => {
  it('should write a JSON and a markdown file when a ticket is created', async () => {
    const adapter = new FileTicketAdapter({ dir, now: () => NOW });

    const ref = await adapter.create(makeMockTicketDraft());

    expect(ref.ref).toBe('TKT-0001');
    expect(fs.readdirSync(dir).sort()).toEqual(['TKT-0001.json', 'TKT-0001.md']);
  });

  it('should number tickets in order when several are created', async () => {
    const adapter = new FileTicketAdapter({ dir, now: () => NOW });

    await adapter.create(makeMockTicketDraft());
    const second = await adapter.create(makeMockTicketDraft());

    expect(second.ref).toBe('TKT-0002');
  });

  it('should write nothing when the call is a dry run', async () => {
    const adapter = new FileTicketAdapter({ dir, now: () => NOW });

    const draft = await adapter.create(makeMockTicketDraft(), { dryRun: true });

    expect(draft.mode).toBe('dry-run');
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('should redact a token in the body when it writes the file', async () => {
    const adapter = new FileTicketAdapter({ dir, now: () => NOW });

    await adapter.create(makeMockTicketDraft({ body: 'use token=abc123secretvalue to log in' }));

    expect(fs.readFileSync(path.join(dir, 'TKT-0001.md'), 'utf8')).not.toContain('abc123secretvalue');
  });

  it('should record the new state and a comment when the ticket moves on', async () => {
    const adapter = new FileTicketAdapter({ dir, now: () => NOW });
    const { ref } = await adapter.create(makeMockTicketDraft());

    await adapter.comment(ref, 'Fixed in the sample branch');
    await adapter.transition(ref, 'done');

    expect(JSON.parse(fs.readFileSync(path.join(dir, 'TKT-0001.json'), 'utf8'))).toMatchObject({ state: 'done', comments: [{ commentId: 'TKT-0001-c1', body: 'Fixed in the sample branch' }] });
  });

  it('should throw TicketUnavailableError when the ref could name a path outside the folder', async () => {
    const adapter = new FileTicketAdapter({ dir, now: () => NOW });

    await expect(adapter.comment('../TKT-0001', 'x')).rejects.toBeInstanceOf(TicketUnavailableError);
  });
});
