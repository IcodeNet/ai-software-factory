/**
 * Pins the rules of the MCP specification that the factory MCP server meets today.
 * The audit, with the rules it does not meet, is docs/architecture/mcp-spec-audit.md.
 * Each describe block names the revision and the page of the specification it covers.
 */
import { InMemoryTransport, LATEST_PROTOCOL_VERSION, type JSONRPCMessage } from '@modelcontextprotocol/client';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { describe, expect, it } from 'vitest';
import { MOCK_SECRET_VALUE, makeMockCliContext } from '../cli/__mocks__/makeMockCliContext.mock';
import { makeMockDefinitionFile } from '../cli/__mocks__/makeMockDefinitionFile.mock';
import { ERAS, makeMockFetch, makeMockMcpClient, type Era } from './__mocks__/makeMockMcpClient.mock';
import { createFactoryMcpServer } from './factory-mcp';

const GATEWAY = 'http://127.0.0.1:3000';
const MODERN = '2026-07-28';
/** What a 2026-07-28 request carries in `_meta` instead of an `initialize` handshake. */
const modernMeta = { 'io.modelcontextprotocol/protocolVersion': MODERN, 'io.modelcontextprotocol/clientCapabilities': {} };

async function connectIn(era: Era, fetchImpl: typeof fetch = makeMockFetch({}), env: NodeJS.ProcessEnv = { EVENTS_READ_TOKEN: MOCK_SECRET_VALUE }) {
  const context = makeMockCliContext({ env });
  return makeMockMcpClient(createFactoryMcpServer({ context, gatewayUrl: GATEWAY, fetchImpl }, '0.0.0-test'), era);
}

/**
 * Sends raw JSON-RPC requests, in order, to a fresh server behind `serveStdio` and returns each reply by request id, so a test can send what a
 * real client library would not. Nothing is added to the requests: a test that wants the 2026-07-28 envelope puts `_meta` in `params` itself.
 */
async function rawExchange(requests: JSONRPCMessage[], options: { toolCallsPerMinute?: number } = {}): Promise<Map<unknown, Record<string, unknown>>> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  serveStdio(createFactoryMcpServer({ context: makeMockCliContext(), gatewayUrl: GATEWAY, fetchImpl: makeMockFetch({}), ...options }, '0.0.0-test'), { legacy: 'serve', transport: serverSide });
  const replies = new Map<unknown, Record<string, unknown>>();
  const wanted = requests.filter((request) => 'id' in request).length;
  const done = new Promise<void>((resolve) => {
    clientSide.onmessage = (message) => {
      replies.set((message as { id?: unknown }).id, message as unknown as Record<string, unknown>);
      if (replies.size === wanted) resolve();
    };
  });
  await clientSide.start();
  for (const request of requests) await clientSide.send(request);
  await done;
  return replies;
}

/** One request, in the era's own form: the 2025-11-25 form opens with `initialize` first, the 2026-07-28 form carries the envelope in `_meta`. */
async function rawRequest(request: { id: string | number; method: string; params?: Record<string, unknown> }, era: Era): Promise<Record<string, unknown>> {
  if (era.name === MODERN) return (await rawExchange([{ jsonrpc: '2.0', ...request, params: { ...request.params, _meta: modernMeta } }])).get(request.id) ?? {};
  const open: JSONRPCMessage = { jsonrpc: '2.0', id: 'open', method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'acme-test-client', version: '0.0.0' } } };
  return (await rawExchange([open, { jsonrpc: '2.0', method: 'notifications/initialized' }, { jsonrpc: '2.0', ...request, params: request.params ?? {} }])).get(request.id) ?? {};
}

const errorOf = (reply: Record<string, unknown>) => reply.error as { code: number; message: string; data?: unknown };

