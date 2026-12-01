import type { ModelPort } from '../../ports/model';

/**
 * Offline stand-in used by the sample runs and tests. It returns a fixed lesson JSON for distillation prompts
 * and echoes a short acknowledgement otherwise, so the pipeline can run with no model at all.
 */
export function createFakeModelAdapter(): ModelPort {
  return {
    id: 'fake',
    async complete(prompt, options) {
      const wantsLesson = prompt.includes('"failureReason"');
      const text = wantsLesson
        ? JSON.stringify({ failureReason: 'A test expected behaviour the code did not have yet', remedy: 'Run the failing test locally and change only the code it names' })
        : options.json
          ? '{}'
          : 'ok';
      return { text, provider: 'fake', model: 'fake', usage: { inputTokens: Math.ceil(prompt.length / 4), outputTokens: Math.ceil(text.length / 4) } };
    },
  };
}
