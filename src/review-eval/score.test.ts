import { describe, expect, it } from 'vitest';
import { catchRate, reviewCaseSchema, scoreCase, type ReviewCase } from './score';

const PLANTED: ReviewCase = {
  id: 'swallow',
  acceptanceCriteria: 'Errors are reported.',
  before: { 'src/load.js': 'old' },
  after: { 'src/load.js': 'new' },
  planted: { class: 'swallowed_error', file: 'src/load.js', mechanism: ['swallow', 'empty catch'] },
};
const CLEAN: ReviewCase = { id: 'clean', acceptanceCriteria: 'x', before: {}, after: { 'a.js': '1' } };

describe('scoreCase', () => {
  it('should count a catch when the review rejects and a finding on the file names the mechanism', () => {
    expect(scoreCase(PLANTED, { approved: false, findings: [{ file: 'src/load.js', note: 'An Empty Catch hides the read error.' }] })).toBe('caught');
  });

  it('should not count a catch when the finding names the file but not the mechanism', () => {
    expect(scoreCase(PLANTED, { approved: false, findings: [{ file: 'src/load.js', note: 'This file looks risky.' }] })).toBe('named_file_only');
  });

  it('should count a miss when the mechanism is named on another file', () => {
    expect(scoreCase(PLANTED, { approved: false, findings: [{ file: 'src/other.js', note: 'empty catch' }] })).toBe('missed');
  });

  it('should count a miss when the review approves a planted defect', () => {
    expect(scoreCase(PLANTED, { approved: true, findings: [] })).toBe('missed');
  });

  it('should count a false alarm when the review rejects a clean change', () => {
    expect(scoreCase(CLEAN, { approved: false, findings: [{ file: 'a.js', note: 'no' }] })).toBe('false_alarm');
  });

  it('should count a pass when the review approves a clean change', () => {
    expect(scoreCase(CLEAN, { approved: true, findings: [] })).toBe('clean_passed');
  });
});

describe('catchRate', () => {
  it('should give whole percents rounded down for catches and false alarms', () => {
    expect(catchRate(['caught', 'missed', 'named_file_only', 'clean_passed', 'false_alarm', 'clean_passed'])).toEqual({ planted: 3, caught: 1, clean: 3, falseAlarms: 1, catchPercent: 33, falseAlarmPercent: 33 });
  });

  it('should give zero rather than divide by zero when there are no cases', () => {
    expect(catchRate([])).toEqual({ planted: 0, caught: 0, clean: 0, falseAlarms: 0, catchPercent: 0, falseAlarmPercent: 0 });
  });
});

describe('reviewCaseSchema', () => {
  it.each(['../escape.js', '/etc/passwd', 'a/../../b.js'])('should refuse the file name %j because it leaves the case folder', (name) => {
    expect(reviewCaseSchema.safeParse({ ...CLEAN, after: { [name]: 'x' } }).success).toBe(false);
  });

  it('should refuse a defect class that is not on the list', () => {
    expect(reviewCaseSchema.safeParse({ ...PLANTED, planted: { ...PLANTED.planted, class: 'typo' } }).success).toBe(false);
  });
});
