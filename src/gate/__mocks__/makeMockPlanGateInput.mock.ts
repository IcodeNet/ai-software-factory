import type { OpenGateInput } from '../types';
import { makeMockGateInput } from './makeMockGateInput.mock';

export interface MockPlan {
  steps: { summary: string; files: string[] }[];
  risks: string[];
}

/** A ticket-to-pr `work-plan` gate holding one valid plan, as the plan stage opens it. */
export function makeMockPlanGateInput(): OpenGateInput<MockPlan> {
  return {
    ...makeMockGateInput(),
    id: 'ticket-to-pr:PROJ-1:abcd1234',
    workflowId: 'ticket-to-pr',
    stepId: 'plan',
    correlationId: 'PROJ-1',
    items: [{ id: 'plan', type: 'work-plan', payload: { steps: [{ summary: 'Add greet()', files: ['src/greet.ts'] }], risks: [] }, hash: '', origin: 'workflow' }],
  };
}
