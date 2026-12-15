import type { Gate } from '../../ports/gate';
import { GATE_APPROVER_ROLE } from '../../gate/types';

/** An open defect-fix gate for DEF-1, opened at 08:00 with one proposal; override the fields under test. */
export function makeMockPendingGate(overrides: Partial<Gate> = {}): Gate {
  return {
    id: 'defect-responder:DEF-1:abcd1234',
    workflowId: 'defect-responder',
    stepId: 'gate',
    correlationId: 'DEF-1',
    state: 'open',
    policy: { requiredApproverRole: GATE_APPROVER_ROLE, expiresAfterHours: 72, requireSecondPerson: false },
    items: [{ id: 'proposal', type: 'fix-proposal', payload: { title: 'Fix cache key' }, hash: 'h1', origin: 'workflow' }],
    openedAt: '2026-12-01T08:00:00.000Z',
    expiresAt: '2026-12-04T08:00:00.000Z',
    ...overrides,
  };
}
