import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeMockCliContext, MOCK_SECRET_VALUE } from '../cli/__mocks__/makeMockCliContext.mock';
import { makeMockDefinitionFile } from '../cli/__mocks__/makeMockDefinitionFile.mock';
import { bodyErrorMessage, createUiApp, isLoopbackUrl, makeToken, settingsView, UI_TOKEN_HEADER, type SettingsView } from './server';

const PORT = 4999;
const TOKEN = 'a'.repeat(64);
const HOST = `127.0.0.1:${PORT}`;
const GATEWAY = 'http://127.0.0.1:3000';
const READ_TOKEN = 'invented-read-token-0123456789';

function makeApp(overrides: { env?: NodeJS.ProcessEnv; fetchImpl?: typeof fetch; distDir?: string; gatewayUrl?: string } = {}) {
  const context = makeMockCliContext({ env: overrides.env ?? {} });
  const distDir = overrides.distDir ?? fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'factory-ui-dist-'));
  return createUiApp({ port: PORT, token: TOKEN, context, gatewayUrl: overrides.gatewayUrl ?? GATEWAY, distDir, ...(overrides.fetchImpl === undefined ? {} : { fetchImpl: overrides.fetchImpl }) });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('makeToken', () => {
  it('should return 64 hex characters when called', () => {
    expect(makeToken()).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('isLoopbackUrl', () => {
  it('should accept the local address when the URL points at this machine', () => {
    expect(isLoopbackUrl('http://127.0.0.1:3000')).toBe(true);
  });

  it('should refuse the URL when the host is another machine', () => {
    expect(isLoopbackUrl('http://example.com:3000')).toBe(false);
  });
});

describe('api guard', () => {
  it('should answer 401 when the token header is missing', async () => {
    const response = await request(makeApp()).get('/api/settings').set('Host', HOST);

    expect(response.status).toBe(401);
  });

  it('should answer 401 when the token header is wrong', async () => {
    const response = await request(makeApp()).get('/api/settings').set('Host', HOST).set(UI_TOKEN_HEADER, 'b'.repeat(64));

    expect(response.status).toBe(401);
  });

  it('should answer 403 when the Host is not this machine', async () => {
    const response = await request(makeApp()).get('/api/settings').set('Host', 'evil.example.com').set(UI_TOKEN_HEADER, TOKEN);

    expect(response.status).toBe(403);
  });

  it('should answer 200 when the token and Host are right', async () => {
    const response = await request(makeApp()).get('/api/settings').set('Host', HOST).set(UI_TOKEN_HEADER, TOKEN);

    expect(response.status).toBe(200);
  });

  it('should show a URL setting without its password when the password holds an @', async () => {
    const response = await request(makeApp({ env: { DECISION_URL: 'https://acme-user:p@ss@decide.acme-widgets.example/v1' } })).get('/api/settings').set('Host', HOST).set(UI_TOKEN_HEADER, TOKEN);

    const decision = (response.body as SettingsView).groups.flatMap((group) => group.settings).find((setting) => setting.key === 'DECISION_URL');
    expect(decision?.value).toBe('https://***@decide.acme-widgets.example/v1');
  });

  it('should show a URL setting with its query and fragment hidden when it has them', async () => {
    const response = await request(makeApp({ env: { DECISION_URL: 'https://decide.acme-widgets.example/v1?token=planted-marker#part' } })).get('/api/settings').set('Host', HOST).set(UI_TOKEN_HEADER, TOKEN);

    const decision = (response.body as SettingsView).groups.flatMap((group) => group.settings).find((setting) => setting.key === 'DECISION_URL');
    expect(decision?.value).toBe('https://decide.acme-widgets.example/v1?***#***');
  });

  it('should answer 403 when a write has no Origin', async () => {
    const response = await request(makeApp()).post('/api/settings').set('Host', HOST).set(UI_TOKEN_HEADER, TOKEN).send({ key: 'LOG_LEVEL', value: 'warn' });

    expect(response.status).toBe(403);
  });

  it('should answer 403 when a write comes from another origin', async () => {
    const response = await request(makeApp()).post('/api/settings').set('Host', HOST).set('Origin', 'http://evil.example.com').set(UI_TOKEN_HEADER, TOKEN).send({ key: 'LOG_LEVEL', value: 'warn' });

    expect(response.status).toBe(403);
  });

  it('should set no-store caching when the API answers', async () => {
    const response = await request(makeApp()).get('/api/settings').set('Host', HOST).set(UI_TOKEN_HEADER, TOKEN);

    expect(response.headers['cache-control']).toBe('no-store');
  });
});

describe('settings', () => {
  it('should save a non-secret value when the write comes from the page', async () => {
    const response = await request(makeApp()).post('/api/settings').set('Host', HOST).set('Origin', `http://${HOST}`).set(UI_TOKEN_HEADER, TOKEN).send({ key: 'LOG_LEVEL', value: 'warn' });

    expect(response.status).toBe(200);
  });

  it('should refuse to save a secret when the key is a secret setting', async () => {
    const response = await request(makeApp()).post('/api/settings').set('Host', HOST).set('Origin', `http://${HOST}`).set(UI_TOKEN_HEADER, TOKEN).send({ key: 'WEBHOOK_SECRET', value: MOCK_SECRET_VALUE });

    expect(response.status).toBe(400);
  });

  it('should answer 400 when the body has an extra field', async () => {
    const response = await request(makeApp()).post('/api/settings').set('Host', HOST).set('Origin', `http://${HOST}`).set(UI_TOKEN_HEADER, TOKEN).send({ key: 'LOG_LEVEL', value: 'warn', extra: 'x' });

    expect(response.status).toBe(400);
  });

  it('should never return a secret value when the secret is set in the shell', async () => {
    const response = await request(makeApp({ env: { WEBHOOK_SECRET: MOCK_SECRET_VALUE } })).get('/api/settings').set('Host', HOST).set(UI_TOKEN_HEADER, TOKEN);

    expect(response.text).not.toContain(MOCK_SECRET_VALUE);
  });

  it('should answer 400 when the key to remove is not a setting name', async () => {
    const response = await request(makeApp()).delete('/api/settings/not-a-key').set('Host', HOST).set('Origin', `http://${HOST}`).set(UI_TOKEN_HEADER, TOKEN);

    expect(response.status).toBe(400);
  });
});

describe('settingsView', () => {
  it('should mark each value with where it comes from when the shell, .env and the definition all set some', () => {
    const context = makeMockCliContext({ env: { FACTORY_DEFINITION: 'factory.json', LOG_LEVEL: 'warn' } });
    makeMockDefinitionFile(context.cwd);
    fs.writeFileSync(context.envFile, 'PORT=4242\n');
    const rows = settingsView(context).groups.flatMap((group) => group.settings);
    const sourceOf = (key: string) => rows.find((row) => row.key === key)?.source;

    expect([sourceOf('LOG_LEVEL'), sourceOf('PORT'), sourceOf('CHANGE_RISK_MODE'), sourceOf('REVIEW_PANEL')]).toEqual(['shell', 'file', 'definition', 'default']);
  });

  it('should mark a variable as shell-set while its source stays the definition when the shell exports it empty', () => {
    const context = makeMockCliContext({ env: { FACTORY_DEFINITION: 'factory.json', CHANGE_RISK_MODE: '' } });
    makeMockDefinitionFile(context.cwd);
    fs.writeFileSync(context.envFile, 'CHANGE_RISK_MODE=hold\n');
    const row = settingsView(context).groups.flatMap((group) => group.settings).find((setting) => setting.key === 'CHANGE_RISK_MODE');

    expect(row).toMatchObject({ value: 'note', source: 'definition', shellSet: true });
  });

  it('should not mark a variable as shell-set when only the settings file sets it', () => {
    const context = makeMockCliContext({ env: {} });
    fs.writeFileSync(context.envFile, 'PORT=4242\n');
    const row = settingsView(context).groups.flatMap((group) => group.settings).find((setting) => setting.key === 'PORT');

    expect(row).toMatchObject({ source: 'file', shellSet: false });
  });

  it('should describe the definition and say which of its keys the shell wins when it is valid', () => {
    const context = makeMockCliContext({ env: { FACTORY_DEFINITION: 'factory.json', CHANGE_RISK_MODE: 'hold' } });
    const file = makeMockDefinitionFile(context.cwd, '{"schemaVersion":1,"name":"acme-widgets","description":"Acme Widgets factory","limits":{"changeRisk":"note"}}');

    expect(settingsView(context).definition).toEqual({ path: file, valid: true, name: 'acme-widgets', description: 'Acme Widgets factory', problems: [], keys: ['CHANGE_RISK_MODE'], overridden: [{ key: 'CHANGE_RISK_MODE', by: 'shell' }], plan: null });
  });

  it('should give the plan stage values when the definition switches it on', () => {
    const context = makeMockCliContext({ env: { FACTORY_DEFINITION: 'factory.json' } });
    makeMockDefinitionFile(context.cwd, '{"schemaVersion":1,"name":"acme-widgets","workflows":{"ticketToPr":{"plan":{"enabled":true,"maxRevisions":2,"gate":{"expiryHours":48}}}}}');

    expect(settingsView(context).definition?.plan).toEqual({ maxAttempts: 1, maxRevisions: 2, expiryHours: 48 });
  });

  it('should list each problem with the validate Fix when the definition is invalid', () => {
    const context = makeMockCliContext({ env: { FACTORY_DEFINITION: 'factory.json' } });
    const file = makeMockDefinitionFile(context.cwd, '{"schemaVersion":1,"name":"acme-widgets","extra":1}');

    expect(settingsView(context).definition?.problems).toEqual([{ message: `FACTORY_DEFINITION (${file}): (root): Unrecognized key: "extra"`, fix: `npm run factory -- definition validate --file '${file}'   # lists each field to change` }]);
  });

  it('should have no definition when FACTORY_DEFINITION is blank', () => {
    expect(settingsView(makeMockCliContext({ env: { FACTORY_DEFINITION: '' } })).definition).toBeNull();
  });
});

describe('monitor', () => {
  it('should answer 503 with a Fix line when EVENTS_READ_TOKEN is not set', async () => {
    const response = await request(makeApp()).get('/api/monitor/runs').set('Host', HOST).set(UI_TOKEN_HEADER, TOKEN);

    expect(response.status).toBe(503);
    expect(response.body.fix).toContain('EVENTS_READ_TOKEN');
  });

  it('should pass the gateway answer through when the token is set', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(JSON.stringify([{ runId: 'run-1' }]), { status: 200 }));

    const response = await request(makeApp({ env: { EVENTS_READ_TOKEN: READ_TOKEN }, fetchImpl })).get('/api/monitor/runs').set('Host', HOST).set(UI_TOKEN_HEADER, TOKEN);

    expect(response.body).toEqual([{ runId: 'run-1' }]);
  });

  it('should read EVENTS_READ_TOKEN from the .env settings file when the shell does not have it', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(JSON.stringify([{ runId: 'run-1' }]), { status: 200 }));
    const dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'factory-ui-monitor-'));
    fs.writeFileSync(path.join(dir, '.env'), `EVENTS_READ_TOKEN=${READ_TOKEN}\n`);
    const distDir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'factory-ui-dist-'));
    const app = createUiApp({ port: PORT, token: TOKEN, context: { ...makeMockCliContext({ env: {}, cwd: dir }), envFile: path.join(dir, '.env') }, gatewayUrl: GATEWAY, distDir, fetchImpl });

    const response = await request(app).get('/api/monitor/runs').set('Host', HOST).set(UI_TOKEN_HEADER, TOKEN);

    expect(response.body).toEqual([{ runId: 'run-1' }]);
  });

  it('should send the read token to the gateway and not to the browser when the token is set', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response('[]', { status: 200 }));

    const response = await request(makeApp({ env: { EVENTS_READ_TOKEN: READ_TOKEN }, fetchImpl })).get('/api/monitor/runs').set('Host', HOST).set(UI_TOKEN_HEADER, TOKEN);

    expect(JSON.stringify(fetchImpl.mock.calls[0]?.[1]?.headers)).toContain(READ_TOKEN);
    expect(JSON.stringify(response.headers) + response.text).not.toContain(READ_TOKEN);
  });

  it('should answer 502 with a Fix line when the gateway does not answer', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      throw new Error('connect refused');
    });

    const response = await request(makeApp({ env: { EVENTS_READ_TOKEN: READ_TOKEN }, fetchImpl })).get('/api/monitor/runs').set('Host', HOST).set(UI_TOKEN_HEADER, TOKEN);

    expect(response.status).toBe(502);
    expect(response.body.fix).toBe('npm run factory -- config check   # the gateway will not start until this passes; then: npm run dev   (or set GATEWAY_URL to where it listens)');
  });

  it('should leave the user and password out of the 502 error when GATEWAY_URL holds them', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      throw new Error('connect refused');
    });

    const response = await request(makeApp({ env: { EVENTS_READ_TOKEN: READ_TOKEN }, fetchImpl, gatewayUrl: 'http://acme-user:p@ss@127.0.0.1:3000' })).get('/api/monitor/runs').set('Host', HOST).set(UI_TOKEN_HEADER, TOKEN);

    expect(response.body.error).toBe('gateway at http://127.0.0.1:3000 did not answer');
  });

  it('should send the monitor request without the user name and password when GATEWAY_URL holds them', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } }));

    await request(makeApp({ env: { EVENTS_READ_TOKEN: READ_TOKEN }, fetchImpl, gatewayUrl: 'http://acme-user:planted-marker@127.0.0.1:3000/factory?token=planted-marker' })).get('/api/monitor/runs?limit=5').set('Host', HOST).set(UI_TOKEN_HEADER, TOKEN);

    expect(fetchImpl.mock.calls[0]?.[0]).toBe('http://127.0.0.1:3000/factory/runs?limit=5');
  });

  it('should answer 400 and skip the gateway when the run id has a slash', async () => {
    const fetchImpl = vi.fn<typeof fetch>();

    const response = await request(makeApp({ env: { EVENTS_READ_TOKEN: READ_TOKEN }, fetchImpl })).get('/api/monitor/runs/a%2Fb').set('Host', HOST).set(UI_TOKEN_HEADER, TOKEN);

    expect(response.status).toBe(400);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('should answer 400 and skip the gateway when Last-Event-ID is not a number', async () => {
    const fetchImpl = vi.fn<typeof fetch>();

    const response = await request(makeApp({ env: { EVENTS_READ_TOKEN: READ_TOKEN }, fetchImpl })).get('/api/monitor/events').set('Host', HOST).set(UI_TOKEN_HEADER, TOKEN).set('Last-Event-ID', 'abc');

    expect(response.status).toBe(400);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('static files', () => {
  it('should explain how to build the bundle when index.html is missing', async () => {
    const response = await request(makeApp()).get('/');

    expect(response.text).toContain('npm run build:ui');
  });

  it('should send a strict Content-Security-Policy when index.html is served', async () => {
    const distDir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'factory-ui-dist-'));
    fs.writeFileSync(path.join(distDir, 'index.html'), '<p>ok</p>');

    const response = await request(makeApp({ distDir })).get('/');

    expect(response.headers['content-security-policy']).toContain("default-src 'self'");
  });

  it('should answer 404 when the file is not on the list', async () => {
    const distDir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'factory-ui-dist-'));
    fs.writeFileSync(path.join(distDir, 'secret.txt'), 'x');

    const response = await request(makeApp({ distDir })).get('/secret.txt');

    expect(response.status).toBe(404);
  });
});

