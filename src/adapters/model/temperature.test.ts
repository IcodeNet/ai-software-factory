import { describe, expect, it } from 'vitest';
import { createAnthropicAdapter } from './anthropic';
import { createOpenAiCompatibleAdapter } from './openai-compatible';

type Seen = { temperature?: number };

/** A host that refuses `temperature` with 400, like a model that has dropped the field. */
function makeRefusingHost() {
  const bodies: Seen[] = [];
  const fetchImpl = async (_url: string, init: RequestInit): Promise<Response> => {
    const body = JSON.parse(String(init.body)) as Seen;
    bodies.push(body);
    if (body.temperature !== undefined) return new Response('{"error":"temperature is deprecated"}', { status: 400 });
    return Response.json({ content: [{ type: 'text', text: 'pong' }], choices: [{ message: { content: 'pong' } }], model: 'm' });
  };
  return { bodies, fetchImpl };
}

describe('anthropic adapter temperature', () => {
  it('should never send a temperature field, even when the caller asks for one', async () => {
    const host = makeRefusingHost();
    const adapter = createAnthropicAdapter({ baseUrl: 'http://x', apiKey: 'k', model: 'm', timeoutMs: 1000, fetchImpl: host.fetchImpl as never });

    const reply = await adapter.complete('hi', { tier: 'low', maxTokens: 10, temperature: 0 });

    expect([reply.text, host.bodies.map((body) => body.temperature)]).toEqual(['pong', [undefined]]);
  });

  it('should make exactly one request per call so the host sees no refused request', async () => {
    const host = makeRefusingHost();
    const adapter = createAnthropicAdapter({ baseUrl: 'http://x', apiKey: 'k', model: 'm', timeoutMs: 1000, fetchImpl: host.fetchImpl as never });

    await adapter.complete('one', { tier: 'low', maxTokens: 10 });
    await adapter.complete('two', { tier: 'low', maxTokens: 10 });

    expect(host.bodies).toHaveLength(2);
  });
});

describe('openai-compatible adapter temperature', () => {
  const make = (fetchImpl: never) => createOpenAiCompatibleAdapter({ id: 'oa', baseUrl: 'http://x', apiKey: 'k', model: 'm', timeoutMs: 1000, requireKey: true, fetchImpl });

  it('should answer after the host refuses temperature by sending the call again without it', async () => {
    const host = makeRefusingHost();

    const reply = await make(host.fetchImpl as never).complete('hi', { tier: 'low', maxTokens: 10 });

    expect(reply.text).toBe('pong');
    expect(host.bodies.map((body) => body.temperature)).toEqual([0.2, undefined]);
  });

  it('should send no temperature on the next call once the host has refused it', async () => {
    const host = makeRefusingHost();
    const adapter = make(host.fetchImpl as never);

    await adapter.complete('one', { tier: 'low', maxTokens: 10 });
    await adapter.complete('two', { tier: 'low', maxTokens: 10 });

    expect(host.bodies.map((body) => body.temperature)).toEqual([0.2, undefined, undefined]);
  });
});
