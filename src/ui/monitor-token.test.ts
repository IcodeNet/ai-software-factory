import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { makeMockCliContext } from '../cli/__mocks__/makeMockCliContext.mock';
import { createApp } from '../gateway/app';
import { makeMockLogger } from '../logging/__mocks__/makeMockLogger.mock';
import type { RunEventReader } from '../ports/run-event';
import { createUiApp, UI_TOKEN_HEADER } from './server';

/**
 * The Monitor's Fix line is only good if following it makes the Monitor work. These tests start a real gateway app and
 * the real UI app, each on a real port, and follow the Fix line the way a person would.
 */

const UI_TOKEN = 'b'.repeat(64);
const GATEWAY_TOKEN = 'invented-gateway-read-token-0123456789';
const OTHER_TOKEN = 'invented-other-random-token-9876543210';
const closers: Array<() => Promise<void>> = [];

const EMPTY_READER: RunEventReader = {
  since: () => [],
  listRuns: () => [{ runId: 'ticket-to-pr:T-1:abcd1234', workflow: 'ticket-to-pr', status: 'succeeded', startedAt: '2026-10-24T09:00:00.000Z', lastEventAt: '2026-10-24T09:00:01.000Z', eventCount: 4 }],
  getRun: () => undefined,
  subscribe: () => () => undefined,
};

async function listen(app: http.RequestListener): Promise<number> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  closers.push(
    () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  return (server.address() as AddressInfo).port;
}

async function startGateway(): Promise<number> {
  return listen(createApp({ logger: makeMockLogger(), webhookSecret: 'chaos-secret-0123456789', bodyLimit: '1kb', isReady: () => true, submit: () => 'accepted', events: { reader: EMPTY_READER, readToken: GATEWAY_TOKEN } }));
}

/** The UI only answers a Host header that names its own port, so the port is chosen first and then handed to the app. */
async function startUi(gatewayPort: number, env: NodeJS.ProcessEnv): Promise<number> {
  const distDir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'monitor-token-'));
  const context = makeMockCliContext({ env });
  const probe = http.createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const port = (probe.address() as AddressInfo).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  const server = http.createServer(createUiApp({ port, token: UI_TOKEN, context, gatewayUrl: `http://127.0.0.1:${gatewayPort}`, distDir }));
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  closers.push(
    () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  return port;
}

async function monitorRuns(uiPort: number): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`http://127.0.0.1:${uiPort}/api/monitor/runs`, { headers: { [UI_TOKEN_HEADER]: UI_TOKEN } });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

describe('when the ui and the gateway hold the same EVENTS_READ_TOKEN', () => {
  it('should list the runs the gateway has', async () => {
    const ui = await startUi(await startGateway(), { EVENTS_READ_TOKEN: GATEWAY_TOKEN });

    const result = await monitorRuns(ui);

    expect([result.status, JSON.stringify(result.body)]).toEqual([200, expect.stringContaining('ticket-to-pr:T-1:abcd1234')]);
  });
});

describe('when the ui holds a different EVENTS_READ_TOKEN from the gateway', () => {
  it('should answer 401 and tell the person both sides need the same value', async () => {
    const ui = await startUi(await startGateway(), { EVENTS_READ_TOKEN: OTHER_TOKEN });

    const result = await monitorRuns(ui);

    expect(result.status).toBe(401);
    expect(String(result.body.fix)).toContain('SAME EVENTS_READ_TOKEN');
  });

  it('should show neither token in the answer', async () => {
    const ui = await startUi(await startGateway(), { EVENTS_READ_TOKEN: OTHER_TOKEN });

    const result = await monitorRuns(ui);

    expect(JSON.stringify(result.body).includes(OTHER_TOKEN) || JSON.stringify(result.body).includes(GATEWAY_TOKEN)).toBe(false);
  });
});

describe('when the ui has no EVENTS_READ_TOKEN', () => {
  it('should answer 503 with a Fix line that says to export the same value in both shells', async () => {
    const ui = await startUi(await startGateway(), {});

    const result = await monitorRuns(ui);

    expect(result.status).toBe(503);
    expect(String(result.body.fix)).toContain('paste this same line in the shell that starts the gateway and in the shell that starts the ui');
  });
});

describe('following the Fix line', () => {
  it('should make the monitor work when the value is exported on both sides', async () => {
    const value = 'invented-made-once-token-abcdef0123456789';
    const gatewayPort = await listen(createApp({ logger: makeMockLogger(), webhookSecret: 'chaos-secret-0123456789', bodyLimit: '1kb', isReady: () => true, submit: () => 'accepted', events: { reader: EMPTY_READER, readToken: value } }));
    const ui = await startUi(gatewayPort, { EVENTS_READ_TOKEN: value });

    const result = await monitorRuns(ui);

    expect(result.status).toBe(200);
  });
});
