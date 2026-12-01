import fs from 'node:fs';
import { z } from 'zod';

/**
 * A user-supplied price list. No prices ship in code: the operator copies the example file and fills in what
 * their contract says. `per` is how many tokens a price covers, for example 1000000 for "per million".
 */
const priceEntry = z.object({
  provider: z.string().min(1),
  /** Exact model name, or `*` for every model of that provider. */
  model: z.string().min(1),
  input: z.number().min(0),
  output: z.number().min(0),
});

export const pricingSchema = z.object({
  currency: z.string().regex(/^[A-Z]{3}$/, 'must be a three-letter currency code'),
  per: z.number().int().positive(),
  models: z.array(priceEntry),
});

export type Pricing = z.infer<typeof pricingSchema>;
export type PriceEntry = z.infer<typeof priceEntry>;

export class PricingLoadError extends Error {
  constructor(
    readonly file: string,
    reason: string,
  ) {
    super(`pricing file ${file} is invalid: ${reason}`);
    this.name = 'PricingLoadError';
  }
}

export function parsePricing(json: unknown, file: string): Pricing {
  const result = pricingSchema.safeParse(json);
  if (!result.success) throw new PricingLoadError(file, result.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`).join('; '));
  return result.data;
}

export function loadPricing(file: string): Pricing {
  let json: unknown;
  try {
    json = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw new PricingLoadError(file, error instanceof Error ? error.message : 'unreadable');
  }
  return parsePricing(json, file);
}

/** An exact model entry wins over the provider's `*` entry. */
export function findPrice(pricing: Pricing, provider: string, model: string): PriceEntry | undefined {
  const forProvider = pricing.models.filter((entry) => entry.provider === provider);
  return forProvider.find((entry) => entry.model === model) ?? forProvider.find((entry) => entry.model === '*');
}

export function priceOf(entry: PriceEntry, per: number, inputTokens: number, outputTokens: number): number {
  return (inputTokens * entry.input + outputTokens * entry.output) / per;
}
