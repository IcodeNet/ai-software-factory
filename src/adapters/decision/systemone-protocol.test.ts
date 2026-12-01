import { afterEach, describe, expect, it } from 'vitest';
import { DecisionUnavailableError, type DecisionPort, type DecisionRequest } from '../../ports/decision';
import { startFakeServer, type FakeServer } from '../__mocks__/fake-server.mock';
import publishedFixture from './__fixtures__/published-openrouter-response.json';
import fixture from './__fixtures__/systemone-response.json';
import { createJevAdapter } from './jev';
import { createMicrosoftDecisionAdapter } from './microsoft-decision';

const REQUEST: DecisionRequest = {
  task: 'triage',
  state: { title: 'Checkout is down for all EU customers' },
  questions: {
    needs_code: { type: 'yesNo', instructions: 'Needs code?' },
    routing: { type: 'choice', instructions: 'Which tier?', options: { low: 'small', high: 'big', skip: 'none' } },
    severity: { type: 'score', instructions: 'How severe?', levels: ['Cosmetic', 'Minor', 'Major', 'Critical'] },
  },
};

const PUBLISHED_REQUEST: DecisionRequest = {
  task: 'triage',
  state: { message: 'My checkout page shows a blank screen after I click Pay.' },
  questions: {
    team: { type: 'choice', instructions: 'Which team?', options: { account: 'login', frontend: 'rendering', payments: 'checkout' } },
    urgent: { type: 'yesNo', instructions: 'Is it urgent?' },
    mood: { type: 'score', instructions: 'How angry?', levels: ['Calm', 'Frustrated', 'Very angry'] },
  },
};

interface Case {
  name: string;
  build: (baseUrl: string) => DecisionPort;
  expectedPath: string;
  expectedModel: string;
  expectedAuthHeader: [string, string];
}

const CASES: Case[] = [
  {
    name: 'jev',
    build: (baseUrl) => createJevAdapter({ url: `${baseUrl}/v1/systemone`, apiKey: 'test-key', model: 'typesafe/jev-1.13', timeoutMs: 2000 }),
    expectedPath: '/v1/systemone',
    expectedModel: 'typesafe/jev-1.13',
    expectedAuthHeader: ['authorization', 'Bearer test-key'],
  },
  {
    name: 'microsoft-decision (foundry, bearer)',
    build: (baseUrl) => createMicrosoftDecisionAdapter({ preset: 'foundry', baseUrl, model: 'my-deployment', auth: 'bearer', credential: 'entra-token', timeoutMs: 2000 }),
    expectedPath: '/providers/microsoft/v1/systemone',
    expectedModel: 'my-deployment',
    expectedAuthHeader: ['authorization', 'Bearer entra-token'],
  },
  {
    name: 'microsoft-decision (foundry, api-key)',
    build: (baseUrl) => createMicrosoftDecisionAdapter({ preset: 'foundry', baseUrl, model: 'my-deployment', auth: 'api-key', credential: 'foundry-key', timeoutMs: 2000 }),
    expectedPath: '/providers/microsoft/v1/systemone',
    expectedModel: 'my-deployment',
    expectedAuthHeader: ['api-key', 'foundry-key'],
  },
  {
    name: 'microsoft-decision (openrouter)',
    build: (baseUrl) => createMicrosoftDecisionAdapter({ preset: 'openrouter', baseUrl, auth: 'bearer', credential: 'router-key', timeoutMs: 2000 }),
    expectedPath: '/api/alpha/decisions',
    expectedModel: 'microsoft/microsoft-decision-1',
    expectedAuthHeader: ['authorization', 'Bearer router-key'],
  },
];

