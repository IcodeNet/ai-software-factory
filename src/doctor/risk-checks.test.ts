import { describe, expect, it } from 'vitest';
import { TaxonomyLoadError } from '../risk/taxonomy';
import { checkRiskCapture } from './risk-checks';

const LOADS = { loadTaxonomy: () => ({}) };

describe('checkRiskCapture', () => {
  it('should report nothing when no taxonomy is set', () => {
    expect(checkRiskCapture({ RISK_PROJECTS: 'acme-widgets' }, LOADS)).toEqual([]);
  });

  it('should pass every check when the taxonomy loads and the settings are sound', () => {
    expect(checkRiskCapture({ RISK_TAXONOMY_PATH: 'taxonomy.json', RISK_PROJECTS: 'acme-widgets', RISK_RETENTION_DAYS: '14' }, LOADS)).toEqual([
      { name: 'risk-taxonomy', ok: true, required: true, detail: 'taxonomy.json' },
      { name: 'risk-projects', ok: true, required: false, detail: 'acme-widgets' },
      { name: 'risk-retention', ok: true, required: true, detail: '14 day(s)' },
    ]);
  });

  it('should fail with the first issue when the taxonomy is invalid', () => {
    const loadTaxonomy = () => {
      throw new TaxonomyLoadError(['taxonomy.json: priority.bands bands must cover 1 to 25 with no gaps or overlaps']);
    };

    expect(checkRiskCapture({ RISK_TAXONOMY_PATH: 'taxonomy.json' }, { loadTaxonomy })[0]).toEqual({ name: 'risk-taxonomy', ok: false, required: true, detail: 'taxonomy.json: priority.bands bands must cover 1 to 25 with no gaps or overlaps' });
  });

  it('should warn without failing when the allow-list is empty', () => {
    expect(checkRiskCapture({ RISK_TAXONOMY_PATH: 'taxonomy.json' }, LOADS)[1]).toEqual({ name: 'risk-projects', ok: false, required: false, detail: 'RISK_PROJECTS is empty, so every scan is refused' });
  });

  it('should fail when the retention would turn the purge off', () => {
    expect(checkRiskCapture({ RISK_TAXONOMY_PATH: 'taxonomy.json', RISK_PROJECTS: 'acme-widgets', RISK_RETENTION_DAYS: '0' }, LOADS)[2]).toEqual({ name: 'risk-retention', ok: false, required: true, detail: 'RISK_RETENTION_DAYS must be a whole number of at least 1' });
  });
});
