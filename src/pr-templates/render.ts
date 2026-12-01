import type { PrTemplate } from './loader';

export interface PrTemplateFields {
  ticketId: string;
  title: string;
  attempts: number;
  healed: boolean;
  reviewProvider: string;
  reviewFeedback: string;
  reviewNote: string;
  riskNote: string;
  hookNotes: string;
  blindTestNote: string;
}

const TOKENS: Record<keyof PrTemplateFields, string> = {
  ticketId: '{{ticketId}}',
  title: '{{title}}',
  attempts: '{{attempts}}',
  healed: '{{healed}}',
  reviewProvider: '{{reviewProvider}}',
  reviewFeedback: '{{reviewFeedback}}',
  reviewNote: '{{reviewNote}}',
  riskNote: '{{riskNote}}',
  hookNotes: '{{hookNotes}}',
  blindTestNote: '{{blindTestNote}}',
};

/** Every `{{token}}` the template does not use is simply left unfilled text elsewhere, never an error: a company template may use only some of the fields. */
export function renderPrTemplate(template: PrTemplate, fields: PrTemplateFields): string {
  let body = template.body;
  for (const key of Object.keys(TOKENS) as Array<keyof PrTemplateFields>) {
    body = body.split(TOKENS[key]).join(String(fields[key]));
  }
  return body;
}
