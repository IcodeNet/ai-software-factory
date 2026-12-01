import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { MOCK_TAXONOMY_JSON } from '../workflows/__mocks__/makeMockRiskCaptureDeps.mock';
import { loadTaxonomy, parseTaxonomy, priorityBand, scaleIndex, TaxonomyLoadError } from './taxonomy';

const BASE = JSON.parse(MOCK_TAXONOMY_JSON) as Record<string, unknown>;

describe('parseTaxonomy', () => {
  it('should accept the taxonomy and fill defaults when the file is valid', () => {
    expect(parseTaxonomy(JSON.stringify({ ...BASE, scoringHints: undefined, minConfidence: undefined }))).toMatchObject({ ok: true, taxonomy: { scoringHints: [], minConfidence: 0.6 } });
  });

  it('should report invalid JSON when the text cannot be parsed', () => {
    expect(parseTaxonomy('{')).toEqual({ ok: false, issues: ['is not valid JSON'] });
  });

  it('should reject the bands when they leave a gap', () => {
    const bands = [
      { name: 'low', min: 1, max: 4 },
      { name: 'high', min: 6, max: 25 },
    ];

    expect(parseTaxonomy(JSON.stringify({ ...BASE, priority: { bands } }))).toEqual({ ok: false, issues: ['priority.bands bands must cover 1 to 25 with no gaps or overlaps'] });
  });

  it('should reject the categories when an id repeats', () => {
    const categories = [
      { id: 'supplier', label: 'Supplier' },
      { id: 'supplier', label: 'Vendor' },
    ];

    expect(parseTaxonomy(JSON.stringify({ ...BASE, categories }))).toEqual({ ok: false, issues: ['categories duplicate category id(s) supplier'] });
  });

  it('should reject unknown keys when the file has a typo', () => {
    expect(parseTaxonomy(JSON.stringify({ ...BASE, scale: {} }))).toMatchObject({ ok: false });
  });
});

describe('loadTaxonomy', () => {
  it('should throw a TaxonomyLoadError naming the file when it is missing', () => {
    expect(() => loadTaxonomy('/nonexistent/taxonomy.json')).toThrow(TaxonomyLoadError);
  });

  it('should refuse a symlink when the path is not a regular file', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'risk-taxonomy-'));
    fs.writeFileSync(path.join(dir, 'real.json'), MOCK_TAXONOMY_JSON);
    fs.symlinkSync(path.join(dir, 'real.json'), path.join(dir, 'link.json'));

    expect(() => loadTaxonomy(path.join(dir, 'link.json'))).toThrow('is not a regular file');
  });

  it('should load the shipped sample when the path points at it', () => {
    expect(loadTaxonomy(path.join(__dirname, '../../examples/risk/taxonomy.json')).categories).toHaveLength(5);
  });
});

describe('scaleIndex and priorityBand', () => {
  it('should give the 1-based position when the label is on the scale', () => {
    expect(scaleIndex(['rare', 'likely'], 'likely')).toBe(2);
  });

  it('should give 0 when the label is not on the scale', () => {
    expect(scaleIndex(['rare', 'likely'], 'sometimes')).toBe(0);
  });

  it('should name the band when the score falls inside it', () => {
    const parsed = parseTaxonomy(MOCK_TAXONOMY_JSON);

    expect(parsed.ok && priorityBand(parsed.taxonomy, 12)).toBe('high');
  });
});
