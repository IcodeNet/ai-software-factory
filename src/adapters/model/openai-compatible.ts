import { z } from 'zod';
import { bearer, describeCallFailure, withTemperatureFallback, postJson, type FetchLike } from '../../lib/http';
import { ModelUnavailableError, type ModelPort } from '../../ports/model';

export interface OpenAiCompatibleSettings {
  /** Adapter id reported in logs and usage: openai-compatible, ollama or litellm. */
  id: string;
  baseUrl: string;
  apiKey?: string;
  model: string;
  timeoutMs: number;
  requireKey: boolean;
  fetchImpl?: FetchLike;
}

const completionSchema = z.looseObject({
  model: z.string().optional(),
  choices: z.array(z.looseObject({ message: z.looseObject({ content: z.string().nullable() }) })).min(1),
  usage: z.looseObject({ prompt_tokens: z.number(), completion_tokens: z.number() }).optional(),
});

/**
 * POST <baseUrl>/chat/completions. Works for OpenAI, Azure OpenAI v1 endpoints, vLLM, LiteLLM proxy, DeepInfra
 * and Ollama (http://localhost:11434/v1, no key). Only the Ollama path has been run locally.
 */
export function createOpenAiCompatibleAdapter(settings: OpenAiCompatibleSettings): ModelPort {
  let sendTemperature = true;
  return {
    id: settings.id,
    async complete(prompt, options) {
      if (settings.requireKey && !settings.apiKey) throw new ModelUnavailableError(settings.id, 'API key is not set');
      const messages = [...(options.system ? [{ role: 'system', content: options.system }] : []), { role: 'user', content: prompt }];
      const url = `${settings.baseUrl.replace(/\/+$/, '')}/chat/completions`;
      let raw: unknown;
      try {
        const attempt = await withTemperatureFallback(sendTemperature, (includeTemperature) =>
          postJson({
            url,
            body: {
              model: settings.model,
              messages,
              ...(includeTemperature ? { temperature: options.temperature ?? 0.2 } : {}),
              max_tokens: options.maxTokens ?? 1500,
              ...(options.json ? { response_format: { type: 'json_object' } } : {}),
            },
            headers: bearer(settings.apiKey),
            timeoutMs: settings.timeoutMs,
            fetchImpl: settings.fetchImpl,
            signal: options.signal,
          }),
        );
        sendTemperature = attempt.sendTemperature;
        raw = attempt.value;
      } catch (error) {
        const reason = describeCallFailure(error);
        throw new ModelUnavailableError(settings.id, reason);
      }
      const parsed = completionSchema.safeParse(raw);
      if (!parsed.success) throw new ModelUnavailableError(settings.id, 'response was not a chat completion');
      const usage = parsed.data.usage;
      return {
        text: (parsed.data.choices[0]?.message.content ?? '').trim(),
        provider: settings.id,
        model: parsed.data.model ?? settings.model,
        ...(usage ? { usage: { inputTokens: usage.prompt_tokens, outputTokens: usage.completion_tokens } } : {}),
      };
    },
  };
}

export const OLLAMA_DEFAULT_URL = 'http://localhost:11434/v1';
export const LITELLM_DEFAULT_URL = 'http://localhost:4000/v1';