describe('GET /api/status', () => {
  it('should say the gateway is up when its health check answers 200', async () => {
    const fetchImpl = vi.fn(async () => new Response('ok', { status: 200 })) as unknown as typeof fetch;

    const response = await request(makeApp({ fetchImpl })).get('/api/status').set('Host', HOST).set(UI_TOKEN_HEADER, TOKEN);

    expect(response.body).toEqual({ gateway: 'up', gatewayUrl: GATEWAY });
  });

  it('should say the gateway is unhealthy when its health check answers 503', async () => {
    const fetchImpl = vi.fn(async () => new Response('no', { status: 503 })) as unknown as typeof fetch;

    const response = await request(makeApp({ fetchImpl })).get('/api/status').set('Host', HOST).set(UI_TOKEN_HEADER, TOKEN);

    expect(response.body).toEqual({ gateway: 'unhealthy', gatewayUrl: GATEWAY });
  });

  it('should say the gateway is down and still answer 200 when the gateway cannot be reached', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('connect ECONNREFUSED');
    }) as unknown as typeof fetch;

    const response = await request(makeApp({ fetchImpl })).get('/api/status').set('Host', HOST).set(UI_TOKEN_HEADER, TOKEN);

    expect([response.status, response.body]).toEqual([200, { gateway: 'down', gatewayUrl: GATEWAY }]);
  });

  it('should leave the user name, password and query out of the address when GATEWAY_URL holds them', async () => {
    const fetchImpl = vi.fn(async () => new Response('ok', { status: 200 })) as unknown as typeof fetch;

    const response = await request(makeApp({ fetchImpl, gatewayUrl: 'http://acme-user:planted-marker@127.0.0.1:3000/?token=planted-marker' })).get('/api/status').set('Host', HOST).set(UI_TOKEN_HEADER, TOKEN);

    expect(response.body).toEqual({ gateway: 'up', gatewayUrl: 'http://127.0.0.1:3000/' });
  });

  it('should probe the health route without the user name, password or query when GATEWAY_URL holds them', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response('ok', { status: 200 }));

    await request(makeApp({ fetchImpl, gatewayUrl: 'http://acme-user:planted-marker@127.0.0.1:3000/?token=planted-marker' })).get('/api/status').set('Host', HOST).set(UI_TOKEN_HEADER, TOKEN);

    expect(fetchImpl.mock.calls[0]?.[0]).toBe('http://127.0.0.1:3000/healthz');
  });

  it('should probe the health route under the path prefix when GATEWAY_URL has one', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response('ok', { status: 200 }));

    await request(makeApp({ fetchImpl, gatewayUrl: 'http://gateway.acme.example/factory/' })).get('/api/status').set('Host', HOST).set(UI_TOKEN_HEADER, TOKEN);

    expect(fetchImpl.mock.calls[0]?.[0]).toBe('http://gateway.acme.example/factory/healthz');
  });

  it('should refuse the request without the ui token', async () => {
    const response = await request(makeApp()).get('/api/status').set('Host', HOST);

    expect(response.status).toBe(401);
  });
});

