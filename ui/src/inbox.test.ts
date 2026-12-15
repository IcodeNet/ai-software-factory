import { describe, expect, it } from 'vitest';
import { actionText, inboxFromResponse } from './inbox';

const GATE = { kind: 'gate', ticket: 'DEF-1', title: 'Defect fix waits for a decision: Login page times out', asks: 'Approve or reject the proposed fix.', since: '2026-12-01T08:00:00.000Z', actions: [{ label: 'Approve all and confirm', method: 'POST', route: '/gates/g1/approve', token: 'GATE_APPROVE_TOKEN' }] };

describe('inboxFromResponse', () => {
  it('should keep a well-formed item and its notes', () => {
    expect(inboxFromResponse({ items: [GATE], notes: ['The job ledger is off.'] })).toEqual({ items: [GATE], notes: ['The job ledger is off.'] });
  });

  it('should drop an item of an unknown kind', () => {
    expect(inboxFromResponse({ items: [{ ...GATE, kind: 'other' }] }).items).toEqual([]);
  });

  it('should give an empty list when the body is not an object', () => {
    expect(inboxFromResponse('nope')).toEqual({ items: [], notes: [] });
  });
});

describe('actionText', () => {
  it('should name the method, route and token for a gateway route', () => {
    expect(actionText({ label: 'Approve', method: 'POST', route: '/gates/g1/approve', token: 'GATE_APPROVE_TOKEN' })).toBe('POST /gates/g1/approve (needs GATE_APPROVE_TOKEN)');
  });

  it('should show a command as it is', () => {
    expect(actionText({ label: 'Carry on', command: 'npm run factory -- resume --ticket <ticket file> --from quarantine/acme-7' })).toBe('npm run factory -- resume --ticket <ticket file> --from quarantine/acme-7');
  });
});
