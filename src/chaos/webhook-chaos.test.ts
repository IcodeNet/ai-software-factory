import http from 'node:http';
import net from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp, WEBHOOK_PATH } from '../gateway/app';
import { makeMockLogger } from '../logging/__mocks__/makeMockLogger.mock';

/**
 * Chaos: malformed, oversized and abusive requests over a real socket. Every one must get a plain answer, queue
 * nothing, and leave the server able to answer the next request.
 */

const SECRET = 'chaos-secret-0123456789';
const HEADERS = { 'content-type': 'application/json', 'x-factory-token': SECRET };
const submit = vi.fn(() => 'accepted' as const);
let server: http.Server;
let base: string;
let port: number;

beforeAll(async () => {
  server = http.createServer(createApp({ logger: makeMockLogger(), webhookSecret: SECRET, bodyLimit: '1kb', isReady: () => true, submit }));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as { port: number }).port;
  base = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function send(path: string, init: RequestInit): Promise<{ status: number; text: string }> {
  const response = await fetch(`${base}${path}`, { signal: AbortSignal.timeout(5000), ...init });
  return { status: response.status, text: await response.text() };
}

describe('when a bad request reaches the webhook route', () => {
  it.each([
    ['has no signature', { method: 'POST' }, 401],
    ['holds invalid JSON', { method: 'POST', headers: HEADERS, body: '{"issue":' }, 400],
    ['holds JSON of the wrong shape', { method: 'POST', headers: HEADERS, body: '{"x":1}' }, 400],
    ['is larger than the body limit', { method: 'POST', headers: HEADERS, body: JSON.stringify({ pad: 'a'.repeat(5000) }) }, 413],
  ] as const)('should answer with a plain error status and queue nothing when the request %s', async (_name, init, status) => {
    const before = submit.mock.calls.length;

    const response = await send(WEBHOOK_PATH, init);

    expect([response.status, submit.mock.calls.length - before]).toEqual([status, 0]);
  });

  it.each([
    ['uses the wrong method', WEBHOOK_PATH, { method: 'GET' }],
    ['has a double slash in the path', '//webhooks//jira-or-ado', { method: 'POST', headers: HEADERS, body: '{}' }],
    ['names an unknown source', '/sources/nope', { method: 'POST', headers: HEADERS, body: '{}' }],
    ['holds encoded junk in the path', '/%00%ff%2e%2e/', { method: 'GET' }],
  ] as const)('should answer 404 not found when the request %s', async (_name, path, init) => {
    const response = await send(path, init);

    expect([response.status, response.text]).toEqual([404, '{"error":"not found"}']);
  });

  it('should never show a stack trace or a parser message in any error body', async () => {
    const bodies = await Promise.all([send(WEBHOOK_PATH, { method: 'POST', headers: HEADERS, body: '{"issue":' }), send(WEBHOOK_PATH, { method: 'POST', headers: HEADERS, body: '{"x":1}' })]);

    expect(bodies.some((response) => /Unexpected token|SyntaxError|    at /.test(response.text))).toBe(false);
  });
});

describe('when the server is under abuse', () => {
  it('should keep answering the health check while 300 half-open connections are held', async () => {
    const sockets = Array.from({ length: 300 }, () => {
      const socket = net.connect(port, '127.0.0.1');
      socket.on('error', () => undefined);
      socket.write(`POST ${WEBHOOK_PATH} HTTP/1.1\r\nHost: x\r\nContent-Length: 500\r\n\r\n{`);
      return socket;
    });
    await new Promise((resolve) => setTimeout(resolve, 300));

    const response = await send('/healthz', { method: 'GET' });
    sockets.forEach((socket) => socket.destroy());

    expect([response.status, response.text]).toEqual([200, '{"status":"ok"}']);
  });

  it('should answer all 1000 cheap requests when they arrive at once', async () => {
    const statuses = await Promise.all(Array.from({ length: 1000 }, () => send('/healthz', { method: 'GET' }).then((response) => response.status)));

    expect(statuses.filter((status) => status !== 200)).toEqual([]);
  });

  it('should queue nothing from all of the above', () => {
    expect(submit).not.toHaveBeenCalled();
  });
});
