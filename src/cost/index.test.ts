import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { TieredModels } from '../ports/model';
import { COST_TRACKING_OFF, wireCostTracking } from './index';

const MODELS: TieredModels = { complete: async () => ({ text: 'ok', provider: 'fake', model: 'fake' }) };
/** Priced at 0.4 per million input tokens in the example price list. */
const PRICED: TieredModels = { complete: async () => ({ text: '{}', provider: 'litellm', model: 'example-small', usage: { inputTokens: 1_000_000, outputTokens: 0 } }) };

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

  it('should store one cost row that counts towards COST_LIMIT when model calls run inside trackRun', async () => {
    const tracking = wireCostTracking({ COST_PRICING_PATH: path.join(__dirname, '../../examples/cost/pricing.example.json'), SQLITE_DB_PATH: ':memory:', SQLITE_JOURNAL_MODE: 'WAL', COST_LIMIT: 1, COST_LIMIT_PERIOD: 'month' }, { warn: () => undefined });
    const metered = tracking.meterModels(PRICED);

    await tracking.trackRun('factory-improve', () => metered.complete('sort this run', { tier: 'low' }));

    expect({ rows: tracking.since(1).map(({ workflow, calls, input, output, amount }) => ({ workflow, calls, input, output, amount })), spent: tracking.spend()?.spent }).toEqual({ rows: [{ workflow: 'factory-improve', calls: 1, input: 1_000_000, output: 0, amount: 0.4 }], spent: 0.4 });
    tracking.close();
  });

  it('should store nothing when trackRun makes no model call', async () => {
    const tracking = wireCostTracking({ COST_PRICING_PATH: path.join(__dirname, '../../examples/cost/pricing.example.json'), SQLITE_DB_PATH: ':memory:', SQLITE_JOURNAL_MODE: 'WAL' }, { warn: () => undefined });

    await tracking.trackRun('factory-improve', () => Promise.resolve('no call'));

    expect(tracking.since(1)).toEqual([]);
    tracking.close();
  });

  it('should still not count a model call made outside any run when trackRun is not used', async () => {
    const tracking = wireCostTracking({ COST_PRICING_PATH: path.join(__dirname, '../../examples/cost/pricing.example.json'), SQLITE_DB_PATH: ':memory:', SQLITE_JOURNAL_MODE: 'WAL' }, { warn: () => undefined });

    await tracking.meterModels(PRICED).complete('outside a run', { tier: 'low' });

    expect(tracking.since(1)).toEqual([]);
    tracking.close();
  });

  it('should run the work unchanged when tracking is off', async () => {
    expect(await COST_TRACKING_OFF.trackRun('factory-improve', () => Promise.resolve('done'))).toBe('done');
  });
});
