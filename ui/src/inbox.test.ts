import { describe, expect, it } from 'vitest';
import { inboxFromResponse, routeText, tokenText } from './inbox';

const GATE = { id: 'g1', kind: 'gate', ticket: 'DEF-1', title: 'Defect fix waits for a decision: Login page times out', asks: 'Approve or reject the proposed fix.', since: '2026-12-01T08:00:00.000Z', gateId: 'g1', actions: [{ label: 'Approve all and confirm', method: 'POST', route: '/gates/g1/approve', token: 'GATE_APPROVE_TOKEN' }] };

describe('inboxFromResponse', () => {
  it('should keep a well-formed item and its notes', () => {
    expect(inboxFromResponse({ items: [GATE], notes: ['The job ledger is off.'] })).toEqual({ items: [GATE], notes: ['The job ledger is off.'] });
  });

  it('should keep the branches of a held run', () => {
    expect(inboxFromResponse({ items: [{ ...GATE, kind: 'quarantined', branches: ['quarantine/a', 7] }] }).items[0]?.branches).toEqual(['quarantine/a']);
  });

  it('should drop an item of an unknown kind', () => {
    expect(inboxFromResponse({ items: [{ ...GATE, kind: 'other' }] }).items).toEqual([]);
  });

  it('should give an empty list when the body is not an object', () => {
    expect(inboxFromResponse('nope')).toEqual({ items: [], notes: [] });
  });
});

describe('routeText', () => {
  it('should name the method and route of a gateway call', () => {
    expect(routeText({ label: 'Approve', method: 'POST', route: '/gates/g1/approve' })).toBe('POST /gates/g1/approve');
  });

  it('should give nothing for a command', () => {
    expect(routeText({ label: 'Carry on', command: 'npm run factory -- resume' })).toBeUndefined();
  });
});

describe('tokenText', () => {
  it('should name the gate approval token by what it is for', () => {
    expect(tokenText('GATE_APPROVE_TOKEN')).toBe('needs the gate approval token (setting GATE_APPROVE_TOKEN)');
  });
});