describe('GET /api/cost/summary', () => {
  it('should pass the period and days query through to the gateway, and return its body', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ period: 'month', days: 30, buckets: [] }));

    const response = await request(makeApp({ env: { EVENTS_READ_TOKEN: READ_TOKEN }, fetchImpl })).get('/api/cost/summary?period=month&days=30').set('Host', HOST).set(UI_TOKEN_HEADER, TOKEN);

    expect(response.body).toEqual({ period: 'month', days: 30, buckets: [] });
    expect(fetchImpl.mock.calls[0]?.[0]).toBe(`${GATEWAY}/cost/summary?period=month&days=30`);
  });

  it('should send the read token as a Bearer header when it calls the gateway', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ period: 'day', days: 30, buckets: [] }));

    await request(makeApp({ env: { EVENTS_READ_TOKEN: READ_TOKEN }, fetchImpl })).get('/api/cost/summary').set('Host', HOST).set(UI_TOKEN_HEADER, TOKEN);

    const headers = fetchImpl.mock.calls[0]?.[1]?.headers as Record<string, string> | undefined;
    expect(headers?.authorization).toBe(`Bearer ${READ_TOKEN}`);
  });

  it('should answer 503 with a fix and skip the gateway when EVENTS_READ_TOKEN is not set', async () => {
    const fetchImpl = vi.fn<typeof fetch>();

    const response = await request(makeApp({ fetchImpl })).get('/api/cost/summary').set('Host', HOST).set(UI_TOKEN_HEADER, TOKEN);

    expect([response.status, response.body.error, fetchImpl.mock.calls.length]).toEqual([503, 'EVENTS_READ_TOKEN is not set in .env or the shell that started the ui, so the cost screen cannot read the gateway', 0]);
    expect(response.body.fix).toContain('EVENTS_READ_TOKEN');
  });

  it('should add the same-token fix when the gateway refuses the read token', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ error: 'invalid or missing read token' }, { status: 401 }));

    const response = await request(makeApp({ env: { EVENTS_READ_TOKEN: READ_TOKEN }, fetchImpl })).get('/api/cost/summary').set('Host', HOST).set(UI_TOKEN_HEADER, TOKEN);

    expect(response.status).toBe(401);
    expect(response.body.fix).toContain('the ui and the gateway must hold the SAME EVENTS_READ_TOKEN');
  });

  it('should answer 502 with a fix when the gateway cannot be reached', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('connect ECONNREFUSED');
    }) as unknown as typeof fetch;

    const response = await request(makeApp({ env: { EVENTS_READ_TOKEN: READ_TOKEN }, fetchImpl })).get('/api/cost/summary').set('Host', HOST).set(UI_TOKEN_HEADER, TOKEN);

    expect(response.status).toBe(502);
    expect(response.body.fix).toContain('npm run dev');
  });

  it('should refuse the request without the ui token', async () => {
    const response = await request(makeApp()).get('/api/cost/summary').set('Host', HOST);

    expect(response.status).toBe(401);
  });
});

