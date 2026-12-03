import { z } from 'zod';
import type { DecisionAnswer, DecisionPort, DecisionQuestion } from '../../ports/decision';
import { DecisionUnavailableError } from '../../ports/decision';
import type { TieredModels } from '../../ports/model';
import { untrustedBlock } from '../../lib/untrusted-text';

/**
 * Asks a (local) text model for strict JSON answers to the typed questions.
 * Any invalid JSON or out-of-range value is an error, so a chain falls back to the keyword adapter.
 */
export function buildPrompt(state: Record<string, string>, questions: Record<string, DecisionQuestion>): string {
  const lines = Object.entries(questions).map(([name, question]) => {
    if (question.type === 'yesNo') return `- "${name}": yes/no. ${question.instructions} Answer {"probability": number 0..1}.`;
    if (question.type === 'choice') {
      const options = Object.entries(question.options).map(([key, rule]) => `"${key}" = ${rule}`).join('; ');
      return `- "${name}": choose one of ${options}. ${question.instructions} Answer {"choice": "<key>"}.`;
    }
    return `- "${name}": scale ${question.levels.map((level, index) => `${index}=${level}`).join(', ')}. ${question.instructions} Answer {"score": integer}.`;
  });
  return [
    'You are a strict classifier. Reply with one JSON object only, no prose.',
    'State:',
    untrustedBlock('decision state', JSON.stringify(state)),
    'Questions:',
    ...lines,
    `Reply shape: {${Object.keys(questions).map((name) => `"${name}": {...}`).join(', ')}}`,
  ].join('\n');
}

const looseAnswer = z.looseObject({ probability: z.number().optional(), choice: z.string().optional(), score: z.number().optional() });

export function parseAnswers(text: string, questions: Record<string, DecisionQuestion>): Record<string, DecisionAnswer> {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new DecisionUnavailableError('local-model', 'model reply was not JSON');
  }
  const parsed = z.record(z.string(), looseAnswer).safeParse(raw);
  if (!parsed.success) throw new DecisionUnavailableError('local-model', 'model reply had the wrong shape');
  const answers: Record<string, DecisionAnswer> = {};
  for (const [name, question] of Object.entries(questions)) {
    const answer = parsed.data[name];
    if (question.type === 'yesNo') {
      const value = answer?.probability;
      const valid = value !== undefined && value >= 0 && value <= 1;
      if (!valid) throw new DecisionUnavailableError('local-model', `bad probability for ${name}`);
      answers[name] = { probability: value };
    } else if (question.type === 'choice') {
      const choice = answer?.choice;
      if (choice === undefined || !(choice in question.options)) throw new DecisionUnavailableError('local-model', `bad choice for ${name}`);
      answers[name] = { choice };
    } else {
      const score = answer?.score;
      const valid = score !== undefined && Number.isInteger(score) && score >= 0 && score < question.levels.length;
      if (!valid) throw new DecisionUnavailableError('local-model', `bad score for ${name}`);
      answers[name] = { score };
    }
  }
  return answers;
}

/** Room for a model that writes a little before the JSON. At 300 a real model was cut off mid-answer in 2 of 8 tries. */
export const DECISION_MAX_TOKENS = 1000;

export function createLocalModelDecisionAdapter(models: TieredModels): DecisionPort {
  return {
    id: 'local-model',
    async decide(request, signal) {
      try {
        const completion = await models.complete(buildPrompt(request.state, request.questions), { tier: 'low', json: true, temperature: 0, maxTokens: DECISION_MAX_TOKENS, signal });
        return { provider: 'local-model', answers: parseAnswers(completion.text, request.questions), ...(completion.usage ? { usage: completion.usage } : {}) };
      } catch (error) {
        if (error instanceof DecisionUnavailableError) throw error;
        throw new DecisionUnavailableError('local-model', error instanceof Error ? error.message : 'model call failed');
      }
    },
  };
}
