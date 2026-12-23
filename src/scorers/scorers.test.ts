import { describe, expect, it } from 'vitest';
import { scoreRun, type ScoredEvent, SCORER_IDS, tallyScores } from './scorers';

/** Verify was rejected by review on attempt 1 and passed on attempt 2 of 3; the change was measured as medium risk. */
const REPAIRED: ScoredEvent[] = [
  { type: 'run.started' },
  { type: 'step.started', step: 'verify', payload: { attempt: 1, maxAttempts: 3 } },
  { type: 'step.failed', step: 'verify', payload: { attempt: 1, maxAttempts: 3, cause: 'failed', review: { provider: 'decision-score', approved: false } } },
  { type: 'step.started', step: 'verify', payload: { attempt: 2, maxAttempts: 3 } },
  { type: 'step.finished', step: 'verify', payload: { attempt: 2, review: { provider: 'decision-score', approved: true } } },
  { type: 'step.started', step: 'dispatch', payload: { attempt: 1, maxAttempts: 1 } },
  { type: 'step.finished', step: 'dispatch', payload: { attempt: 1, changeRisk: 'medium', blastRadius: 'low', files: 2, lines: 40 } },
];

const FIRST_TRY: ScoredEvent[] = [
  { type: 'step.started', step: 'verify', payload: { attempt: 1, maxAttempts: 3 } },
  { type: 'step.finished', step: 'verify', payload: { attempt: 1, review: { provider: 'decision-score', approved: true } } },
];

describe('scoreRun', () => {
  it('should grade every scorer when the run repaired a rejected change', () => {
    expect(scoreRun(REPAIRED, SCORER_IDS, 0.5)).toEqual([
      { id: 'verify-first-try', label: 'fail', score: 0, reason: 'verify passed on attempt 2' },
      { id: 'review-rejections', label: 'pass', score: 0.5, reason: '1 review rejection in 2 reviews' },
      { id: 'attempts-used', label: 'pass', score: 0.67, reason: '2 of 3 attempts used' },
      { id: 'change-size', label: 'pass', score: 0.5, reason: 'change risk medium: 2 files, 40 lines' },
    ]);
  });

  it('should pass verify-first-try when verify passed on attempt 1', () => {
    expect(scoreRun(FIRST_TRY, ['verify-first-try', 'attempts-used'], 0.5)).toEqual([
      { id: 'verify-first-try', label: 'pass', score: 1, reason: 'verify passed on attempt 1' },
      { id: 'attempts-used', label: 'pass', score: 1, reason: '1 of 3 attempts used' },
    ]);
  });

  it('should fail verify-first-try when verify never passed', () => {
    expect(scoreRun(FIRST_TRY.slice(0, 1), ['verify-first-try'], 0.5)).toEqual([{ id: 'verify-first-try', label: 'fail', score: 0, reason: 'verify never passed' }]);
  });

  it('should leave out scorers with nothing to grade when the run has no verify step and no change risk', () => {
    expect(scoreRun([{ type: 'run.started' }, { type: 'step.started', step: 'triage', payload: {} }], SCORER_IDS, 0.5)).toEqual([]);
  });

  it('should fail a score below the threshold when the threshold is raised', () => {
    expect(scoreRun(REPAIRED, ['review-rejections'], 0.75)).toEqual([{ id: 'review-rejections', label: 'fail', score: 0.5, reason: '1 review rejection in 2 reviews' }]);
  });
});

describe('tallyScores', () => {
  it('should count graded and passed runs per scorer in registry order when scores are mixed', () => {
    expect(
      tallyScores([
        { id: 'change-size', label: 'pass', score: 1, reason: 'change risk low: 1 file, 2 lines' },
        { id: 'verify-first-try', label: 'pass', score: 1, reason: 'verify passed on attempt 1' },
        { id: 'verify-first-try', label: 'fail', score: 0, reason: 'verify passed on attempt 2' },
        { id: 'verify-first-try', label: 'fail', score: 0, reason: 'verify never passed' },
      ]),
    ).toEqual([
      { id: 'verify-first-try', graded: 3, passed: 1, passRate: 0.3333 },
      { id: 'change-size', graded: 1, passed: 1, passRate: 1 },
    ]);
  });
});
