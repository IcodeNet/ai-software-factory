import { afterEach, describe, expect, it } from 'vitest';
import { ModelUnavailableError, type ModelPort } from '../../ports/model';
import { startFakeServer, type FakeServer } from '../__mocks__/fake-server.mock';
import { createAnthropicAdapter } from './anthropic';
import { createOpenAiCompatibleAdapter } from './openai-compatible';

interface Case {
  name: string;
  build: (baseUrl: string) => ModelPort;
  success: unknown;
  expectedPath: string;
  expectedHeader: [string, string];
}

const CASES: Case[] = [
  {
    name: 'openai-compatible',
    build: (baseUrl) => createOpenAiCompatibleAdapter({ id: 'openai-compatible', baseUrl: `${baseUrl}/v1`, apiKey: 'k', model: 'm', timeoutMs: 2000, requireKey: true }),
    success: { model: 'm', choices: [{ message: { content: '  hello  ' } }], usage: { prompt_tokens: 12, completion_tokens: 3 } },
    expectedPath: '/v1/chat/completions',
    expectedHeader: ['authorization', 'Bearer k'],
  },
  {
    name: 'anthropic',
    build: (baseUrl) => createAnthropicAdapter({ baseUrl, apiKey: 'k', model: 'm', timeoutMs: 2000 }),
    success: { model: 'm', content: [{ type: 'text', text: '  hello  ' }], usage: { input_tokens: 12, output_tokens: 3 } },
    expectedPath: '/v1/messages',
    expectedHeader: ['x-api-key', 'k'],
  },
];

/** Every model adapter must pass this contract: same text and usage out, typed error on failure, no body leak. */
describe.each(CASES)('model adapter contract: $name', ({ build, success, expectedPath, expectedHeader }) => {
  let server: FakeServer | undefined;

  afterEach(async () => {
    await server?.close();
  });

  it('should return trimmed text and usage when the endpoint answers', async () => {
    server = await startFakeServer(200, success);

    const completion = await build(server.url).complete('hi', { tier: 'low' });

    expect(completion).toMatchObject({ text: 'hello', model: 'm', usage: { inputTokens: 12, outputTokens: 3 } });
    expect(server.requests[0]).toMatchObject({ url: expectedPath, headers: { [expectedHeader[0]]: expectedHeader[1] } });
  });

  it('should throw ModelUnavailableError without the body when the endpoint fails', async () => {
    server = await startFakeServer(500, 'secret upstream detail');

    await expect(build(server.url).complete('hi', { tier: 'low' })).rejects.toThrow(ModelUnavailableError);
    await expect(build(server.url).complete('hi', { tier: 'low' })).rejects.not.toThrow('secret upstream detail');
  });

  it('should throw ModelUnavailableError when the response has the wrong shape', async () => {
    server = await startFakeServer(200, { nope: true });

    await expect(build(server.url).complete('hi', { tier: 'low' })).rejects.toThrow(ModelUnavailableError);
  });
});

describe('openai-compatible as an Ollama preset', () => {
  it('should send no Authorization header when no key is configured', async () => {
    const server = await startFakeServer(200, { choices: [{ message: { content: 'ok' } }] });
    const adapter = createOpenAiCompatibleAdapter({ id: 'ollama', baseUrl: `${server.url}/v1`, model: 'qwen2.5-coder:1.5b-instruct', timeoutMs: 2000, requireKey: false });

    await adapter.complete('hi', { tier: 'low' });
    await server.close();

    expect(server.requests[0]?.headers.authorization).toBeUndefined();
  });
});
