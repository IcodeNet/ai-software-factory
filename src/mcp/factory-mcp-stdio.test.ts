/**
 * Talks to the real `factory mcp` command over a pipe, the way a chat app does, and sends raw JSON-RPC lines.
 * An SDK client hides what it sends first, so these probes are the ones that show what a client that does not use the SDK would see.
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(__dirname, '..', '..');
const MODERN_META = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} };
const TOOLS = ['waiting_on_you', 'metrics_summary', 'job_status', 'definition_validate'];

interface Session {
  lines: string[];
  stderr: string;
  exitCode: number | null;
}

/** Starts the command, writes each request as one line, waits for one reply per request that has an id, closes stdin and waits for the exit. */
async function converse(requests: object[]): Promise<Session> {
  const child = spawn(process.execPath, ['--import', 'tsx', path.join('src', 'cli', 'index.ts'), 'mcp'], {
    cwd: ROOT,
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', EVENTS_READ_TOKEN: 'invented-probe-token-0123456789', GATEWAY_URL: 'http://127.0.0.1:9' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let out = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => { out += chunk.toString('utf8'); });
  child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
  const wanted = requests.filter((request) => 'id' in request).length;
  const exited = new Promise<number | null>((resolve) => child.on('close', (code) => resolve(code)));
  const timeout = setTimeout(() => child.kill('SIGKILL'), 20_000);
  for (const request of requests) child.stdin.write(`${JSON.stringify(request)}\n`);
  const deadline = Date.now() + 15_000;
  while (out.split('\n').filter((line) => line.trim() !== '').length < wanted && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
  child.stdin.end();
  const exitCode = await exited;
  clearTimeout(timeout);
  return { lines: out.split('\n').filter((line) => line.trim() !== ''), stderr, exitCode };
}

const parse = (session: Session) => session.lines.map((line) => JSON.parse(line) as Record<string, unknown> & { id?: unknown; result?: Record<string, unknown>; error?: { code: number; message: string } });
const byId = (session: Session, id: unknown) => parse(session).find((message) => message.id === id);

describe('factory mcp over a pipe (raw JSON-RPC)', () => {
  it('should answer server/discover as the first and only request, with no initialize before it', async () => {
    const session = await converse([{ jsonrpc: '2.0', id: 1, method: 'server/discover', params: { _meta: MODERN_META } }]);

    expect(byId(session, 1)?.result).toMatchObject({ supportedVersions: ['2026-07-28'], capabilities: { tools: { listChanged: false } }, resultType: 'complete', ttlMs: 3_600_000, cacheScope: 'public' });
  });

  it('should refuse a request with no _meta with -32602 once a 2026-07-28 request has opened the connection', async () => {
    const session = await converse([
      { jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: MODERN_META } },
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
    ]);

    expect([byId(session, 2)?.error?.code, byId(session, 2)?.error?.message.includes('_meta')]).toEqual([-32602, true]);
  });

  it('should not let server/discover alone pin the era, so a client that probes and then sends initialize is still served the 2025 era', async () => {
    const session = await converse([
      { jsonrpc: '2.0', id: 1, method: 'server/discover', params: { _meta: MODERN_META } },
      { jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'acme-probe', version: '0.0.0' } } },
    ]);

    expect([byId(session, 1)?.result?.supportedVersions, byId(session, 2)?.result?.protocolVersion]).toEqual([['2026-07-28'], '2025-11-25']);
  });

  it('should serve initialize as before: the 2025 version, tools with listChanged false and then the same four tools, with no 2026 result fields', async () => {
    const session = await converse([
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'acme-probe', version: '0.0.0' } } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    ]);

    const tools = ((byId(session, 2)?.result?.tools ?? []) as { name: string }[]).map((tool) => tool.name);
    expect([byId(session, 1)?.result?.protocolVersion, byId(session, 1)?.result?.capabilities, tools, Object.keys(byId(session, 2)?.result ?? {})]).toEqual(['2025-11-25', { tools: { listChanged: false } }, TOOLS, ['tools']]);
  });

  it('should write only valid JSON-RPC messages to stdout, one per line, and nothing else, in both eras, and exit 0 when stdin closes', async () => {
    const legacy = await converse([
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'acme-probe', version: '0.0.0' } } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'waiting_on_you', arguments: {} } },
      { jsonrpc: '2.0', id: 3, method: 'ping' },
    ]);
    const current = await converse([
      { jsonrpc: '2.0', id: 1, method: 'server/discover', params: { _meta: MODERN_META } },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'waiting_on_you', arguments: {}, _meta: MODERN_META } },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'nope', arguments: {}, _meta: MODERN_META } },
    ]);

    const shapes = [legacy, current].map((session) => [session.lines.length, session.lines.every((line) => { const message = JSON.parse(line) as { jsonrpc?: string; id?: unknown }; return message.jsonrpc === '2.0' && message.id !== undefined; }), session.exitCode]);
    expect(shapes).toEqual([[3, true, 0], [3, true, 0]]);
  });

  it('should not print a gateway read token anywhere on stdout or stderr', async () => {
    const session = await converse([{ jsonrpc: '2.0', id: 1, method: 'server/discover', params: { _meta: MODERN_META } }, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'waiting_on_you', arguments: {}, _meta: MODERN_META } }]);

    expect([session.lines.join('\n').includes('invented-probe-token'), session.stderr.includes('invented-probe-token')]).toEqual([false, false]);
  });
});