describe('GET /api/pr-templates', () => {
  it('should return the gateway\'s template list', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ templates: ['compliance', 'standard'] }));

    const response = await request(makeApp({ env: { EVENTS_READ_TOKEN: READ_TOKEN }, fetchImpl })).get('/api/pr-templates').set('Host', HOST).set(UI_TOKEN_HEADER, TOKEN);

    expect(response.body).toEqual({ templates: ['compliance', 'standard'] });
  });

  it('should send the read token as a Bearer header when it calls the gateway', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ templates: [] }));

    await request(makeApp({ env: { EVENTS_READ_TOKEN: READ_TOKEN }, fetchImpl })).get('/api/pr-templates').set('Host', HOST).set(UI_TOKEN_HEADER, TOKEN);

    const headers = fetchImpl.mock.calls[0]?.[1]?.headers as Record<string, string> | undefined;
    expect([fetchImpl.mock.calls[0]?.[0], headers?.authorization]).toEqual([`${GATEWAY}/pr-templates`, `Bearer ${READ_TOKEN}`]);
  });

  it('should answer 503 with a fix and skip the gateway when EVENTS_READ_TOKEN is not set', async () => {
    const fetchImpl = vi.fn<typeof fetch>();

    const response = await request(makeApp({ fetchImpl })).get('/api/pr-templates').set('Host', HOST).set(UI_TOKEN_HEADER, TOKEN);

    expect([response.status, response.body.error, fetchImpl.mock.calls.length]).toEqual([503, 'EVENTS_READ_TOKEN is not set in .env or the shell that started the ui, so the PR template picker cannot read the gateway', 0]);
    expect(response.body.fix).toContain('EVENTS_READ_TOKEN');
  });

  it('should answer 502 when the gateway cannot be reached', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      throw new Error('connect ECONNREFUSED');
    });

    const response = await request(makeApp({ env: { EVENTS_READ_TOKEN: READ_TOKEN }, fetchImpl })).get('/api/pr-templates').set('Host', HOST).set(UI_TOKEN_HEADER, TOKEN);

    expect(response.status).toBe(502);
  });

  it('should refuse the request without the ui token', async () => {
    const response = await request(makeApp()).get('/api/pr-templates').set('Host', HOST);

    expect(response.status).toBe(401);
  });
});

