import { z } from 'zod';

/** Template kinds are the work-event kinds a person writes by hand; alerts and changes come from machines. */
export const TICKET_TEMPLATE_KINDS = ['ticket', 'defect', 'signal'] as const;

export type TicketTemplateKind = (typeof TICKET_TEMPLATE_KINDS)[number];

/** Properties a field may be read from directly, instead of from a marked section of the body. */
export const TEMPLATE_PROPERTIES = ['title', 'body', 'acceptanceCriteria', 'severity', 'service', 'environment', 'workItemType'] as const;

export type TemplateProperty = (typeof TEMPLATE_PROPERTIES)[number];

export const ACCEPTANCE_CRITERIA_FORMATS = ['checklist', 'given-when-then', 'free-text'] as const;

export type AcceptanceCriteriaFormat = (typeof ACCEPTANCE_CRITERIA_FORMATS)[number];

const FIELD_NAME = /^[a-z][A-Za-z0-9]{0,63}$/;
const MARKER = z.string().trim().min(2).max(80);

export const templateFieldSchema = z
  .object({
    name: z.string().regex(FIELD_NAME),
    description: z.string().max(300).optional(),
    required: z.boolean(),
    /** Read the value from this property of the ticket or event. */
    from: z.enum(TEMPLATE_PROPERTIES).optional(),
    /** Read the value from the body section that starts with this heading. */
    marker: MARKER.optional(),
    minLength: z.number().int().min(1).max(10_000).optional(),
    /** Case-insensitive allow-list. A value outside it is unclear, not corrected. */
    allowed: z.array(z.string().min(1).max(100)).min(1).max(50).optional(),
    /** Used only when the value is absent. A value that is present but unclear never falls back to it. */
    default: z.string().min(1).max(500).optional(),
  })
  .refine((field) => (field.from === undefined) !== (field.marker === undefined), { message: 'set exactly one of from or marker' });

export const acceptanceCriteriaSchema = z.object({
  required: z.boolean(),
  /** Heading that starts the criteria section in the body, for trackers with no criteria field. */
  marker: MARKER,
  format: z.enum(ACCEPTANCE_CRITERIA_FORMATS),
  minItems: z.number().int().min(1).max(50).default(1),
});

export const ticketTemplateSchema = z
  .object({
    kind: z.enum(TICKET_TEMPLATE_KINDS),
    version: z.literal(1),
    description: z.string().max(500).optional(),
    /** Tracker type names (for example `Bug`) this template applies to. Matched case-insensitively. */
    workItemTypes: z.array(z.string().min(1).max(100)).max(20).default([]),
    fields: z.array(templateFieldSchema).max(30),
    acceptanceCriteria: acceptanceCriteriaSchema.optional(),
  })
  .superRefine((template, context) => {
    const names = template.fields.map((field) => field.name);
    const repeated = names.filter((name, index) => names.indexOf(name) !== index);
    if (repeated.length > 0) context.addIssue({ code: 'custom', path: ['fields'], message: `duplicate field name(s) ${[...new Set(repeated)].join(', ')}` });
    if (names.includes('acceptanceCriteria')) context.addIssue({ code: 'custom', path: ['fields'], message: 'acceptanceCriteria is declared by the acceptanceCriteria block, not as a field' });
  });

export type TicketTemplate = z.infer<typeof ticketTemplateSchema>;
export type TemplateField = z.infer<typeof templateFieldSchema>;

/** The neutral view a template reads. Built from a WorkEvent or a parsed tracker work item. */
export interface TemplateSubject {
  title: string;
  body: string;
  acceptanceCriteria?: string;
  severity?: string;
  service?: string;
  environment?: string;
  workItemType?: string;
}

/** `missing`: not found and no default. `unclear`: found but ambiguous, a placeholder, or the wrong shape. */
export type TemplateValidation = { ok: true; fields: Record<string, string> } | { ok: false; missing: string[]; unclear: string[] };
