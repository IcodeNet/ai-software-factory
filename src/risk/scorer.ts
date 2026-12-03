import { z } from 'zod';
import type { ModelPort } from '../ports/model';
import { priorityBand, scaleIndex, type RiskTaxonomy } from './taxonomy';
import { untrustedBlock } from '../lib/untrusted-text';

/** What the model must reply with. `unclear: true` is how it says it cannot tell, and is always honoured. */
export const modelScoreSchema = z.strictObject({
  category: z.string().min(1).max(50),
  likelihood: z.string().min(1).max(50),
  impact: z.string().min(1).max(50),
  velocity: z.string().min(1).max(50).optional(),
  confidence: z.number().min(0).max(1),
  rationale: z.string().trim().min(1).max(600),
  unclear: z.boolean().default(false),
});

export type ModelScore = z.infer<typeof modelScoreSchema>;

export interface ScoreInput {
  signalId: string;
  title: string;
  /** Already masked. */
  excerpt: string;
}

export type RiskScore =
  | {
      status: 'scored';
      signalId: string;
      category: string;
      likelihood: string;
      impact: string;
      velocity?: string;
      /** likelihood index * impact index. */
      score: number;
      priority: string;
      confidence: number;
      rationale: string;
      provider: string;
    }
  | { status: 'unclear'; signalId: string; reasons: string[]; provider: string };

function extractJson(text: string): unknown {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) return undefined;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return undefined;
  }
}

export function scoringPrompt(input: ScoreInput, taxonomy: RiskTaxonomy): string {
  const categories = taxonomy.categories.map((category) => `- ${category.id}: ${category.label}${category.hints.length > 0 ? ` (hints: ${category.hints.join('; ')})` : ''}`);
  return [
    'You score one possible project risk against a fixed taxonomy. Use only the labels listed. Do not invent labels.',
    'Reply with one JSON object: {"category": string, "likelihood": string, "impact": string, "velocity": string, "confidence": number, "rationale": string, "unclear": boolean}.',
    'If the text does not hold enough to choose a label, set "unclear": true and say why in "rationale". Never guess.',
    `Categories:\n${categories.join('\n')}`,
    `Likelihood, lowest first: ${taxonomy.scales.likelihood.join(', ')}`,
    `Impact, lowest first: ${taxonomy.scales.impact.join(', ')}`,
    taxonomy.scales.velocity ? `Velocity, slowest first: ${taxonomy.scales.velocity.join(', ')}` : '',
    taxonomy.scoringHints.length > 0 ? `Scoring hints:\n${taxonomy.scoringHints.map((hint) => `- ${hint}`).join('\n')}` : '',
    untrustedBlock('risk signal', `Signal: ${input.title}\nExcerpt: ${input.excerpt}`),
  ]
    .filter((part) => part.length > 0)
    .join('\n\n');
}

/**
 * Checks a model reply against the taxonomy. Every label must be on its scale and the confidence must reach the
 * taxonomy's floor; anything else is `unclear` with the reasons listed, never rounded to the nearest label.
 */
export function checkScore(raw: unknown, signalId: string, taxonomy: RiskTaxonomy, provider: string): RiskScore {
  const parsed = modelScoreSchema.safeParse(raw);
  if (!parsed.success) return { status: 'unclear', signalId, reasons: ['reply does not match the score schema'], provider };
  const reply = parsed.data;
  const reasons: string[] = [];
  if (reply.unclear) reasons.push('model marked the signal unclear');
  if (!taxonomy.categories.some((category) => category.id === reply.category)) reasons.push(`category ${reply.category} is not in the taxonomy`);
  const likelihood = scaleIndex(taxonomy.scales.likelihood, reply.likelihood);
  const impact = scaleIndex(taxonomy.scales.impact, reply.impact);
  if (likelihood === 0) reasons.push(`likelihood ${reply.likelihood} is not on the scale`);
  if (impact === 0) reasons.push(`impact ${reply.impact} is not on the scale`);
  const velocityScale = taxonomy.scales.velocity;
  if (velocityScale && reply.velocity !== undefined && scaleIndex(velocityScale, reply.velocity) === 0) reasons.push(`velocity ${reply.velocity} is not on the scale`);
  if (reply.confidence < taxonomy.minConfidence) reasons.push(`confidence ${reply.confidence.toFixed(2)} is below ${taxonomy.minConfidence.toFixed(2)}`);
  const score = likelihood * impact;
  const priority = priorityBand(taxonomy, score);
  if (reasons.length === 0 && priority === undefined) reasons.push(`score ${score} falls in no priority band`);
  if (reasons.length > 0 || priority === undefined) return { status: 'unclear', signalId, reasons, provider };
  return {
    status: 'scored',
    signalId,
    category: reply.category,
    likelihood: reply.likelihood,
    impact: reply.impact,
    ...(reply.velocity === undefined ? {} : { velocity: reply.velocity }),
    score,
    priority,
    confidence: reply.confidence,
    rationale: reply.rationale,
    provider,
  };
}

/** One low-tier call per signal. A thrown model error propagates; the score step turns it into a failed attempt. */
export async function scoreSignal(model: Pick<ModelPort, 'complete'>, input: ScoreInput, taxonomy: RiskTaxonomy, signal?: AbortSignal): Promise<RiskScore> {
  const completion = await model.complete(scoringPrompt(input, taxonomy), { tier: 'low', json: true, temperature: 0, ...(signal ? { signal } : {}) });
  return checkScore(extractJson(completion.text), input.signalId, taxonomy, completion.provider);
}
