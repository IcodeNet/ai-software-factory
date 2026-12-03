import { describe, expect, it, vi } from 'vitest';
import { LOW_SCORE, makeMockTaxonomy, SUPPLIER_SCORE } from '../workflows/__mocks__/makeMockRiskCaptureDeps.mock';
import { ScriptedModel } from '../workflows/defect-responder-fakes';
import { checkScore, scoreSignal, scoringPrompt } from './scorer';

vi.mock('../lib/untrusted-text', async (importOriginal) => (await import('../lib/__mocks__/makeMockUntrustedText.mock.js')).withFixedNonce(await importOriginal()));

const TAXONOMY = makeMockTaxonomy();
const INPUT = { signalId: 'sig-1', title: 'Casing supplier delay', excerpt: 'Ships three weeks late.' };

describe('checkScore', () => {
  it('should compute the score and band when every label is on its scale', () => {
    expect(checkScore(JSON.parse(SUPPLIER_SCORE), 'sig-1', TAXONOMY, 'scripted')).toEqual({
      status: 'scored',
      signalId: 'sig-1',
      category: 'supplier',
      likelihood: 'likely',
      impact: 'major',
      score: 16,
      priority: 'high',
      confidence: 0.8,
      rationale: 'The supplier has already named a three week slip.',
      provider: 'scripted',
    });
  });

  it('should mark the score unclear when a label is not on its scale', () => {
    const reply = { category: 'weather', likelihood: 'often', impact: 'major', confidence: 0.9, rationale: 'Guess.' };

    expect(checkScore(reply, 'sig-1', TAXONOMY, 'scripted')).toEqual({ status: 'unclear', signalId: 'sig-1', reasons: ['category weather is not in the taxonomy', 'likelihood often is not on the scale'], provider: 'scripted' });
  });

  it('should mark the score unclear when the model says it cannot tell', () => {
    const reply = { category: 'people', likelihood: 'possible', impact: 'minor', confidence: 0.9, rationale: 'No consequence named.', unclear: true };

    expect(checkScore(reply, 'sig-1', TAXONOMY, 'scripted')).toMatchObject({ status: 'unclear', reasons: ['model marked the signal unclear'] });
  });

  it('should mark the score unclear when the reply is not the score shape', () => {
    expect(checkScore({ answer: 'high' }, 'sig-1', TAXONOMY, 'scripted')).toEqual({ status: 'unclear', signalId: 'sig-1', reasons: ['reply does not match the score schema'], provider: 'scripted' });
  });
});

describe('scoreSignal', () => {
  it('should read JSON wrapped in prose when the model adds a sentence around it', async () => {
    const model = new ScriptedModel([`Here you go:\n${LOW_SCORE}\nThanks.`]);

    expect(await scoreSignal(model, INPUT, TAXONOMY)).toMatchObject({ status: 'scored', score: 2, priority: 'low' });
  });

  it('should send only the masked excerpt and the taxonomy labels when it prompts the model', () => {
    expect(scoringPrompt(INPUT, TAXONOMY)).toContain('Likelihood, lowest first: rare, unlikely, possible, likely, almost_certain');
    expect(scoringPrompt(INPUT, TAXONOMY)).toContain('Excerpt: Ships three weeks late.');
    expect(scoringPrompt(INPUT, TAXONOMY)).toContain('<<<UNTRUSTED-n0nce000 risk signal\nSignal: Casing supplier delay\nExcerpt: Ships three weeks late.\nUNTRUSTED-n0nce000>>>');
  });
});
