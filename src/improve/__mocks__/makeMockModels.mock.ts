import type { CompletionOptions, TieredModels } from '../../ports/model';

/** A reply per call, in order: text to return, an Error to throw, or 'hang' for a call that never settles. */
export type MockReply = string | Error | 'hang';

/** A model that answers from a script and records each prompt and its options. */
export function makeMockModels(replies: readonly MockReply[]): { models: TieredModels; prompts: string[]; options: CompletionOptions[] } {
  const prompts: string[] = [];
  const options: CompletionOptions[] = [];
  const models: TieredModels = {
    complete(prompt, callOptions) {
      const reply = replies[prompts.length] ?? '{"code":"UNCLASSIFIED"}';
      prompts.push(prompt);
      options.push(callOptions);
      if (reply === 'hang') return new Promise(() => undefined);
      if (reply instanceof Error) return Promise.reject(reply);
      return Promise.resolve({ text: reply, provider: 'mock', model: 'mock' });
    },
  };
  return { models, prompts, options };
}