describe.each(ERAS)('factory MCP server over a $name connection', (era) => {
  const connect = (fetchImpl?: typeof fetch, env?: NodeJS.ProcessEnv) => connectIn(era, fetchImpl, env);

  describe('MCP 2026-07-28, server/tools: Listing Tools', () => {
    it('should return the same tools in the same order on every request when tools/list is called twice', async () => {
      const client = await connect();

      const first = (await client.listTools()).tools.map((tool) => tool.name);
      const second = (await client.listTools()).tools.map((tool) => tool.name);

      expect([first, second]).toEqual([['waiting_on_you', 'metrics_summary', 'job_status', 'definition_validate'], ['waiting_on_you', 'metrics_summary', 'job_status', 'definition_validate']]);
    });

    it('should return the same list to a new connection and after other calls when the token and the gateway differ', async () => {
      const withToken = await connect(makeMockFetch({ items: [] }));
      const withoutToken = await connect(makeMockFetch({ error: 'unauthorized' }, 401), {});
      const before = JSON.stringify((await withToken.listTools()).tools);
      await withToken.callTool({ name: 'waiting_on_you', arguments: {} });
      await withToken.callTool({ name: 'metrics_summary', arguments: { days: 0 } });

      const after = JSON.stringify((await withToken.listTools()).tools);

      expect([after === before, JSON.stringify((await withoutToken.listTools()).tools) === before]).toEqual([true, true]);
    });
  });

  describe('MCP 2026-07-28, server/tools: Tool Names', () => {
    it('should use 1 to 128 characters from A-Z, a-z, 0-9, underscore, hyphen and dot, each name once', async () => {
      const names = (await (await connect()).listTools()).tools.map((tool) => tool.name);

      expect([names.every((name) => /^[A-Za-z0-9_.-]{1,128}$/.test(name)), new Set(names).size === names.length]).toEqual([true, true]);
    });
  });

  describe('MCP 2026-07-28, server/tools: Tool definition (inputSchema, annotations)', () => {
    it('should give every tool an object inputSchema that is not null and a title and description a person can read', async () => {
      const { tools } = await (await connect()).listTools();

      expect(tools.map((tool) => [tool.inputSchema.type, (tool.title ?? '').length > 0, tool.description?.endsWith('Read-only.')])).toEqual(tools.map(() => ['object', true, true]));
    });

    it('should declare every tool read-only, not destructive and idempotent when annotations are listed', async () => {
      const { tools } = await (await connect()).listTools();

      expect(tools.map((tool) => [tool.annotations?.readOnlyHint, tool.annotations?.destructiveHint, tool.annotations?.idempotentHint])).toEqual(tools.map(() => [true, false, true]));
    });

    it('should say the three gateway tools reach no open world and keep openWorldHint false on every tool, since the gateway is on this machine', async () => {
      const { tools } = await (await connect()).listTools();

      expect(tools.map((tool) => [tool.name, tool.annotations?.openWorldHint])).toEqual([['waiting_on_you', false], ['metrics_summary', false], ['job_status', false], ['definition_validate', false]]);
    });

    it('should close the schema of the tool with no parameters with additionalProperties false and an empty properties list', async () => {
      const { tools } = await (await connect()).listTools();

      const schema = tools.find((tool) => tool.name === 'waiting_on_you')?.inputSchema;

      expect([schema?.type, schema?.properties, schema?.additionalProperties]).toEqual(['object', {}, false]);
    });

    it('should refuse an argument the no-parameter tool does not take, and read nothing, instead of dropping it', async () => {
      const fetchImpl = makeMockFetch({});
      const client = await connect(fetchImpl);

      const result = await client.callTool({ name: 'waiting_on_you', arguments: { unexpected: 'x' } });

      expect([result.isError, (result.content as { text: string }[])[0]?.text.startsWith('Input validation error: Invalid arguments for tool'), fetchImpl.calls.length]).toEqual([true, true, 0]);
    });

    it.each([
      ['waiting_on_you', {}, []],
      ['metrics_summary', { days: { type: 'integer', minimum: 1, maximum: 365 } }, []],
      ['job_status', { ticket: { type: 'string', minLength: 1, maxLength: 200 } }, ['ticket']],
      ['definition_validate', { file: { type: 'string', minLength: 1, maxLength: 1000 } }, []],
    ])('should close the schema of %s with additionalProperties false and keep its own properties and required list', async (name, properties, required) => {
      const { tools } = await (await connect()).listTools();

      const schema = tools.find((tool) => tool.name === name)?.inputSchema;

      expect([schema?.additionalProperties, schema?.required ?? [], Object.fromEntries(Object.entries(schema?.properties ?? {}).map(([key, value]) => [key, { ...(value as object), description: undefined }]))]).toEqual([false, required, Object.fromEntries(Object.entries(properties).map(([key, value]) => [key, { ...value, description: undefined }]))]);
    });

    it.each([
      ['metrics_summary', { unexpected: 'x' }],
      ['metrics_summary', { days: 7, unexpected: 'x' }],
      ['job_status', { ticket: 'ACME-1', unexpected: 'x' }],
      ['definition_validate', { unexpected: 'x' }],
      ['definition_validate', { file: 'factory.json', unexpected: 'x' }],
    ])('should refuse an argument %s does not take (%j) as an input validation error, and read nothing, instead of dropping it', async (name, args) => {
      const fetchImpl = makeMockFetch({});
      const client = await connect(fetchImpl);

      const result = await client.callTool({ name, arguments: args });

      expect([result.isError, (result.content as { text: string }[])[0]?.text.startsWith('Input validation error: Invalid arguments for tool'), fetchImpl.calls.length]).toEqual([true, true, 0]);
    });

    it('should still answer valid calls to the closed tools, with the required ticket and with or without the optional arguments', async () => {
      const fetchImpl = makeMockFetch({ jobs: [{ id: 'j1', key: 'tracker:ACME-1' }] });
      const context = makeMockCliContext({ env: { EVENTS_READ_TOKEN: MOCK_SECRET_VALUE } });
      makeMockDefinitionFile(context.cwd);
      makeMockDefinitionFile(context.cwd, '{"schemaVersion":1,"name":"other-widgets","limits":{"changeRisk":"note"}}', 'alt.json');
      const client = await makeMockMcpClient(createFactoryMcpServer({ context, gatewayUrl: GATEWAY, fetchImpl }, '0.0.0-test'), era);

      const results = await Promise.all([
        client.callTool({ name: 'metrics_summary', arguments: {} }),
        client.callTool({ name: 'metrics_summary', arguments: { days: 7 } }),
        client.callTool({ name: 'job_status', arguments: { ticket: 'ACME-1' } }),
        client.callTool({ name: 'definition_validate', arguments: {} }),
        client.callTool({ name: 'definition_validate', arguments: { file: 'alt.json' } }),
      ]);

      const textOf = (result: (typeof results)[number]) => (result.content as { text: string }[])[0]?.text ?? '';
      expect([textOf(results[3]).includes('factory.json is a valid factory definition (acme-widgets)'), textOf(results[4]).includes('alt.json is a valid factory definition (other-widgets)')]).toEqual([true, true]);
      expect([results.map((result) => result.isError), fetchImpl.calls.map((call) => call.url)]).toEqual([[undefined, undefined, undefined, undefined, undefined], [`${GATEWAY}/metrics/summary`, `${GATEWAY}/metrics/summary?days=7`, `${GATEWAY}/jobs?limit=200`]]);
    });

    it('should declare only the tools capability, so none of the deprecated roots, sampling or logging features is offered', async () => {
      const capabilities = (await connect()).getServerCapabilities();

      expect(Object.keys(capabilities ?? {})).toEqual(['tools']);
    });
  });

  describe('MCP 2026-07-28, server/tools: Error Handling and Security Considerations (validate all tool inputs)', () => {
    it.each([
      ['days below the range', 'metrics_summary', { days: 0 }],
      ['days above the range', 'metrics_summary', { days: 366 }],
      ['days that is not a whole number', 'metrics_summary', { days: 1.5 }],
      ['days that is not a number', 'metrics_summary', { days: 'seven' }],
      ['a ticket that is not a string', 'job_status', { ticket: 42 }],
      ['an empty ticket', 'job_status', { ticket: '' }],
      ['a ticket over 200 characters', 'job_status', { ticket: 'A'.repeat(201) }],
      ['a missing ticket', 'job_status', {}],
      ['a file that is not a string', 'definition_validate', { file: ['factory.json'] }],
    ])('should return a tool execution error with isError set and read nothing when given %s', async (_case, name, args) => {
      const fetchImpl = makeMockFetch({});
      const client = await connect(fetchImpl);

      const result = await client.callTool({ name, arguments: args });

      expect([result.isError, (result.content as { text: string }[])[0]?.text.startsWith('Input validation error: Invalid arguments for tool'), fetchImpl.calls.length]).toEqual([true, true, 0]);
    });

    it('should say which argument was wrong so a model can correct it when validation fails', async () => {
      const result = await (await connect()).callTool({ name: 'metrics_summary', arguments: { days: 0 } });

      expect((result.content as { text: string }[])[0]?.text).toContain('days');
    });
  });

  describe('MCP 2026-07-28, basic/index: Error Codes (standard JSON-RPC codes)', () => {
    it('should answer a method it does not offer with -32601 and the request id when resources and prompts are listed', async () => {
      const replies = await Promise.all([rawRequest({ id: 'r1', method: 'resources/list' }, era), rawRequest({ id: 'p1', method: 'prompts/list' }, era)]);

      expect(replies.map((reply) => [reply.id, errorOf(reply).code])).toEqual([['r1', -32601], ['p1', -32601]]);
    });

    it('should return an error with an integer code, a message and the same id when a request is for an unknown method', async () => {
      const reply = await rawRequest({ id: 'req-7', method: 'resources/read', params: { uri: 'file:///x' } }, era);

      expect([reply.id, Number.isInteger(errorOf(reply).code), typeof errorOf(reply).message]).toEqual(['req-7', true, 'string']);
    });

    it('should not emit a code from the range reserved for the specification (-32020 to -32099) when a request fails', async () => {
      const reply = await rawRequest({ id: 1, method: 'server/unknown', params: {} }, era);
      const code = errorOf(reply).code;

      expect(code < -32099 || code > -32020).toBe(true);
    });
  });

  describe('MCP 2026-07-28, basic/authorization: Protocol Requirements (stdio takes credentials from the environment)', () => {
    it('should take the read token from the environment and send it only as a header, never in a result', async () => {
      const fetchImpl = makeMockFetch({ items: [] });
      const client = await connect(fetchImpl);

      const result = await client.callTool({ name: 'waiting_on_you', arguments: {} });
      const tools = await client.listTools();

      expect([(fetchImpl.calls[0]?.init?.headers as Record<string, string> | undefined)?.authorization, JSON.stringify(result).includes(MOCK_SECRET_VALUE), JSON.stringify(tools).includes(MOCK_SECRET_VALUE)]).toEqual([`Bearer ${MOCK_SECRET_VALUE}`, false, false]);
    });

    it('should never put the read token in the URL, whichever tool is called', async () => {
      const fetchImpl = makeMockFetch({ items: [], jobs: [] });
      const client = await connect(fetchImpl);

      await client.callTool({ name: 'waiting_on_you', arguments: {} });
      await client.callTool({ name: 'metrics_summary', arguments: { days: 7 } });
      await client.callTool({ name: 'job_status', arguments: { ticket: 'ACME-1' } });

      expect(fetchImpl.calls.map((call) => [call.url.includes(MOCK_SECRET_VALUE), decodeURIComponent(call.url).includes(MOCK_SECRET_VALUE)])).toEqual([[false, false], [false, false], [false, false]]);
    });
  });

  describe('MCP 2026-07-28, server/tools: Security Considerations (rate limit tool invocations)', () => {
    it('should refuse the call over the limit with a tool error that names the limit and the retry time, and read nothing', async () => {
      let time = 9_000_000;
      const fetchImpl = makeMockFetch({ items: [] });
      const client = await makeMockMcpClient(createFactoryMcpServer({ context: makeMockCliContext({ env: { EVENTS_READ_TOKEN: MOCK_SECRET_VALUE } }), gatewayUrl: GATEWAY, fetchImpl, toolCallsPerMinute: 1, now: () => time }, '0.0.0-test'), era);
      await client.callTool({ name: 'waiting_on_you', arguments: {} });

      const refused = await client.callTool({ name: 'waiting_on_you', arguments: {} });
      time += 60_000;
      const later = await client.callTool({ name: 'waiting_on_you', arguments: {} });

      expect([refused.isError, (refused.content as { text: string }[])[0]?.text.split('\n')[0], fetchImpl.calls.length, later.isError]).toEqual([true, 'This server allows 1 tool call per minute and that limit is used up. Retry in 60 seconds.', 2, undefined]);
    });
  });
});

