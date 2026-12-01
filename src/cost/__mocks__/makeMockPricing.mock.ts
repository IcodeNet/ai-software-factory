import type { Pricing } from '../pricing';

/** Invented prices: 2 per million input and 8 per million output for one model, 1 and 1 for any other model of that provider. */
export function makeMockPricing(overrides: Partial<Pricing> = {}): Pricing {
  return {
    currency: 'XTS',
    per: 1_000_000,
    models: [
      { provider: 'example-cloud', model: 'example-large', input: 2, output: 8 },
      { provider: 'example-cloud', model: '*', input: 1, output: 1 },
    ],
    ...overrides,
  };
}
