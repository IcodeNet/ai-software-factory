import { describe, expect, it } from 'vitest';
import { makeMockWorkItem } from '../ports/__mocks__/makeMockWorkItem.mock';
import { makeMockDefectTemplate, makeMockTicketTemplate } from './__mocks__/makeMockTicketTemplate.mock';
import { validate } from './validate';

const CHECKLIST_BODY = 'Add a greet helper.\n\nComponent: src/greet\n\n## Acceptance criteria\n- greet("Ada") returns "Hello, Ada"\n- the unit test passes\n';

describe('validate', () => {
  it('should return every field when the ticket matches the template', () => {
    const item = makeMockWorkItem({ title: 'Add greet helper', description: CHECKLIST_BODY, acceptanceCriteria: '' });

    expect(validate(item, makeMockTicketTemplate())).toEqual({
      ok: true,
      fields: { summary: 'Add greet helper', component: 'src/greet', acceptanceCriteria: '- greet("Ada") returns "Hello, Ada"\n- the unit test passes' },
    });
  });

  it('should prefer the tracker criteria field when it is filled in', () => {
    const item = makeMockWorkItem({ title: 'Add greet helper', description: 'No sections here.', acceptanceCriteria: '- login works' });

    expect(validate(item, makeMockTicketTemplate())).toEqual({ ok: true, fields: { summary: 'Add greet helper', component: 'unassigned', acceptanceCriteria: '- login works' } });
  });

  it('should report acceptance criteria as missing when neither the field nor the marker is present', () => {
    const item = makeMockWorkItem({ title: 'Add greet helper', description: 'Just do it.', acceptanceCriteria: '' });

    expect(validate(item, makeMockTicketTemplate())).toEqual({ ok: false, missing: ['acceptanceCriteria'], unclear: [] });
  });

  it('should report acceptance criteria as unclear when the section is not a checklist', () => {
    const item = makeMockWorkItem({ title: 'Add greet helper', description: 'Acceptance criteria:\nit should work nicely', acceptanceCriteria: '' });

    expect(validate(item, makeMockTicketTemplate())).toEqual({ ok: false, missing: [], unclear: ['acceptanceCriteria'] });
  });

  it('should report a field as unclear when its value is a placeholder', () => {
    const item = makeMockWorkItem({ title: 'TBD', description: CHECKLIST_BODY, acceptanceCriteria: '' });

    expect(validate(item, makeMockTicketTemplate())).toEqual({ ok: false, missing: [], unclear: ['summary'] });
  });

  it('should report a field as unclear when it is shorter than the minimum length', () => {
    const item = makeMockWorkItem({ title: 'Fix', description: CHECKLIST_BODY, acceptanceCriteria: '' });

    expect(validate(item, makeMockTicketTemplate())).toEqual({ ok: false, missing: [], unclear: ['summary'] });
  });

  it('should not fall back to the default when an optional field is present but a placeholder', () => {
    const item = makeMockWorkItem({ title: 'Add greet helper', description: `${CHECKLIST_BODY}\nComponent: ???`, acceptanceCriteria: '' });

    expect(validate(item, makeMockTicketTemplate())).toEqual({ ok: false, missing: [], unclear: ['component'] });
  });

  it('should report a field as unclear when its marker appears twice', () => {
    const item = makeMockWorkItem({ title: 'Add greet helper', description: `Component: api\n${CHECKLIST_BODY}`, acceptanceCriteria: '' });

    expect(validate(item, makeMockTicketTemplate())).toEqual({ ok: false, missing: [], unclear: ['component'] });
  });

  it('should report every missing field when a defect has none of its sections', () => {
    const item = makeMockWorkItem({ title: 'Checkout button does nothing', description: 'It is broken.', acceptanceCriteria: '' });

    expect(validate(item, makeMockDefectTemplate())).toEqual({ ok: false, missing: ['stepsToReproduce', 'severity'], unclear: [] });
  });

  it('should report a value outside the allow-list as unclear rather than guess the nearest one', () => {
    const body = 'Steps to reproduce:\n1. open the basket\n2. press pay\n\nSeverity: urgent-ish';
    const item = makeMockWorkItem({ title: 'Checkout button does nothing', description: body, acceptanceCriteria: '' });

    expect(validate(item, makeMockDefectTemplate())).toEqual({ ok: false, missing: [], unclear: ['severity'] });
  });

  it('should return the allow-listed spelling when the value differs only in case', () => {
    const body = 'Steps to reproduce:\n1. open the basket\n2. press pay\n\nSeverity: HIGH';
    const item = makeMockWorkItem({ title: 'Checkout button does nothing', description: body, acceptanceCriteria: '' });

    expect(validate(item, makeMockDefectTemplate())).toEqual({ ok: true, fields: { summary: 'Checkout button does nothing', stepsToReproduce: '1. open the basket\n2. press pay', severity: 'high' } });
  });

  it('should read the neutral fields when the input is a work event', () => {
    const event = {
      id: 'evt-1',
      kind: 'signal' as const,
      source: 'generic-json',
      receivedAt: '2026-10-22T09:00:00.000Z',
      title: 'Vendor contract renewal slipped',
      body: 'What was seen: the renewal date moved twice\nOrigin: weekly planning',
      severity: 'medium' as const,
      links: [],
      fingerprint: 'fp-1',
      correlationId: 'corr-1',
      hops: 0,
      revision: 0,
      raw: { secret: 'never read' },
    };
    const template = makeMockTicketTemplate({
      kind: 'signal',
      acceptanceCriteria: undefined,
      fields: [
        { name: 'observed', required: true, marker: 'What was seen' },
        { name: 'origin', required: true, marker: 'Origin' },
        { name: 'severity', required: false, from: 'severity', default: 'low' },
      ],
    });

    expect(validate(event, template)).toEqual({ ok: true, fields: { observed: 'the renewal date moved twice', origin: 'weekly planning', severity: 'medium' } });
  });

  it('should accept given-when-then criteria when every scenario has all three parts', () => {
    const template = makeMockTicketTemplate({ acceptanceCriteria: { required: true, marker: 'Acceptance criteria', format: 'given-when-then', minItems: 1 } });
    const item = makeMockWorkItem({ title: 'Add greet helper', description: 'Acceptance criteria\nGiven a name\nWhen greet is called\nThen it returns a greeting', acceptanceCriteria: '' });

    expect(validate(item, template)).toMatchObject({ ok: true, fields: { acceptanceCriteria: 'Given a name\nWhen greet is called\nThen it returns a greeting' } });
  });

  it('should report given-when-then criteria as unclear when Then is absent', () => {
    const template = makeMockTicketTemplate({ acceptanceCriteria: { required: true, marker: 'Acceptance criteria', format: 'given-when-then', minItems: 1 } });
    const item = makeMockWorkItem({ title: 'Add greet helper', description: 'Acceptance criteria\nGiven a name\nWhen greet is called', acceptanceCriteria: '' });

    expect(validate(item, template)).toEqual({ ok: false, missing: [], unclear: ['acceptanceCriteria'] });
  });
});
