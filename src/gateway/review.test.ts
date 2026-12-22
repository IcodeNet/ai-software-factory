import { describe, expect, it, vi } from 'vitest';
import { createKeywordAdapter } from '../adapters/decision/keyword';
import { makeMockLogger } from '../logging/__mocks__/makeMockLogger.mock';
import type { DecisionPort } from '../ports/decision';
import { createFailureClassifier, createReviewGate, DIFF_EXCERPT_BYTES, PARTIAL_DIFF_NOTE, REVIEW_SATISFIES_QUESTION } from './review';

// A fake private-key header, built from pieces so that secret scanners do not
// flag this file. The review gate still sees the whole header at run time.
const FAKE_KEY_HEADER = ['-----BEGIN RSA', 'PRIVATE KEY-----'].join(' ');

const THRESHOLDS = { approve: 0.85, flaw: 0.15 };

function scoring(satisfies: number, flaws: number): DecisionPort {
  return { id: 'stub', decide: async () => ({ provider: 'stub', answers: { satisfies_criteria: { probability: satisfies }, has_critical_flaws: { probability: flaws } } }) };
}

describe('createFailureClassifier with the keyword adapter', () => {
  const classify = createFailureClassifier(createKeywordAdapter(), makeMockLogger());

  it('should pick low_fix when the failure is a missing import', async () => {
    expect(await classify("src/a.ts(1,1): error TS2307: Cannot find module './b'")).toBe('low_fix');
  });

  it('should pick unfixable when the failure is a permission error', async () => {
    expect(await classify('Error: EACCES: permission denied, open /etc/hosts')).toBe('unfixable');
  });

  it('should pick high_fix when the failure is an assertion mismatch', async () => {
    expect(await classify('AssertionError: expected 2 to be 1')).toBe('high_fix');
  });
});

describe('createReviewGate', () => {
  it('should reject when the keyword adapter sees an empty diff', async () => {
    const review = createReviewGate(createKeywordAdapter(), THRESHOLDS, makeMockLogger());

    expect(await review('', 'criteria')).toMatchObject({ approved: false, provider: 'keyword' });
  });

  it('should reject when the keyword adapter sees a private key in the diff', async () => {
    const review = createReviewGate(createKeywordAdapter(), THRESHOLDS, makeMockLogger());

    expect(await review(`+++ b/key.pem\n+${FAKE_KEY_HEADER}`, 'criteria')).toMatchObject({ approved: false });
  });

  it('should approve when the keyword adapter sees ordinary code', async () => {
    const review = createReviewGate(createKeywordAdapter(), THRESHOLDS, makeMockLogger());

    expect(await review('+export const a = 1;', 'criteria')).toEqual({ approved: true, feedback: 'Criteria match 100.0%, flaw risk 0.0%.', provider: 'keyword' });
  });

  it('should reject when the criteria probability is at the threshold', async () => {
    const review = createReviewGate(scoring(0.85, 0.01), THRESHOLDS, makeMockLogger());

    expect(await review('+x', 'criteria')).toEqual({ approved: false, feedback: 'Criteria match 85.0%, flaw risk 1.0%.', provider: 'stub' });
  });

  it('should approve when criteria are above and flaws below their thresholds', async () => {
    const review = createReviewGate(scoring(0.9, 0.05), THRESHOLDS, makeMockLogger());

    expect(await review('+x', 'criteria')).toMatchObject({ approved: true, provider: 'stub' });
  });
});

describe('createReviewGate with a normal-sized diff', () => {
  const NORMAL_DIFF = `diff --git a/src/a.ts b/src/a.ts\n${'+const line = 1;\n'.repeat(400)}`;

  it('should send the whole diff and no partial note when the diff is about 170 lines of real code', async () => {
    const decide = vi.fn(async () => ({ provider: 'stub', answers: { satisfies_criteria: { probability: 0.9 }, has_critical_flaws: { probability: 0.01 } } }));

    const result = await createReviewGate({ id: 'stub', decide }, THRESHOLDS, makeMockLogger())(NORMAL_DIFF, 'criteria');

    expect(decide).toHaveBeenCalledWith(expect.objectContaining({ state: expect.objectContaining({ diff: NORMAL_DIFF }) }));
    expect(result.feedback).not.toContain(PARTIAL_DIFF_NOTE);
  });

  it('should keep the budget well above 5000 bytes', () => {
    expect(DIFF_EXCERPT_BYTES).toBeGreaterThanOrEqual(20_000);
  });
});

describe('createReviewGate with a long diff', () => {
  const FILLER_LINE = '+const filler = 1;\n';
  const LONG_DIFF = `diff --git a/src/a.ts b/src/a.ts\n${FILLER_LINE.repeat(Math.ceil(DIFF_EXCERPT_BYTES / FILLER_LINE.length) + 50)}diff --git a/src/z.ts b/src/z.ts\n+export const tailChange = true;`;

  it('should send the reviewer both the first and the last file of the diff when the diff is over budget', async () => {
    const decide = vi.fn(async () => ({ provider: 'stub', answers: { satisfies_criteria: { probability: 0.9 }, has_critical_flaws: { probability: 0.01 } } }));

    await createReviewGate({ id: 'stub', decide }, THRESHOLDS, makeMockLogger())(LONG_DIFF, 'criteria');

    expect(decide).toHaveBeenCalledWith(expect.objectContaining({ state: expect.objectContaining({ diff: expect.stringContaining('diff --git a/src/a.ts') }) }));
    expect(decide).toHaveBeenCalledWith(expect.objectContaining({ state: expect.objectContaining({ diff: expect.stringContaining('+export const tailChange = true;') }) }));
  });

  it('should say the review saw a partial diff when the diff is over budget', async () => {
    const review = createReviewGate(scoring(0.9, 0.01), THRESHOLDS, makeMockLogger());

    expect(await review(LONG_DIFF, 'criteria')).toEqual({ approved: true, feedback: `Criteria match 90.0%, flaw risk 1.0%. ${PARTIAL_DIFF_NOTE}`, provider: 'stub' });
  });

  it('should let the keyword adapter see a secret at the end of a long diff', async () => {
    const review = createReviewGate(createKeywordAdapter(), THRESHOLDS, makeMockLogger());

    expect(await review(`${LONG_DIFF}\n+${FAKE_KEY_HEADER}`, 'criteria')).toMatchObject({ approved: false });
  });
});

describe('createReviewGate question wording', () => {
  it('should ask whether the diff does what the criteria ask while ignoring blank lines and rejecting weakened tests', async () => {
    const decide = vi.fn(async () => ({ provider: 'fake', answers: { satisfies_criteria: { probability: 0.9 }, has_critical_flaws: { probability: 0.01 } } }));

    await createReviewGate({ id: 'fake', decide }, THRESHOLDS, makeMockLogger())('diff', 'criteria');

    const asked = (decide.mock.calls[0] as unknown as [{ questions: { satisfies_criteria: { instructions: string } } }])[0].questions.satisfies_criteria.instructions;
    expect([asked, asked.includes('Ignore blank lines'), asked.includes('weakens or removes a test')]).toEqual([REVIEW_SATISFIES_QUESTION, true, true]);
  });
});
