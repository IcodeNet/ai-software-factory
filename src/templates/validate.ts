import type { WorkItem } from '../ports/work-item';
import type { TemplateField, TemplateSubject, TemplateValidation, TicketTemplate } from '../ports/ticket-template';
import type { WorkEvent } from '../ports/work-event';
import { countCriteria, extractSection, isPlaceholder } from './sections';

export const ACCEPTANCE_CRITERIA_FIELD = 'acceptanceCriteria';

type Lookup = { state: 'absent' } | { state: 'unclear' } | { state: 'present'; value: string };

function isWorkItem(input: WorkEvent | WorkItem | TemplateSubject): input is WorkItem {
  return 'description' in input && 'id' in input;
}

function isWorkEvent(input: WorkEvent | WorkItem | TemplateSubject): input is WorkEvent {
  return 'kind' in input && 'fingerprint' in input;
}

/** The raw payload of a WorkEvent is never read; only the neutral fields are. */
export function toSubject(input: WorkEvent | WorkItem | TemplateSubject, workItemType?: string): TemplateSubject {
  if (isWorkItem(input)) return { title: input.title, body: input.description, acceptanceCriteria: input.acceptanceCriteria, workItemType };
  if (isWorkEvent(input)) return { title: input.title, body: input.body, severity: input.severity, service: input.service, environment: input.environment, workItemType };
  return workItemType === undefined ? input : { ...input, workItemType };
}

function allMarkers(template: TicketTemplate): string[] {
  const fieldMarkers = template.fields.flatMap((field) => (field.marker === undefined ? [] : [field.marker]));
  return template.acceptanceCriteria ? [...fieldMarkers, template.acceptanceCriteria.marker] : fieldMarkers;
}

function lookupText(text: string | undefined): Lookup {
  const trimmed = text?.trim() ?? '';
  if (trimmed.length === 0) return { state: 'absent' };
  return isPlaceholder(trimmed) ? { state: 'unclear' } : { state: 'present', value: trimmed };
}

function lookupSection(body: string, marker: string, markers: readonly string[]): Lookup {
  const section = extractSection(body, marker, markers);
  if (section.found === 'none') return { state: 'absent' };
  if (section.found === 'many') return { state: 'unclear' };
  return lookupText(section.text);
}

function lookupField(subject: TemplateSubject, field: TemplateField, markers: readonly string[]): Lookup {
  if (field.from !== undefined) return lookupText(subject[field.from]);
  return lookupSection(subject.body, field.marker ?? '', markers);
}

/** An allow-listed value is returned in the template's own spelling; anything else is unclear. */
function checkValue(field: TemplateField, value: string): Lookup {
  if (field.minLength !== undefined && value.length < field.minLength) return { state: 'unclear' };
  if (field.allowed === undefined) return { state: 'present', value };
  const match = field.allowed.find((allowed) => allowed.toLowerCase() === value.toLowerCase());
  return match === undefined ? { state: 'unclear' } : { state: 'present', value: match };
}

/**
 * Checks a ticket or work event against one template. Nothing is inferred: a value is taken only from its
 * declared property or marked section. A default fills an absent field only; a present but unclear value
 * is reported as unclear, even for optional fields, so a typo never passes as a default.
 */
export function validate(input: WorkEvent | WorkItem | TemplateSubject, template: TicketTemplate, workItemType?: string): TemplateValidation {
  const subject = toSubject(input, workItemType);
  const markers = allMarkers(template);
  const fields: Record<string, string> = {};
  const missing: string[] = [];
  const unclear: string[] = [];

  for (const field of template.fields) {
    const found = lookupField(subject, field, markers);
    const checked = found.state === 'present' ? checkValue(field, found.value) : found;
    if (checked.state === 'present') fields[field.name] = checked.value;
    else if (checked.state === 'unclear') unclear.push(field.name);
    else if (field.default !== undefined) fields[field.name] = field.default;
    else if (field.required) missing.push(field.name);
  }

  const criteria = template.acceptanceCriteria;
  if (criteria) {
    const direct = lookupText(subject.acceptanceCriteria);
    const found = direct.state === 'absent' ? lookupSection(subject.body, criteria.marker, markers) : direct;
    if (found.state === 'present' && countCriteria(found.value, criteria.format) >= criteria.minItems) fields[ACCEPTANCE_CRITERIA_FIELD] = found.value;
    else if (found.state !== 'absent') unclear.push(ACCEPTANCE_CRITERIA_FIELD);
    else if (criteria.required) missing.push(ACCEPTANCE_CRITERIA_FIELD);
  }

  return missing.length === 0 && unclear.length === 0 ? { ok: true, fields } : { ok: false, missing, unclear };
}
