import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createOpenAiCompatibleAdapter } from '../adapters/model/openai-compatible';
import { createApp } from '../gateway/app';
import { makeMockLogger } from '../logging/__mocks__/makeMockLogger.mock';
import { createGitSandbox, type GitSandbox } from './git-sandbox';
import { startModelServer, type StandInModelServer } from './model-server';
import { sendTicket } from './ticket-sender';

const SECRET = 'invented-stand-in-secret-0123456789abcdef';
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

describe('stand-in model server', () => {
  it('should answer the real openai-compatible adapter with the fixed reply', async () => {
    const server: StandInModelServer = await startModelServer('hello from the stand-in');
    cleanups.push(server.close);
    const adapter = createOpenAiCompatibleAdapter({ id: 'openai-compatible', baseUrl: server.url, model: 'stand-in', timeoutMs: 5000, requireKey: false });

    const result = await adapter.complete('say hi', { tier: 'low', temperature: 0, maxTokens: 20 });

    expect([result.text, server.requests()]).toEqual(['hello from the stand-in', 1]);
  });
});

describe('git sandbox', () => {
  it('should give a clone whose origin has main and a check that passes', () => {
    const sandbox: GitSandbox = createGitSandbox();
    cleanups.push(sandbox.remove);

    const branches = execFileSync('git', ['branch', '--list'], { cwd: sandbox.originPath, encoding: 'utf8' }).trim();
    const check = execFileSync('node', ['check.js'], { cwd: sandbox.repoPath, encoding: 'utf8' }).trim();

    expect([branches, check]).toEqual(['* main', 'check passed']);
  });

  it('should remove its whole folder when remove is called', () => {
    const sandbox = createGitSandbox();

    sandbox.remove();

    expect(fs.existsSync(sandbox.root)).toBe(false);
  });
});

describe('ticket sender', () => {
  async function startGateway(): Promise<string> {
    const submitted: string[] = [];
    const app = createApp({ logger: makeMockLogger(), webhookSecret: SECRET, bodyLimit: '256kb', isReady: () => true, submit: (item) => (submitted.push(item.id), 'accepted') });
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => (server.closeAllConnections(), server.close(() => resolve()))));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  it('should be accepted by a real gateway when signed with the shared secret', async () => {
    const result = await sendTicket(await startGateway(), SECRET, { key: 'DEMO-1', summary: 'Add a greeting' });

    expect(result.status).toBe(202);
  });

  it('should be refused with 401 when the signature is wrong', async () => {
    const result = await sendTicket(await startGateway(), SECRET, { key: 'DEMO-2', summary: 'Add a greeting' }, 'wrong');

    expect(result.status).toBe(401);
  });
});