describe('a read route the gateway does not serve', () => {
  const GATEWAY_NO_TOKEN_FIX = 'mkdir -p ~/.config/ai-software-factory && { [ -s ~/.config/ai-software-factory/events_read_token ] || (umask 077 && openssl rand -hex 32 > ~/.config/ai-software-factory/events_read_token); } && export EVENTS_READ_TOKEN="$(cat ~/.config/ai-software-factory/events_read_token)"   # set EVENTS_READ_TOKEN in the shell that starts the gateway and restart it; it must be the same value the ui has, so if the ui read it from .env, export that value instead';
  const NO_READ_ROUTES = 'the gateway does not serve its read-only routes: EVENTS_READ_TOKEN is not set in the shell that started the gateway';

  it('should tell the Cost screen to set the token in the gateway when the gateway answers its catch-all 404', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ error: 'not found' }, { status: 404 }));

    const response = await request(makeApp({ env: { EVENTS_READ_TOKEN: READ_TOKEN }, fetchImpl })).get('/api/cost/summary').set('Host', HOST).set(UI_TOKEN_HEADER, TOKEN);

    expect([response.status, response.body]).toEqual([404, { error: NO_READ_ROUTES, fix: GATEWAY_NO_TOKEN_FIX }]);
  });

  it('should tell the Monitor to set the token in the gateway when the gateway answers its catch-all 404', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ error: 'not found' }, { status: 404 }));

    const response = await request(makeApp({ env: { EVENTS_READ_TOKEN: READ_TOKEN }, fetchImpl })).get('/api/monitor/runs').set('Host', HOST).set(UI_TOKEN_HEADER, TOKEN);

    expect([response.status, response.body]).toEqual([404, { error: NO_READ_ROUTES, fix: GATEWAY_NO_TOKEN_FIX }]);
  });

  it('should pass a route\'s own 404 through unchanged when a run is not found', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ error: 'run not found' }, { status: 404 }));

    const response = await request(makeApp({ env: { EVENTS_READ_TOKEN: READ_TOKEN }, fetchImpl })).get('/api/monitor/runs/ticket-to-pr:CHK-1:a1').set('Host', HOST).set(UI_TOKEN_HEADER, TOKEN);

    expect([response.status, response.body]).toEqual([404, { error: 'run not found' }]);
  });
});

describe('static files for the shell', () => {
  it.each([['/tokens.css', 'text/css'], ['/theme-init.js', 'text/javascript']])('should serve %s as %s when it is built', async (url, type) => {
    const distDir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'factory-ui-dist-'));
    fs.writeFileSync(path.join(distDir, url.slice(1)), 'x');

    const response = await request(makeApp({ distDir })).get(url);

    expect([response.status, response.headers['content-type']]).toEqual([200, expect.stringContaining(type)]);
  });
});

describe('monitor jobs relay', () => {
  const call = (fetchImpl: typeof fetch, query = '', env: NodeJS.ProcessEnv = { EVENTS_READ_TOKEN: READ_TOKEN }) => request(makeApp({ env, fetchImpl })).get(`/api/monitor/jobs${query}`).set('Host', HOST).set(UI_TOKEN_HEADER, TOKEN);

  it('should answer 503 with the shared-token Fix when EVENTS_READ_TOKEN is not set', async () => {
    const response = await call(vi.fn<typeof fetch>(), '', {});

    expect([response.status, response.body.fix]).toEqual([503, expect.stringContaining('events_read_token')]);
  });

  it('should pass the gateway job list through when the token is set', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ enabled: true, counts: { queued: 1 }, jobs: [] }), { status: 200 }));

    const response = await call(fetchImpl);

    expect(response.body).toEqual({ enabled: true, counts: { queued: 1 }, jobs: [] });
  });

  it('should ask the gateway for the state and limit when both are valid', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response('{}', { status: 200 }));

    await call(fetchImpl, '?state=failed&limit=20');

    expect(String(fetchImpl.mock.calls[0]?.[0])).toBe(`${GATEWAY}/jobs?limit=20&state=failed`);
  });

  it.each([['?state=../runs'], ['?state=FAILED'], ['?limit=abc'], ['?state=a%26b']])('should not forward the bad query %s to the gateway', async (query) => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response('{}', { status: 200 }));

    await call(fetchImpl, query);

    expect(String(fetchImpl.mock.calls[0]?.[0])).toBe(`${GATEWAY}/jobs`);
  });

  it('should answer 502 with a Fix line when the gateway does not answer', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      throw new Error('connect refused');
    });

    const response = await call(fetchImpl);

    expect(response.status).toBe(502);
  });
});

describe('monitor scans relay', () => {
  const call = (fetchImpl: typeof fetch, query = '', env: NodeJS.ProcessEnv = { EVENTS_READ_TOKEN: READ_TOKEN }) => request(makeApp({ env, fetchImpl })).get(`/api/monitor/scans${query}`).set('Host', HOST).set(UI_TOKEN_HEADER, TOKEN);

  it('should answer 503 with the shared-token Fix when EVENTS_READ_TOKEN is not set', async () => {
    const response = await call(vi.fn<typeof fetch>(), '', {});

    expect([response.status, response.body.fix]).toEqual([503, expect.stringContaining('events_read_token')]);
  });

  it('should pass the gateway scan list through when the token is set', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ enabled: true, runs: [] }), { status: 200 }));

    expect((await call(fetchImpl)).body).toEqual({ enabled: true, runs: [] });
  });

  it('should ask the gateway for the limit when it is valid', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response('{}', { status: 200 }));

    await call(fetchImpl, '?limit=5');

    expect(String(fetchImpl.mock.calls[0]?.[0])).toBe(`${GATEWAY}/scans?limit=5`);
  });

  it('should not forward a bad limit to the gateway', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response('{}', { status: 200 }));

    await call(fetchImpl, '?limit=abc&x=1');

    expect(String(fetchImpl.mock.calls[0]?.[0])).toBe(`${GATEWAY}/scans`);
  });
});

describe('monitor inbox relay', () => {
  const call = (fetchImpl: typeof fetch, env: NodeJS.ProcessEnv = { EVENTS_READ_TOKEN: READ_TOKEN }) => request(makeApp({ env, fetchImpl })).get('/api/monitor/inbox?x=1').set('Host', HOST).set(UI_TOKEN_HEADER, TOKEN);

  it('should answer 503 with the shared-token Fix when EVENTS_READ_TOKEN is not set', async () => {
    const response = await call(vi.fn<typeof fetch>(), {});

    expect([response.status, response.body.fix]).toEqual([503, expect.stringContaining('events_read_token')]);
  });

  it('should ask the gateway for its inbox without the query and pass the answer through', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ items: [], counts: {}, notes: [] }), { status: 200 }));

    const response = await call(fetchImpl);

    expect([String(fetchImpl.mock.calls[0]?.[0]), response.body]).toEqual([`${GATEWAY}/inbox`, { items: [], counts: {}, notes: [] }]);
  });
});

