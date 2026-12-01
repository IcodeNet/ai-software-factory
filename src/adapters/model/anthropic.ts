import { z } from 'zod';
import { describeCallFailure, postJson, type FetchLike } from '../../lib/http';
import { ModelUnavailableError, type ModelPort } from '../../ports/model';

export interface AnthropicSettings {
  baseUrl: string;
  apiKey?: string;
  model: string;
  timeoutMs: number;
  fetchImpl?: FetchLike;
}

export const ANTHROPIC_DEFAULT_URL = 'https://api.anthropic.com';
export const ANTHROPIC_VERSION = '2023-06-01';

const messageSchema = z.looseObject({
  model: z.string().optional(),
  content: z.array(z.looseObject({ type: z.string(), text: z.string().optional() })),
  usage: z.looseObject({ input_tokens: z.number(), output_tokens: z.number() }).optional(),
});

/**
 * Anthropic Messages API (POST /v1/messages, x-api-key + anthropic-version). Hosted, paid.
 * It never sends `temperature`: newer models refuse the field with HTTP 400, and each refusal is logged by the host.
 */
export function createAnthropicAdapter(settings: AnthropicSettings): ModelPort {
  return {
    id: 'anthropic',
    async complete(prompt, options) {
      const apiKey = settings.apiKey;
      if (!apiKey) throw new ModelUnavailableError('anthropic', 'API key is not set');
      let raw: unknown;
      try {
        raw = await postJson({
          url: `${settings.baseUrl.replace(/\/+$/, '')}/v1/messages`,
          body: {
            model: settings.model,
            max_tokens: options.maxTokens ?? 1500,
            ...(options.system ? { system: options.system } : {}),
            messages: [{ role: 'user', content: prompt }],
          },
          headers: { 'x-api-key': apiKey, 'anthropic-version': ANTHROPIC_VERSION },
          timeoutMs: settings.timeoutMs,
          fetchImpl: settings.fetchImpl,
          signal: options.signal,
        });
      } catch (error) {
        const reason = describeCallFailure(error);
        throw new ModelUnavailableError('anthropic', reason);
      }
      const parsed = messageSchema.safeParse(raw);
      if (!parsed.success) throw new ModelUnavailableError('anthropic', 'response was not a message');
      const text = parsed.data.content
        .filter((block) => block.type === 'text')
        .map((block) => block.text ?? '')
        .join('');
      const usage = parsed.data.usage;
      return {
        text: text.trim(),
        provider: 'anthropic',
        model: parsed.data.model ?? settings.model,
        ...(usage ? { usage: { inputTokens: usage.input_tokens, outputTokens: usage.output_tokens } } : {}),
      };
    },
  };
}
