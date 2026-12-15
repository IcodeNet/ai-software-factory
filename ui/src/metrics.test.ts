import { describe, expect, it } from 'vitest';
import { durationText, interventionsText, interventionTotal, metricsFromResponse, moneyText } from './metrics';

describe('metricsFromResponse', () => {
  it('should give undefined when the answer has the wrong shape', () => {
    expect(metricsFromResponse({ window: 'x' })).toBeUndefined();
  });
});

describe('durationText', () => {
  it('should spell out minutes when it is under an hour and a half', () => {
    expect([durationText(0.4), durationText(1), durationText(42.4)]).toEqual(['under 1 minute', '1 minute', '42 minutes']);
  });

  it('should give hours with one decimal when it is 90 minutes or more', () => {
    expect(durationText(150)).toBe('2.5 hours');
  });
});

describe('moneyText', () => {
  it('should keep two significant figures when the amount is under one cent', () => {
    expect([moneyText(0.0042, 'USD'), moneyText(1.5, 'EUR')]).toEqual(['0.0042 USD', '1.50 EUR']);
  });
});

describe('interventionsText', () => {
  it('should name every known kind and leave out an unknown one', () => {
    expect(interventionsText({ gateDecisions: null, resumes: 1, resends: null, quarantines: 2 })).toBe('1 resume and 2 runs stopped for a person');
  });

  it('should add up the known kinds when some are known', () => {
    expect([interventionTotal({ gateDecisions: 3, resumes: null, resends: 1, quarantines: 2 }), interventionTotal({ gateDecisions: null, resumes: null, resends: null, quarantines: null })]).toEqual([6, null]);
  });
});
