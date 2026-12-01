import { describe, expect, it } from 'vitest';
import { renderPrTemplate } from './render';

const FIELDS = { ticketId: 'PROJ-1', title: 'Add a thing', attempts: 2, healed: true, reviewProvider: 'decision-score', reviewFeedback: 'looks good', reviewNote: '', riskNote: '', hookNotes: '', blindTestNote: '' };

describe('renderPrTemplate', () => {
  it('should fill every token the template uses', () => {
    const body = renderPrTemplate({ name: 'compliance', body: '# {{title}} ({{ticketId}})\nAttempts: {{attempts}}' }, FIELDS);

    expect(body).toBe('# Add a thing (PROJ-1)\nAttempts: 2');
  });

  it('should leave the rest of the text untouched when a template uses only some tokens', () => {
    const body = renderPrTemplate({ name: 'minimal', body: 'Ticket {{ticketId}} done.' }, FIELDS);

    expect(body).toBe('Ticket PROJ-1 done.');
  });

  it('should render a boolean field as the word true or false', () => {
    const body = renderPrTemplate({ name: 't', body: 'Healed: {{healed}}' }, FIELDS);

    expect(body).toBe('Healed: true');
  });
});
