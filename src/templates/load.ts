import fs from 'node:fs';
import path from 'node:path';
import { ticketTemplateSchema, type TicketTemplate, type TicketTemplateKind } from '../ports/ticket-template';

const MAX_TEMPLATE_BYTES = 64 * 1024;

export type TemplateSet = Partial<Record<TicketTemplateKind, TicketTemplate>>;

export class TemplateLoadError extends Error {
  constructor(readonly issues: string[]) {
    super(`Invalid ticket templates:\n${issues.map((issue) => `  - ${issue}`).join('\n')}`);
    this.name = 'TemplateLoadError';
  }
}

/** Parses one template file's text. Kept apart from the file system so tests and the doctor can call it directly. */
export function parseTemplate(text: string, label: string): { ok: true; template: TicketTemplate } | { ok: false; issues: string[] } {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { ok: false, issues: [`${label}: is not valid JSON`] };
  }
  const result = ticketTemplateSchema.safeParse(json);
  if (result.success) return { ok: true, template: result.data };
  return { ok: false, issues: result.error.issues.map((issue) => `${label}: ${issue.path.join('.') || '(root)'} ${issue.message}`) };
}

/**
 * Reads every top-level `*.json` regular file in the folder. Symlinks and sub-folders are skipped, so a template
 * folder cannot point the gateway at files elsewhere. Any bad file fails the whole load: half a template set
 * would let some tickets through unchecked.
 */
export function loadTemplates(dir: string): TemplateSet {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    throw new TemplateLoadError([`${dir}: folder cannot be read`]);
  }
  const issues: string[] = [];
  const set: TemplateSet = {};
  const files = entries.filter((entry) => entry.isFile() && entry.name.endsWith('.json')).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of files) {
    const filePath = path.join(dir, entry.name);
    if (fs.statSync(filePath).size > MAX_TEMPLATE_BYTES) {
      issues.push(`${entry.name}: larger than ${MAX_TEMPLATE_BYTES} bytes`);
      continue;
    }
    const parsed = parseTemplate(fs.readFileSync(filePath, 'utf8'), entry.name);
    if (!parsed.ok) {
      issues.push(...parsed.issues);
      continue;
    }
    if (set[parsed.template.kind]) issues.push(`${entry.name}: a second template for kind ${parsed.template.kind}`);
    else set[parsed.template.kind] = parsed.template;
  }
  if (files.length === 0) issues.push(`${dir}: holds no .json template files`);
  if (issues.length > 0) throw new TemplateLoadError(issues);
  return set;
}

/** A template that lists the tracker's type wins; otherwise the `ticket` template applies. Undefined means no check. */
export function selectTemplate(set: TemplateSet, workItemType: string | undefined): TicketTemplate | undefined {
  const wanted = workItemType?.trim().toLowerCase();
  const templates = Object.values(set).filter((template) => template !== undefined);
  const listed = wanted ? templates.find((template) => template.workItemTypes.some((type) => type.toLowerCase() === wanted)) : undefined;
  return listed ?? set.ticket;
}
