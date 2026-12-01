import { afterEach, describe, expect, it } from 'vitest';
import { createAnthropicAdapter } from '../adapters/model/anthropic';
import { createOpenAiCompatibleAdapter } from '../adapters/model/openai-compatible';
import { startChaosServer, type ChaosServer, type ServerFault } from './chaos-server';

/**
 * Chaos: a model server that misbehaves in every way a real one can, reached over a real socket. For each fault the
 * adapter must fail quickly with one plain sentence, never a parser message, and never show the key.
 */

const KEY = 'sk-invented-chaos-marker-0123456789';
const TIMEOUT_MS = 600;
const open: ChaosServer[] = [];

afterEach(async () => {
  await Promise.all(open.splice(0).map((server) => server.close()));
});

async function messageFor(fault: ServerFault, provider: 'openai' | 'anthropic'): Promise<string> {
  const server = await startChaosServer(fault);
  open.push(server);
  const adapter =
    provider === 'openai'
      ? createOpenAiCompatibleAdapter({ id: 'openai-compatible', baseUrl: server.url, apiKey: KEY, model: 'm', timeoutMs: TIMEOUT_MS, requireKey: true })
      : createAnthropicAdapter({ baseUrl: server.url, apiKey: KEY, model: 'm', timeoutMs: TIMEOUT_MS });
  const error = await adapter.complete('hi', { tier: 'low' }).catch((caught: unknown) => caught);
  return (error as Error).message;
}

const EXPECTED: Array<[ServerFault, string]> = [
  ['unauthorized', 'HTTP 401'],
  ['forbidden', 'HTTP 403'],
  ['not-found', 'HTTP 404'],
  ['server-error', 'HTTP 500'],
  ['too-many', 'HTTP 429'],
  ['html', 'the reply was not JSON (the address may point at a web page)'],
  ['truncated-json', 'the reply was not JSON (the address may point at a web page)'],
  ['empty-body', 'the reply was not JSON (the address may point at a web page)'],
  ['reset', 'could not connect (check the address and that the server is running)'],
  ['silent', 'no complete answer before the time limit'],
  ['stall-body', 'no complete answer before the time limit'],
];

describe.each(['openai', 'anthropic'] as const)('when the %s model server misbehaves', (provider) => {
  it.each(EXPECTED)('should end with one plain sentence when the fault is %s', async (fault, sentence) => {
    expect(await messageFor(fault, provider)).toMatch(new RegExp(`unavailable: ${sentence.replace(/[()]/g, '\\$&')}$`));
  });

  it.each(['wrong-shape', 'no-choices'] as const)('should say the reply was not the expected kind when the fault is %s', async (fault) => {
    expect(await messageFor(fault, provider)).toMatch(/unavailable: response was not a (chat completion|message)$/);
  });

  it.each(['html', 'truncated-json', 'empty-body', 'reset', 'silent', 'stall-body'] as const)('should never show a parser message or the key when the fault is %s', async (fault) => {
    const message = await messageFor(fault, provider);

    expect(/Unexpected token|Unexpected end|Unterminated|SyntaxError|fetch failed|aborted due to|    at /.test(message) || message.includes(KEY)).toBe(false);
  });
});

describe('when nothing is listening on the model address', () => {
  it('should say it could not connect and show no key', async () => {
    const adapter = createOpenAiCompatibleAdapter({ id: 'openai-compatible', baseUrl: 'http://127.0.0.1:1', apiKey: KEY, model: 'm', timeoutMs: TIMEOUT_MS, requireKey: true });

    const error = await adapter.complete('hi', { tier: 'low' }).catch((caught: unknown) => caught);

    expect((error as Error).message).toBe('model provider openai-compatible unavailable: could not connect (check the address and that the server is running)');
  });
});

describe('the control for the key search', () => {
  it('should be able to find the key when the key is present in a string', () => {
    expect(`header ${KEY}`.includes(KEY)).toBe(true);
  });
});