describe('monitor metrics relay', () => {
  it('should ask the gateway for the summary with a whole-number days and drop any other query', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ window: { days: 30 } }), { status: 200 }));

    const response = await request(makeApp({ env: { EVENTS_READ_TOKEN: READ_TOKEN }, fetchImpl })).get('/api/monitor/metrics/summary?days=30&x=1').set('Host', HOST).set(UI_TOKEN_HEADER, TOKEN);

    expect([String(fetchImpl.mock.calls[0]?.[0]), response.body]).toEqual([`${GATEWAY}/metrics/summary?days=30`, { window: { days: 30 } }]);
  });
});

describe('docs routes', () => {
  function makeDocsApp(files: Record<string, string>) {
    const root = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'factory-ui-docs-'));
    const docsDir = path.join(root, 'docs');
    for (const [name, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(docsDir, name)), { recursive: true });
      fs.writeFileSync(path.join(docsDir, name), text);
    }
    fs.writeFileSync(path.join(root, 'outside.md'), 'outside text');
    const context = makeMockCliContext({ env: {} });
    return createUiApp({ port: PORT, token: TOKEN, context, gatewayUrl: GATEWAY, distDir: path.join(root, 'dist', 'ui'), docsDir });
  }
  const get = (app: ReturnType<typeof makeDocsApp>, url: string) => request(app).get(url).set('Host', HOST).set('x-factory-ui-token', TOKEN);

  it('should list the pages when the docs folder has some', async () => {
    const response = await get(makeDocsApp({ 'faq.md': '# Questions' }), '/api/docs');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ pages: [{ path: 'faq.md', title: 'Questions', section: 'docs' }] });
  });

  it('should answer 404 with a Fix when there are no docs', async () => {
    const response = await get(makeDocsApp({}), '/api/docs');

    expect(response.status).toBe(404);
    expect(response.body.fix).toContain('factory ui');
  });

  it('should return the text of a page', async () => {
    const response = await get(makeDocsApp({ 'faq.md': '# Questions\nbody' }), '/api/docs/page?path=faq.md');

    expect(response.body).toEqual({ path: 'faq.md', text: '# Questions\nbody' });
  });

  it('should refuse a path that climbs out of the docs folder', async () => {
    const response = await get(makeDocsApp({ 'faq.md': '# q' }), '/api/docs/page?path=../outside.md');

    expect(response.status).toBe(404);
    expect(JSON.stringify(response.body)).not.toContain('outside text');
  });

  it('should refuse the docs routes without the ui token', async () => {
    const response = await request(makeDocsApp({ 'faq.md': '# q' })).get('/api/docs').set('Host', HOST);

    expect(response.status).toBe(401);
  });

  it('should search the pages', async () => {
    const response = await get(makeDocsApp({ 'a.md': '# Quarantine\nbranch', 'b.md': '# Other\ntext' }), '/api/docs/search?q=quarantine');

    expect(response.body.hits.map((hit: { path: string }) => hit.path)).toEqual(['a.md']);
  });
});