const initialize = (protocolVersion: string): JSONRPCMessage => ({ jsonrpc: '2.0', id: 'open', method: 'initialize', params: { protocolVersion, capabilities: {}, clientInfo: { name: 'acme-test-client', version: '0.0.0' } } });
const modern = (id: string | number, method: string, params: Record<string, unknown> = {}): JSONRPCMessage => ({ jsonrpc: '2.0', id, method, params: { ...params, _meta: modernMeta } });
const resultOf = (reply: Record<string, unknown>) => reply.result as Record<string, unknown>;
const TOOL_LIST_FIELDS = { resultType: 'complete', ttlMs: 3_600_000, cacheScope: 'public' };
const SERVER_INFO = { 'io.modelcontextprotocol/serverInfo': { name: 'ai-software-factory', version: '0.0.0-test' } };

describe('MCP 2025-11-25, basic/lifecycle: Version Negotiation (kept for earlier clients; 2026-07-28 removes initialize)', () => {
  it('should echo the version a client asks for when the server supports it', async () => {
    const reply = (await rawExchange([initialize('2025-06-18')])).get('open') ?? {};

    expect(resultOf(reply).protocolVersion).toBe('2025-06-18');
  });

  it('should answer with its own latest 2025-era version when the client asks for one it does not know', async () => {
    const reply = (await rawExchange([initialize('2099-01-01')])).get('open') ?? {};

    expect(resultOf(reply).protocolVersion).toBe(LATEST_PROTOCOL_VERSION);
  });

  it('should serve initialize as it always has: the 2025 version, tools only with listChanged false, its identity, and none of the 2026 result fields', async () => {
    const reply = (await rawExchange([initialize('2025-11-25')])).get('open') ?? {};

    expect(resultOf(reply)).toEqual({ protocolVersion: '2025-11-25', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'ai-software-factory', version: '0.0.0-test' } });
  });

  it('should identify itself with its name and version to a client of either era', async () => {
    const identities = await Promise.all(ERAS.map(async (era) => (await connectIn(era)).getServerVersion()));

    expect(identities).toEqual([{ name: 'ai-software-factory', version: '0.0.0-test' }, { name: 'ai-software-factory', version: '0.0.0-test' }]);
  });
});

