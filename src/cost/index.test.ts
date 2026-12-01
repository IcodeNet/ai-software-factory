import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { TieredModels } from '../ports/model';
import { COST_TRACKING_OFF, wireCostTracking } from './index';

const MODELS: TieredModels = { complete: async () => ({ text: 'ok', provider: 'fake', model: 'fake' }) };

describe('wireCostTracking', () => {
  it('should return the pass-through tracker when COST_PRICING_PATH is unset', () => {
    expect(wireCostTracking({ COST_PRICING_PATH: undefined, SQLITE_DB_PATH: ':memory:', SQLITE_JOURNAL_MODE: 'WAL' }, { warn: () => undefined })).toBe(COST_TRACKING_OFF);
  });

  it('should leave the models object untouched when tracking is off', () => {
    expect(COST_TRACKING_OFF.meterModels(MODELS)).toBe(MODELS);
  });

  it('should wrap the models when a pricing file is given', () => {
    const tracking = wireCostTracking({ COST_PRICING_PATH: path.join(__dirname, '../../examples/cost/pricing.example.json'), SQLITE_DB_PATH: ':memory:', SQLITE_JOURNAL_MODE: 'WAL' }, { warn: () => undefined });

    expect(tracking.meterModels(MODELS)).not.toBe(MODELS);
    tracking.close();
  });
});
