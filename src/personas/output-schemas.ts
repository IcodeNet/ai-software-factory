import { z } from 'zod';

/**
 * The output schemas personas may name in `outputSchemaRef`. Output that fails its schema is rejected, not
 * repaired. Coding personas edit files, so their schema covers the short summary they return beside the edit.
 */
export const OUTPUT_SCHEMAS = {
  'triage-decision': z.object({ needsCode: z.boolean(), routing: z.enum(['low', 'high', 'skip']), confidence: z.number().min(0).max(1), reason: z.string().max(500) }).strict(),
  'work-plan': z.object({ steps: z.array(z.object({ summary: z.string().min(1).max(300), files: z.array(z.string()) }).strict()).min(1).max(20), risks: z.array(z.string().max(300)) }).strict(),
  'change-summary': z.object({ summary: z.string().min(1).max(1000), filesChanged: z.array(z.string()), testsAdded: z.array(z.string()) }).strict(),
  'test-report': z.object({ testsAdded: z.array(z.string()), coversCriteria: z.array(z.string()), gaps: z.array(z.string()) }).strict(),
  'repair-summary': z.object({ cause: z.string().min(1).max(500), filesChanged: z.array(z.string()) }).strict(),
  'review-verdict': z.object({ approved: z.boolean(), findings: z.array(z.object({ file: z.string(), note: z.string().min(1).max(500) }).strict()), summary: z.string().max(1000) }).strict(),
  'release-notes': z.object({ title: z.string().min(1).max(120), body: z.string().min(1).max(5000) }).strict(),
  'improvement-list': z.array(z.object({ fingerprint: z.string().min(1).max(200), title: z.string().min(1).max(200), body: z.string().max(4000), severity: z.enum(['low', 'medium', 'high']), file: z.string().max(300).optional() }).strict()).max(50),
} as const;

export type OutputSchemaRef = keyof typeof OUTPUT_SCHEMAS;

export function isOutputSchemaRef(ref: string): ref is OutputSchemaRef {
  return Object.hasOwn(OUTPUT_SCHEMAS, ref);
}

export type OutputCheck = { ok: true; value: unknown } | { ok: false; reason: string };

export function checkOutput(ref: string, output: unknown): OutputCheck {
  if (!isOutputSchemaRef(ref)) return { ok: false, reason: `unknown output schema ${ref}` };
  const parsed = OUTPUT_SCHEMAS[ref].safeParse(output);
  if (parsed.success) return { ok: true, value: parsed.data };
  return { ok: false, reason: parsed.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`).join('; ') };
}