describe('MCP 2026-07-28, basic/lifecycle and basic/versioning: both eras are served from one factory', () => {
  it('should serve the 2025-11-25 era to a client that opens with initialize and the 2026-07-28 era to one that opens with server/discover', async () => {
    const clients = await Promise.all(ERAS.map((era) => connectIn(era)));

    expect(clients.map((client) => [client.getNegotiatedProtocolVersion(), client.getProtocolEra()])).toEqual([['2025-11-25', 'legacy'], ['2026-07-28', 'modern']]);
  });

  it('should declare listChanged false, and no other tools capability, in both eras, since the four tools never change', async () => {
    const clients = await Promise.all(ERAS.map((era) => connectIn(era)));

    expect(clients.map((client) => client.getServerCapabilities())).toEqual([{ tools: { listChanged: false } }, { tools: { listChanged: false } }]);
  });

  it('should declare listChanged false in the raw initialize result and the raw server/discover result', async () => {
    const replies = await rawExchange([initialize('2025-11-25')]);
    const discovered = await rawExchange([modern('d', 'server/discover')]);

    expect([resultOf(replies.get('open') ?? {}).capabilities, resultOf(discovered.get('d') ?? {}).capabilities]).toEqual([{ tools: { listChanged: false } }, { tools: { listChanged: false } }]);
  });

  it('should serve a request that carries the 2026-07-28 _meta without an initialize handshake', async () => {
    const reply = (await rawExchange([modern(1, 'tools/list')])).get(1) ?? {};

    expect((resultOf(reply).tools as { name: string }[]).map((tool) => tool.name)).toEqual(['waiting_on_you', 'metrics_summary', 'job_status', 'definition_validate']);
  });

  it('should refuse a request without the required _meta with -32602 once the connection has opened in the 2026-07-28 era', async () => {
    const replies = await rawExchange([modern(1, 'tools/list'), { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }]);

    expect([errorOf(replies.get(2) ?? {}).code, errorOf(replies.get(2) ?? {}).message.includes('_meta')]).toEqual([-32602, true]);
  });

  it('should refuse a request whose _meta lacks the client capabilities with -32602', async () => {
    const replies = await rawExchange([modern(1, 'tools/list'), { jsonrpc: '2.0', id: 2, method: 'tools/list', params: { _meta: { 'io.modelcontextprotocol/protocolVersion': MODERN } } }]);

    expect(errorOf(replies.get(2) ?? {}).code).toBe(-32602);
  });

  it('should treat a first request that has neither initialize nor _meta as a 2025-era opening and serve it, which is what legacy serve means', async () => {
    const reply = (await rawExchange([{ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }])).get(1) ?? {};

    expect([Array.isArray(resultOf(reply).tools), 'resultType' in resultOf(reply)]).toEqual([true, false]);
  });

  it('should answer a bare server/discover, with no _meta, with -32601 so a client that probes first falls back to initialize', async () => {
    const reply = (await rawExchange([{ jsonrpc: '2.0', id: 1, method: 'server/discover', params: {} }])).get(1) ?? {};

    expect(errorOf(reply).code).toBe(-32601);
  });

  it('should answer an unsupported version with -32022 naming the version it serves, and then serve a supported one', async () => {
    const replies = await rawExchange([
      { jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: { ...modernMeta, 'io.modelcontextprotocol/protocolVersion': '2099-01-01' } } },
      modern(2, 'tools/list'),
    ]);

    expect([errorOf(replies.get(1) ?? {}).code, errorOf(replies.get(1) ?? {}).data, Array.isArray(resultOf(replies.get(2) ?? {}).tools)]).toEqual([-32022, { supported: [MODERN], requested: '2099-01-01' }, true]);
  });

  it('should answer server/discover with the supported version, the capabilities and the server identity', async () => {
    const reply = (await rawExchange([modern('d', 'server/discover')])).get('d') ?? {};

    expect(resultOf(reply)).toEqual({ supportedVersions: [MODERN], capabilities: { tools: { listChanged: false } }, ...TOOL_LIST_FIELDS, _meta: SERVER_INFO });
  });

  it('should carry resultType complete, ttlMs, cacheScope and the server identity in _meta on tools/list in the 2026-07-28 era', async () => {
    const result = resultOf((await rawExchange([modern(1, 'tools/list')])).get(1) ?? {});

    expect([result.resultType, result.ttlMs, result.cacheScope, result._meta]).toEqual(['complete', 3_600_000, 'public', SERVER_INFO]);
  });

  it('should carry resultType complete and the server identity in _meta on a tools/call result, which is not cacheable', async () => {
    const result = resultOf((await rawExchange([modern(1, 'tools/call', { name: 'waiting_on_you', arguments: {} })])).get(1) ?? {});

    expect([result.resultType, result._meta, 'ttlMs' in result, 'cacheScope' in result]).toEqual(['complete', SERVER_INFO, false, false]);
  });

  it('should add none of the 2026-07-28 result fields to a 2025-11-25 tools/list or tools/call result', async () => {
    const replies = await rawExchange([initialize('2025-11-25'), { jsonrpc: '2.0', method: 'notifications/initialized' }, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'waiting_on_you', arguments: {} } }]);

    expect([1, 2].map((id) => Object.keys(resultOf(replies.get(id) ?? {})).filter((key) => ['resultType', 'ttlMs', 'cacheScope', '_meta'].includes(key)))).toEqual([[], []]);
  });

  it('should answer an unknown tool with the protocol error -32602, not a tool result with isError, in both eras', async () => {
    const replies = await Promise.all(ERAS.map((era) => rawRequest({ id: 1, method: 'tools/call', params: { name: 'nope', arguments: {} } }, era)));

    expect(replies.map((reply) => [errorOf(reply).code, errorOf(reply).message, 'result' in reply])).toEqual([[-32602, 'Tool nope not found', false], [-32602, 'Tool nope not found', false]]);
  });

  it('should still answer ping on a 2025-11-25 connection and refuse it with -32601 on a 2026-07-28 connection, where ping is removed', async () => {
    const [legacy, current] = await Promise.all(ERAS.map((era) => rawRequest({ id: 1, method: 'ping' }, era)));

    expect([legacy?.result, errorOf(current ?? {}).code]).toEqual([{}, -32601]);
  });

  it('should list the same four tools, with the same descriptions, schemas and annotations, in both eras', async () => {
    const [legacy, current] = await Promise.all(ERAS.map(async (era) => (await (await connectIn(era)).listTools()).tools));

    expect([legacy?.length, legacy]).toEqual([4, current]);
  });

  it('should write the input schemas in the JSON Schema 2020-12 dialect that the 2026-07-28 revision names, in both eras', async () => {
    const lists = await Promise.all(ERAS.map(async (era) => (await (await connectIn(era)).listTools()).tools.map((tool) => tool.inputSchema.$schema)));

    expect(lists).toEqual([Array(4).fill('https://json-schema.org/draft/2020-12/schema'), Array(4).fill('https://json-schema.org/draft/2020-12/schema')]);
  });
});

/**
 * Rules the server does not meet yet. Each is a follow-up in the audit.
 * They are listed here as todo so the gap stays visible in every test run, and each becomes a real test when it is closed.
 */
describe('MCP 2026-07-28, not met yet (see docs/architecture/mcp-spec-audit.md)', () => {
  it.todo('server/tools Security Considerations: cap the size of a gateway body before it is returned (sanitise tool outputs)');
  it.todo('basic/index _meta: pass traceparent, tracestate and baggage from a request through to the gateway request');
});
