import type { TicketTemplate } from '../../ports/ticket-template';

/** A ticket template with one required title field, one marked field with a default, and checklist criteria. */
export function makeMockTicketTemplate(overrides: Partial<TicketTemplate> = {}): TicketTemplate {
  return {
    kind: 'ticket',
    version: 1,
    workItemTypes: ['Story'],
    fields: [
      { name: 'summary', required: true, from: 'title', minLength: 8 },
      { name: 'component', required: false, marker: 'Component', default: 'unassigned' },
    ],
    acceptanceCriteria: { required: true, marker: 'Acceptance criteria', format: 'checklist', minItems: 1 },
    ...overrides,
  };
}

/** A defect template keyed to the tracker type `Bug`, with an allow-listed severity. */
export function makeMockDefectTemplate(overrides: Partial<TicketTemplate> = {}): TicketTemplate {
  return {
    kind: 'defect',
    version: 1,
    workItemTypes: ['Bug'],
    fields: [
      { name: 'summary', required: true, from: 'title', minLength: 8 },
      { name: 'stepsToReproduce', required: true, marker: 'Steps to reproduce' },
      { name: 'severity', required: true, marker: 'Severity', allowed: ['low', 'medium', 'high', 'critical'] },
    ],
    ...overrides,
  };
}
