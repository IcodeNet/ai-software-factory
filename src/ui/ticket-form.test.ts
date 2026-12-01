import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { buildTicket } from './ticket-form';

const FIXED_ID = () => 'abc12345';

describe('buildTicket', () => {
  it('should build the neutral JSON the gateway reads, with a ui- id', () => {
    const built = buildTicket({ title: ' Fix the typo ', body: 'in the README', kind: 'ticket' }, FIXED_ID);

    expect(built.ok && JSON.parse(built.raw)).toEqual({ version: 1, id: 'ui-abc12345', kind: 'ticket', title: 'Fix the typo', body: 'in the README' });
  });

  it('should sign the exact bytes with HMAC-SHA256, matching openssl', () => {
    const built = buildTicket({ title: 'T', body: '', kind: 'defect' }, FIXED_ID);
    const expected = execFileSync('openssl', ['dgst', '-sha256', '-hmac', 'a-test-secret', '-hex'], { input: built.ok ? built.raw : '' }).toString().replace(/^.* /, '').trim();

    expect(built.ok && built.signatureFor('a-test-secret')).toBe(`sha256=${expected}`);
  });

  it('should give a different id each time by default so a retry is a new ticket', () => {
    const first = buildTicket({ title: 'T', body: '', kind: 'ticket' });
    const second = buildTicket({ title: 'T', body: '', kind: 'ticket' });

    expect([first.ok && first.id, first.ok && first.id === (second.ok && second.id)]).toEqual([expect.stringMatching(/^ui-[0-9a-f]{8}$/), false]);
  });

  it.each([
    [{ title: '', body: '', kind: 'ticket' }, 'the ticket needs a title'],
    [{ title: '   ', body: '', kind: 'ticket' }, 'the ticket needs a title'],
    [{ title: 5, body: '', kind: 'ticket' }, 'the ticket needs a title'],
    [{ title: 'x'.repeat(1001), body: '', kind: 'ticket' }, 'the title is longer than 1000 characters'],
    [{ title: 'x', body: 'y'.repeat(100_001), kind: 'ticket' }, 'the description is longer than 100000 characters'],
    [{ title: 'x', body: '', kind: 'task' }, 'the kind must be one of: ticket, defect, alert, change, signal'],
    [{ title: 'x', body: '', kind: undefined }, 'the kind must be one of: ticket, defect, alert, change, signal'],
  ])('should refuse %j with a plain reason', (input, error) => {
    expect(buildTicket(input)).toEqual({ ok: false, error });
  });

  it('should keep quotes, newlines and unicode in the body intact', () => {
    const built = buildTicket({ title: 'T', body: 'line one\n"quoted" é 日本', kind: 'ticket' }, FIXED_ID);

    expect(built.ok && JSON.parse(built.raw).body).toBe('line one\n"quoted" é 日本');
  });
});
