import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { makeMockPricing } from './__mocks__/makeMockPricing.mock';
import { findPrice, loadPricing, parsePricing, priceOf, PricingLoadError } from './pricing';

describe('parsePricing', () => {
  it('should reject the file with the bad field named when the currency is not a three-letter code', () => {
    expect(() => parsePricing({ currency: 'dollars', per: 1000, models: [] }, 'p.json')).toThrow('pricing file p.json is invalid: currency: must be a three-letter currency code');
  });

  it('should reject a negative price when one is given', () => {
    expect(() => parsePricing({ currency: 'XTS', per: 1000, models: [{ provider: 'a', model: 'b', input: -1, output: 0 }] }, 'p.json')).toThrow(PricingLoadError);
  });
});

describe('loadPricing', () => {
  it('should load the shipped example when pointed at it', () => {
    const pricing = loadPricing(path.join(__dirname, '../../examples/cost/pricing.example.json'));

    expect(pricing.currency).toBe('XTS');
  });

  it('should throw PricingLoadError when the file is not JSON', () => {
    const file = path.join(fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'pricing-')), 'bad.json');
    fs.writeFileSync(file, '{not json');

    expect(() => loadPricing(file)).toThrow(PricingLoadError);
  });
});

describe('findPrice', () => {
  it('should prefer the exact model entry when one exists', () => {
    expect(findPrice(makeMockPricing(), 'example-cloud', 'example-large')).toEqual({ provider: 'example-cloud', model: 'example-large', input: 2, output: 8 });
  });

  it('should fall back to the provider wildcard when the model is not listed', () => {
    expect(findPrice(makeMockPricing(), 'example-cloud', 'example-small')?.model).toBe('*');
  });

  it('should return undefined when the provider is not listed', () => {
    expect(findPrice(makeMockPricing(), 'other', 'x')).toBeUndefined();
  });
});

describe('priceOf', () => {
  it('should price input and output tokens separately per the configured unit', () => {
    expect(priceOf({ provider: 'p', model: 'm', input: 2, output: 8 }, 1_000_000, 500_000, 250_000)).toBe(3);
  });
});
