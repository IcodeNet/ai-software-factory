import type { Approver } from '../../ports/gate';
import { GATE_APPROVER_ROLE, type OpenGateInput } from '../types';

export interface MockProposal {
  title: string;
  confidence: number;
}

/** A one-item gate with a one-day expiry that any gate approver may confirm. */
export function makeMockGateInput(overrides: Partial<OpenGateInput<MockProposal>> = {}): OpenGateInput<MockProposal> {
  return {
    id: 'defect-responder:DEF-1:abcd1234',
    workflowId: 'defect-responder',
    stepId: 'gate',
    correlationId: 'DEF-1',
    policy: { requiredApproverRole: GATE_APPROVER_ROLE, expiresAfterHours: 24, requireSecondPerson: false },
    items: [{ id: 'proposal', type: 'fix-proposal', payload: { title: 'Fix cache key', confidence: 0.9 }, hash: '', origin: 'workflow' }],
    ...overrides,
  };
}

export function makeMockApprover(overrides: Partial<Approver> = {}): Approver {
  return { id: 'river.lead', displayName: 'River Lead', roles: [GATE_APPROVER_ROLE], ...overrides };
}