describe('service routes', () => {
  function makeServicesApp(manager: { list: () => unknown[]; start: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn>; status: () => unknown; logTail: () => string[]; killAll: () => void }, env: NodeJS.ProcessEnv = {}, fetchImpl: typeof fetch = async () => { throw new TypeError('fetch failed'); }) {
    const dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'factory-ui-svc-'));
    const envFile = path.join(dir, '.env');
    fs.writeFileSync(envFile, 'WEBHOOK_SECRET=ui-svc-secret-not-real-0123456789\n');
    const context = { ...makeMockCliContext({ env }), envFile };
    return createUiApp({ port: PORT, token: TOKEN, context, gatewayUrl: GATEWAY, distDir: path.join(dir, 'dist', 'ui'), services: manager as never, fetchImpl });
  }
  const fakeManager = () => ({ list: () => [{ id: 'gateway', state: 'stopped' }], start: vi.fn(), stop: vi.fn(async () => undefined), status: () => ({ id: 'gateway', state: 'running', pid: 7 }), logTail: () => ['line one'], killAll: () => undefined });
  const post = (app: ReturnType<typeof makeServicesApp>, url: string) => request(app).post(url).set('Host', HOST).set('x-factory-ui-token', TOKEN).set('Origin', `http://${HOST}`);

  it('should list the services', async () => {
    const response = await request(makeServicesApp(fakeManager())).get('/api/services').set('Host', HOST).set('x-factory-ui-token', TOKEN);

    expect(response.body).toEqual({ services: [{ id: 'gateway', state: 'stopped' }] });
  });

  it('should say external when the gateway answers its health check but was not started here', async () => {
    const answering = async () => new Response('{"status":"ok"}', { status: 200 });

    const response = await request(makeServicesApp(fakeManager(), {}, answering as typeof fetch)).get('/api/services').set('Host', HOST).set('x-factory-ui-token', TOKEN);

    expect(response.body).toEqual({ services: [{ id: 'gateway', state: 'external' }] });
  });

  it('should not say external when the gateway that answers is on another port than Start would use', async () => {
    const answering = async () => new Response('{"status":"ok"}', { status: 200 });
    const dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'factory-ui-svc-'));
    const envFile = path.join(dir, '.env');
    fs.writeFileSync(envFile, 'PORT=4853\n');
    const app = createUiApp({ port: PORT, token: TOKEN, context: { ...makeMockCliContext({ env: {} }), envFile }, gatewayUrl: GATEWAY, distDir: path.join(dir, 'dist', 'ui'), services: fakeManager() as never, fetchImpl: answering as typeof fetch });

    const response = await request(app).get('/api/services').set('Host', HOST).set('x-factory-ui-token', TOKEN);

    expect(response.body).toEqual({ services: [{ id: 'gateway', state: 'stopped' }] });
  });

  it('should say external when the Start port comes from the .env settings file and that gateway answers', async () => {
    const answering = async () => new Response('{"status":"ok"}', { status: 200 });
    const dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'factory-ui-svc-'));
    fs.writeFileSync(path.join(dir, '.env'), 'PORT=4931\n');
    const app = createUiApp({ port: PORT, token: TOKEN, context: { ...makeMockCliContext({ env: {}, cwd: dir }), envFile: path.join(dir, '.env') }, gatewayUrl: 'http://127.0.0.1:4931', distDir: path.join(dir, 'dist', 'ui'), services: fakeManager() as never, fetchImpl: answering as typeof fetch });

    const response = await request(app).get('/api/services').set('Host', HOST).set('x-factory-ui-token', TOKEN);

    expect(response.body).toEqual({ services: [{ id: 'gateway', state: 'external' }] });
  });

  it('should list the services and not answer 500 when GATEWAY_URL is not a valid address', async () => {
    const dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'factory-ui-svc-'));
    const app = createUiApp({ port: PORT, token: TOKEN, context: { ...makeMockCliContext({ env: {} }), envFile: path.join(dir, '.env') }, gatewayUrl: 'not an address', distDir: path.join(dir, 'dist', 'ui'), services: fakeManager() as never });

    const response = await request(app).get('/api/services').set('Host', HOST).set('x-factory-ui-token', TOKEN);

    expect([response.status, response.body]).toEqual([200, { services: [{ id: 'gateway', state: 'stopped' }] }]);
  });

  it('should keep running when this page started the gateway and it answers', async () => {
    const manager = { ...fakeManager(), list: () => [{ id: 'gateway', state: 'running', pid: 7 }] };
    const answering = async () => new Response('{"status":"ok"}', { status: 200 });

    const response = await request(makeServicesApp(manager, {}, answering as typeof fetch)).get('/api/services').set('Host', HOST).set('x-factory-ui-token', TOKEN);

    expect(response.body.services[0].state).toBe('running');
  });

  it('should say exited, not external, when the gateway crashed and nothing answers', async () => {
    const manager = { ...fakeManager(), list: () => [{ id: 'gateway', state: 'exited', exitCode: 1, signal: null }] };

    const response = await request(makeServicesApp(manager)).get('/api/services').set('Host', HOST).set('x-factory-ui-token', TOKEN);

    expect(response.body.services[0].state).toBe('exited');
  });

  it('should start the gateway with the merged settings', async () => {
    const manager = fakeManager();

    const response = await post(makeServicesApp(manager), '/api/services/gateway/start');

    expect(response.status).toBe(200);
    expect(manager.start.mock.calls[0]?.[0]).toBe('gateway');
    expect(manager.start.mock.calls[0]?.[1]).toMatchObject({ WEBHOOK_SECRET: 'ui-svc-secret-not-real-0123456789' });
  });

  it('should stop and then start on restart', async () => {
    const manager = fakeManager();

    await post(makeServicesApp(manager), '/api/services/gateway/restart');

    expect(manager.stop).toHaveBeenCalledTimes(1);
    expect(manager.start).toHaveBeenCalledTimes(1);
  });

  it('should only stop on stop', async () => {
    const manager = fakeManager();

    await post(makeServicesApp(manager), '/api/services/gateway/stop');

    expect(manager.stop).toHaveBeenCalledTimes(1);
    expect(manager.start).not.toHaveBeenCalled();
  });

  it('should answer 404 for a service that is not on the list', async () => {
    const manager = fakeManager();

    const response = await post(makeServicesApp(manager), '/api/services/sh/start');

    expect(response.status).toBe(404);
    expect(manager.start).not.toHaveBeenCalled();
  });

  it('should answer 404 for an action that is not start, stop or restart', async () => {
    const manager = fakeManager();

    const response = await post(makeServicesApp(manager), '/api/services/gateway/delete');

    expect(response.status).toBe(404);
  });

  it('should refuse a start without the ui token', async () => {
    const manager = fakeManager();

    const response = await request(makeServicesApp(manager)).post('/api/services/gateway/start').set('Host', HOST).set('Origin', `http://${HOST}`);

    expect(response.status).toBe(401);
    expect(manager.start).not.toHaveBeenCalled();
  });

  it('should refuse a start from another origin', async () => {
    const manager = fakeManager();

    const response = await request(makeServicesApp(manager)).post('/api/services/gateway/start').set('Host', HOST).set('x-factory-ui-token', TOKEN).set('Origin', 'http://evil.example');

    expect(response.status).toBe(403);
    expect(manager.start).not.toHaveBeenCalled();
  });

  it('should give a Fix and start nothing when the settings are not valid', async () => {
    const manager = fakeManager();
    const dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'factory-ui-svc-'));
    const envFile = path.join(dir, '.env');
    fs.writeFileSync(envFile, 'PORT=4000\n');
    const app = createUiApp({ port: PORT, token: TOKEN, context: { ...makeMockCliContext({ env: {} }), envFile }, gatewayUrl: GATEWAY, distDir: path.join(dir, 'dist', 'ui'), services: manager as never });

    const response = await post(app, '/api/services/gateway/start');

    expect(response.status).toBe(422);
    expect(response.body.fix).toContain('never typed into this page');
    expect(manager.start).not.toHaveBeenCalled();
  });

  it('should return the tail of the log', async () => {
    const response = await request(makeServicesApp(fakeManager())).get('/api/services/gateway/log').set('Host', HOST).set('x-factory-ui-token', TOKEN);

    expect(response.body).toEqual({ lines: ['line one'] });
  });
});

