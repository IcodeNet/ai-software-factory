import { describe, expect, it } from 'vitest';
import { StdoutTicketAdapter } from './stdout';
import { makeMockTicketDraft } from './__mocks__/makeMockTicketDraft.mock';

describe('StdoutTicketAdapter', () => {
  it('should print one JSON line when a ticket is created', async () => {
    const lines: string[] = [];
    const adapter = new StdoutTicketAdapter({ write: (line: string) => lines.push(line) });

    await adapter.create(makeMockTicketDraft());

    expect(lines).toEqual([`${JSON.stringify({ op: 'ticket.create', ref: 'STDOUT-1', draft: makeMockTicketDraft() })}\n`]);
  });
});