/** Every system-one decision adapter must pass this same contract against a local fake server. */
describe.each(CASES)('decision adapter contract: $name', ({ build, expectedPath, expectedModel, expectedAuthHeader }) => {
  let server: FakeServer | undefined;

  afterEach(async () => {
    await server?.close();
  });

  it('should send the documented wire shape when asked typed questions', async () => {
    server = await startFakeServer(200, fixture);

    await build(server.url).decide(REQUEST);

    expect(server.requests[0]).toMatchObject({
      method: 'POST',
      url: expectedPath,
      headers: { [expectedAuthHeader[0]]: expectedAuthHeader[1] },
      body: {
        model: expectedModel,
        state: { title: 'Checkout is down for all EU customers' },
        questions: {
          needs_code: { type: 'noul', instructions: 'Needs code?' },
          routing: { type: 'choice', instructions: 'Which tier?', criteria: { low: 'small', high: 'big', skip: 'none' } },
          severity: { type: 'score', instructions: 'How severe?', criteria: ['Cosmetic', 'Minor', 'Major', 'Critical'] },
        },
      },
    });
  });

  it('should map noul, choice and score answers and usage when the response matches the docs', async () => {
    server = await startFakeServer(200, fixture);

    const result = await build(server.url).decide(REQUEST);

    expect(result.answers).toEqual({
      needs_code: { probability: 0.91 },
      routing: { choice: 'high', probabilities: { low: 0.06, high: 0.9, skip: 0.04 } },
      severity: { score: 2.4, probabilities: { Cosmetic: 0.02, Minor: 0.08, Major: 0.38, Critical: 0.52 } },
    });
    expect(result.usage).toEqual({ inputTokens: 212, outputTokens: 0 });
  });

  it('should read the extra fields a published response carries when the host adds confidence, legend and cost', async () => {
    server = await startFakeServer(200, publishedFixture);

    const result = await build(server.url).decide(PUBLISHED_REQUEST);

    expect(result.answers).toEqual({
      team: { choice: 'payments', probabilities: { account: 0.0038, frontend: 0.2679, payments: 0.7283 } },
      urgent: { probability: 0.9933 },
      mood: { score: 1.99, probabilities: { Calm: 0.01, Frustrated: 0.01, 'Very angry': 0.98 } },
    });
    expect(result.usage).toEqual({ inputTokens: 75, outputTokens: 1 });
  });

  it('should throw DecisionUnavailableError when the chosen option was never offered', async () => {
    server = await startFakeServer(200, { answers: { ...fixture.answers, routing: { type: 'choice', choice: 'medium', probabilities: { medium: 1 } } } });

    await expect(build(server.url).decide(REQUEST)).rejects.toThrow(DecisionUnavailableError);
  });

  it('should throw DecisionUnavailableError when a question has no answer', async () => {
    server = await startFakeServer(200, { answers: { needs_code: fixture.answers.needs_code } });

    await expect(build(server.url).decide(REQUEST)).rejects.toThrow(DecisionUnavailableError);
  });

  it('should throw DecisionUnavailableError when the service returns 429', async () => {
    server = await startFakeServer(429, { error: 'rate limited' });

    await expect(build(server.url).decide(REQUEST)).rejects.toThrow(DecisionUnavailableError);
  });

  it('should throw DecisionUnavailableError when the answers have the wrong shape', async () => {
    server = await startFakeServer(200, { answers: { needs_code: { type: 'noul', noul: 7 } } });

    await expect(build(server.url).decide(REQUEST)).rejects.toThrow('response did not match the answers shape');
  });

  it('should not leak the response body when the service errors', async () => {
    server = await startFakeServer(500, 'secret upstream detail');

    await expect(build(server.url).decide(REQUEST)).rejects.not.toThrow('secret upstream detail');
  });
});

describe('microsoft-decision configuration', () => {
  it('should throw DecisionUnavailableError when no credential is configured', async () => {
    const adapter = createMicrosoftDecisionAdapter({ preset: 'foundry', baseUrl: 'http://127.0.0.1:9', model: 'd', auth: 'bearer', timeoutMs: 100 });

    await expect(adapter.decide(REQUEST)).rejects.toThrow('DECISION_API_KEY is not set');
  });

  it('should throw DecisionUnavailableError when the Foundry deployment name is missing', async () => {
    const adapter = createMicrosoftDecisionAdapter({ preset: 'foundry', baseUrl: 'http://127.0.0.1:9', auth: 'api-key', credential: 'k', timeoutMs: 100 });

    await expect(adapter.decide(REQUEST)).rejects.toThrow('DECISION_MODEL (deployment name) is not set');
  });
});