describe('ticket route', () => {
  const SECRET = 'ticket-route-secret-not-real-0123456789';

  function makeTicketApp(options: { secret?: string; fetchImpl?: typeof fetch } = {}) {
    const dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'factory-ui-ticket-'));
    const env: NodeJS.ProcessEnv = options.secret === undefined ? {} : { WEBHOOK_SECRET: options.secret };
    return createUiApp({ port: PORT, token: TOKEN, context: makeMockCliContext({ env }), gatewayUrl: GATEWAY, distDir: path.join(dir, 'dist', 'ui'), ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }) });
  }
  const send = (app: ReturnType<typeof makeTicketApp>, body: unknown) => request(app).post('/api/tickets').set('Host', HOST).set('x-factory-ui-token', TOKEN).set('Origin', `http://${HOST}`).send(body as object);
  const accepted = () => vi.fn<typeof fetch>(async () => new Response('{"status":"queued","accepted":1,"ignored":false}', { status: 202 }));

  it('should post the signed ticket to the gateway source route and return its answer with the ticket id', async () => {
    const fetchImpl = accepted();

    const response = await send(makeTicketApp({ secret: SECRET, fetchImpl }), { title: 'Fix the typo', body: 'in the README', kind: 'ticket' });

    expect(response.status).toBe(202);
    expect(response.body).toMatchObject({ status: 'queued', accepted: 1, id: expect.stringMatching(/^ui-[0-9a-f]{8}$/) });
    expect(fetchImpl.mock.calls[0]?.[0]).toBe(`${GATEWAY}/sources/generic-json`);
  });

  it('should sign exactly the bytes it sends, with the shell secret', async () => {
    const fetchImpl = accepted();

    await send(makeTicketApp({ secret: SECRET, fetchImpl }), { title: 'T', body: '', kind: 'defect' });

    const init = fetchImpl.mock.calls[0]?.[1] as { headers: Record<string, string>; body: string };
    expect(init.headers['x-factory-signature-256']).toBe(`sha256=${createHmac('sha256', SECRET).update(init.body).digest('hex')}`);
  });

  it('should never put the secret in the response', async () => {
    const response = await send(makeTicketApp({ secret: SECRET, fetchImpl: accepted() }), { title: 'T', body: '', kind: 'ticket' });

    expect(JSON.stringify(response.body)).not.toContain(SECRET);
  });

  it('should sign using a WEBHOOK_SECRET set only in the .env file, not the shell', async () => {
    const dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'factory-ui-ticket-envfile-'));
    const envFile = path.join(dir, '.env');
    fs.writeFileSync(envFile, `WEBHOOK_SECRET=${SECRET}\n`);
    const fetchImpl = accepted();
    const app = createUiApp({ port: PORT, token: TOKEN, context: makeMockCliContext({ env: {}, envFile }), gatewayUrl: GATEWAY, distDir: path.join(dir, 'dist', 'ui'), fetchImpl });

    const response = await send(app, { title: 'T', body: '', kind: 'ticket' });

    expect(response.status).toBe(202);
  });
});

describe('ticket route refusals', () => {
  const makeApp = (secret: string | undefined, fetchImpl?: typeof fetch) => {
    const dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'factory-ui-ticket-'));
    const env: NodeJS.ProcessEnv = secret === undefined ? {} : { WEBHOOK_SECRET: secret };
    return createUiApp({ port: PORT, token: TOKEN, context: makeMockCliContext({ env }), gatewayUrl: GATEWAY, distDir: path.join(dir, 'dist', 'ui'), ...(fetchImpl === undefined ? {} : { fetchImpl }) });
  };
  const GOOD = { title: 'T', body: '', kind: 'ticket' };
  const post = (app: ReturnType<typeof makeApp>, body: unknown, headers: Record<string, string> = { 'x-factory-ui-token': TOKEN, Origin: `http://${HOST}` }) => request(app).post('/api/tickets').set('Host', HOST).set(headers).send(body as object);

  it('should answer 422 with the shell Fix and send nothing when the secret is not set', async () => {
    const fetchImpl = vi.fn<typeof fetch>();

    const response = await post(makeApp(undefined, fetchImpl), GOOD);

    expect(response.status).toBe(422);
    expect(response.body.fix).toContain('never typed into this page');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each(['', '   ', 'none'])('should answer 422 and send nothing when the secret is %j, a placeholder and not a secret', async (placeholder) => {
    const fetchImpl = vi.fn<typeof fetch>();

    const response = await post(makeApp(placeholder, fetchImpl), GOOD);

    expect([response.status, fetchImpl.mock.calls.length]).toEqual([422, 0]);
  });

  it('should answer 400 and send nothing when the title is empty', async () => {
    const fetchImpl = vi.fn<typeof fetch>();

    const response = await post(makeApp('s'.repeat(30), fetchImpl), { ...GOOD, title: '' });

    expect([response.status, response.body.error, fetchImpl.mock.calls.length]).toEqual([400, 'the ticket needs a title', 0]);
  });

  it('should refuse the request without the ui token', async () => {
    const response = await post(makeApp('s'.repeat(30)), GOOD, { Origin: `http://${HOST}` });

    expect(response.status).toBe(401);
  });

  it('should refuse the request from another origin', async () => {
    const response = await post(makeApp('s'.repeat(30)), GOOD, { 'x-factory-ui-token': TOKEN, Origin: 'http://evil.example' });

    expect(response.status).toBe(403);
  });

  it('should pass on the refusal when the gateway answers 401', async () => {
    const refusing = vi.fn<typeof fetch>(async () => new Response('{"error":"invalid or missing signature"}', { status: 401 }));

    const response = await post(makeApp('s'.repeat(30), refusing), GOOD);

    expect([response.status, response.body.error]).toEqual([401, 'invalid or missing signature']);
  });

  it('should answer 502 with a Fix when the gateway does not answer', async () => {
    const down = vi.fn<typeof fetch>(async () => {
      throw new TypeError('fetch failed');
    });

    const response = await post(makeApp('s'.repeat(30), down), GOOD);

    expect(response.status).toBe(502);
    expect(response.body.fix).toContain('Dashboard');
  });

  it('should accept a description of 100000 characters, far over the 4 kb limit of other routes', async () => {
    const accepted = vi.fn<typeof fetch>(async () => new Response('{"status":"queued"}', { status: 202 }));

    const response = await post(makeApp('s'.repeat(30), accepted), { ...GOOD, body: 'x'.repeat(100_000) });

    expect(response.status).toBe(202);
  });
});

describe('bodyErrorMessage', () => {
  it('should name the ticket limit when a ticket body is too large', () => {
    expect(bodyErrorMessage(413, '/api/tickets')).toBe('body is larger than 200kb');
  });

  it('should name the small limit when any other body is too large', () => {
    expect(bodyErrorMessage(413, '/api/settings')).toBe('body is larger than 4kb');
  });

  it('should say the JSON is bad when the status is 400', () => {
    expect(bodyErrorMessage(400, '/api/settings')).toBe('body is not valid JSON');
  });
});

describe('createUiApp body limits', () => {
  it('should tell the sender the real ticket limit when a ticket is over it', async () => {
    const big = { title: 'x', body: 'y'.repeat(210_000) };

    const response = await request(makeApp()).post('/api/tickets').set('Host', HOST).set(UI_TOKEN_HEADER, TOKEN).set('Origin', `http://${HOST}`).send(big);

    expect({ status: response.status, body: response.body }).toEqual({ status: 413, body: { error: 'body is larger than 200kb' } });
  });
});
