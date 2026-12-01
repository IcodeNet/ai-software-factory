import fs from 'node:fs';
import { z } from 'zod';

const MAX_TAXONOMY_BYTES = 64 * 1024;

const ID = z.string().regex(/^[a-z][a-z0-9_-]{0,49}$/, 'must be lower-case letters, digits, "_" or "-"');
const LABEL = z.string().trim().min(1).max(50);
const HINT = z.string().trim().min(1).max(300);

/** An ordered scale, lowest first. A label's 1-based position is its index in the priority rule. */
const scaleSchema = z
  .array(ID)
  .min(2)
  .max(10)
  .refine((labels) => new Set(labels).size === labels.length, { message: 'labels must be unique' });

const categorySchema = z.object({
  id: ID,
  label: LABEL,
  description: z.string().max(300).optional(),
  /** Words or phrases that point to this category, shown to the model as hints only. */
  hints: z.array(HINT).max(20).default([]),
});

const bandSchema = z.object({ name: ID, min: z.number().int().min(1), max: z.number().int().min(1) });

/**
 * The user's risk taxonomy. Priority is `likelihood index * impact index`; the bands must cover every
 * possible product from 1 to the maximum exactly once, so no score falls between bands.
 */
export const riskTaxonomySchema = z
  .strictObject({
    version: z.literal(1),
    categories: z.array(categorySchema).min(1).max(50),
    scales: z.strictObject({ likelihood: scaleSchema, impact: scaleSchema, velocity: scaleSchema.optional() }),
    priority: z.strictObject({ bands: z.array(bandSchema).min(1).max(10) }),
    scoringHints: z.array(HINT).max(30).default([]),
    /** A model answer below this confidence is marked unclear instead of being used. */
    minConfidence: z.number().min(0).max(1).default(0.6),
  })
  .superRefine((taxonomy, context) => {
    const ids = taxonomy.categories.map((category) => category.id);
    const repeated = ids.filter((id, index) => ids.indexOf(id) !== index);
    if (repeated.length > 0) context.addIssue({ code: 'custom', path: ['categories'], message: `duplicate category id(s) ${[...new Set(repeated)].join(', ')}` });
    const maxScore = taxonomy.scales.likelihood.length * taxonomy.scales.impact.length;
    const bands = [...taxonomy.priority.bands].sort((left, right) => left.min - right.min);
    const covered = bands.every((band, index) => band.min <= band.max && band.min === (index === 0 ? 1 : (bands[index - 1]?.max ?? 0) + 1));
    if (!covered || bands.at(-1)?.max !== maxScore) context.addIssue({ code: 'custom', path: ['priority', 'bands'], message: `bands must cover 1 to ${maxScore} with no gaps or overlaps` });
  });

export type RiskTaxonomy = z.infer<typeof riskTaxonomySchema>;

export class TaxonomyLoadError extends Error {
  constructor(readonly issues: string[]) {
    super(`Invalid risk taxonomy:\n${issues.map((issue) => `  - ${issue}`).join('\n')}`);
    this.name = 'TaxonomyLoadError';
  }
}

/** Kept apart from the file system so the doctor and tests can check text directly. */
export function parseTaxonomy(text: string): { ok: true; taxonomy: RiskTaxonomy } | { ok: false; issues: string[] } {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { ok: false, issues: ['is not valid JSON'] };
  }
  const result = riskTaxonomySchema.safeParse(json);
  if (result.success) return { ok: true, taxonomy: result.data };
  return { ok: false, issues: result.error.issues.map((issue) => `${issue.path.join('.') || '(root)'} ${issue.message}`) };
}

/** Reads one regular file; a symlink is refused so the setting cannot point the gateway elsewhere. */
export function loadTaxonomy(file: string): RiskTaxonomy {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(file);
  } catch {
    throw new TaxonomyLoadError([`${file}: cannot be read`]);
  }
  if (!stat.isFile()) throw new TaxonomyLoadError([`${file}: is not a regular file`]);
  if (stat.size > MAX_TAXONOMY_BYTES) throw new TaxonomyLoadError([`${file}: larger than ${MAX_TAXONOMY_BYTES} bytes`]);
  const parsed = parseTaxonomy(fs.readFileSync(file, 'utf8'));
  if (!parsed.ok) throw new TaxonomyLoadError(parsed.issues.map((issue) => `${file}: ${issue}`));
  return parsed.taxonomy;
}

/** 1-based, so the lowest label scores 1; 0 means the label is not on the scale. */
export function scaleIndex(scale: readonly string[], label: string): number {
  return scale.indexOf(label) + 1;
}

export function priorityBand(taxonomy: RiskTaxonomy, score: number): string | undefined {
  return taxonomy.priority.bands.find((band) => score >= band.min && score <= band.max)?.name;
}
