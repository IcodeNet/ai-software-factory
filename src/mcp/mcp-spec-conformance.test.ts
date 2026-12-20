/**
 * Pins the rules of the MCP specification that the factory MCP server meets today.
 * The audit, with the rules it does not meet, is docs/architecture/mcp-spec-audit.md.
 * Each describe block names the revision and the page of the specification it covers.
 */
import { ListPromptsResultSchema, ListResourcesResultSchema, LATEST_PROTOCOL_VERSION, SUPPORTED_PROTOCOL_VERSIONS } from '@modelcontextprotocol/sdk/types.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it } from 'vitest';
import { MOCK_SECRET_VALUE, makeMockCliContext } from '../cli/__mocks__/makeMockCliContext.mock';
import { makeMockDefinitionFile } from '../cli/__mocks__/makeMockDefinitionFile.mock';
import { makeMockFetch, makeMockMcpClient } from './__mocks__/makeMockMcpClient.mock';
import { createFactoryMcpServer } from './factory-mcp';

const GATEWAY = 'http://127.0.0.1:3000';

async function connect(fetchImpl: typeof fetch = makeMockFetch({}), env: NodeJS.ProcessEnv = { EVENTS_READ_TOKEN: MOCK_SECRET_VALUE }) {
  const context = makeMockCliContext({ env });
  return makeMockMcpClient(createFactoryMcpServer({ context, gatewayUrl: GATEWAY, fetchImpl }, '0.0.0-test'));
}

/** Sends one raw JSON-RPC request to a fresh server and returns its reply, so a test can send what a real client library would not. */
async function rawRequest(request: JSONRPCMessage): Promise<Record<string, unknown>> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createFactoryMcpServer({ context: makeMockCliContext(), gatewayUrl: GATEWAY, fetchImpl: makeMockFetch({}) }, '0.0.0-test').connect(serverSide);
  const reply = new Promise<Record<string, unknown>>((resolve) => {
    clientSide.onmessage = (message) => resolve(message as unknown as Record<string, unknown>);
  });
  await clientSide.start();
  await clientSide.send(request);
  return reply;
}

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

    expect([result.isError, (result.content as { text: string }[])[0]?.text.startsWith('MCP error -32602: Input validation error'), fetchImpl.calls.length]).toEqual([true, true, 0]);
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
  ])('should refuse an argument %s does not take (%j) with -32602, and read nothing, instead of dropping it', async (name, args) => {
    const fetchImpl = makeMockFetch({});
    const client = await connect(fetchImpl);

    const result = await client.callTool({ name, arguments: args });

    expect([result.isError, (result.content as { text: string }[])[0]?.text.startsWith('MCP error -32602: Input validation error'), fetchImpl.calls.length]).toEqual([true, true, 0]);
  });

  it('should still answer valid calls to the closed tools, with the required ticket and with or without the optional arguments', async () => {
    const fetchImpl = makeMockFetch({ jobs: [{ id: 'j1', key: 'tracker:ACME-1' }] });
    const context = makeMockCliContext({ env: { EVENTS_READ_TOKEN: MOCK_SECRET_VALUE } });
    makeMockDefinitionFile(context.cwd);
    makeMockDefinitionFile(context.cwd, '{"schemaVersion":1,"name":"other-widgets","limits":{"changeRisk":"note"}}', 'alt.json');
    const client = await makeMockMcpClient(createFactoryMcpServer({ context, gatewayUrl: GATEWAY, fetchImpl }, '0.0.0-test'));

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

    expect([result.isError, (result.content as { text: string }[])[0]?.text.startsWith('MCP error -32602: Input validation error'), fetchImpl.calls.length]).toEqual([true, true, 0]);
  });

  it('should say which argument was wrong so a model can correct it when validation fails', async () => {
    const result = await (await connect()).callTool({ name: 'metrics_summary', arguments: { days: 0 } });

    expect((result.content as { text: string }[])[0]?.text).toContain('days');
  });
});

describe('MCP 2026-07-28, basic/index: Error Codes (standard JSON-RPC codes)', () => {
  it('should answer a method it does not offer with -32601 and the request id when resources and prompts are listed', async () => {
    const client = await connect();

    const outcomes = await Promise.all([
      client.request({ method: 'resources/list' }, ListResourcesResultSchema).catch((error: { code?: number }) => error.code),
      client.request({ method: 'prompts/list' }, ListPromptsResultSchema).catch((error: { code?: number }) => error.code),
    ]);

    expect(outcomes).toEqual([-32601, -32601]);
  });

  it('should return an error with an integer code, a message and the same id when a request is for an unknown method', async () => {
    const reply = await rawRequest({ jsonrpc: '2.0', id: 'req-7', method: 'resources/read', params: { uri: 'file:///x' } });

    expect([reply.id, Number.isInteger((reply.error as { code: unknown }).code), typeof (reply.error as { message: unknown }).message]).toEqual(['req-7', true, 'string']);
  });

  it('should not emit a code from the range reserved for the specification (-32020 to -32099) when a request fails', async () => {
    const reply = await rawRequest({ jsonrpc: '2.0', id: 1, method: 'server/unknown', params: {} });
    const code = (reply.error as { code: number }).code;

    expect(code < -32099 || code > -32020).toBe(true);
  });
});

describe('MCP 2025-11-25, basic/lifecycle: Version Negotiation (kept for earlier clients; 2026-07-28 removes initialize)', () => {
  it('should echo the version a client asks for when the server supports it', async () => {
    const reply = await rawRequest({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'acme-test-client', version: '0.0.0' } } });

    expect((reply.result as { protocolVersion: string }).protocolVersion).toBe('2025-06-18');
  });

  it('should answer with its own latest supported version when the client asks for one it does not know', async () => {
    const reply = await rawRequest({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2099-01-01', capabilities: {}, clientInfo: { name: 'acme-test-client', version: '0.0.0' } } });

    expect((reply.result as { protocolVersion: string }).protocolVersion).toBe(LATEST_PROTOCOL_VERSION);
  });

  it('should identify itself with its name and version in the initialize result', async () => {
    const client = await connect();

    expect(client.getServerVersion()).toEqual({ name: 'ai-software-factory', version: '0.0.0-test' });
  });

  it('should list the revision 2025-11-25 as supported and not yet 2026-07-28, which is the gap the audit records', () => {
    expect([SUPPORTED_PROTOCOL_VERSIONS.includes('2025-11-25'), SUPPORTED_PROTOCOL_VERSIONS.includes('2026-07-28')]).toEqual([true, false]);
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
    const client = await makeMockMcpClient(createFactoryMcpServer({ context: makeMockCliContext({ env: { EVENTS_READ_TOKEN: MOCK_SECRET_VALUE } }), gatewayUrl: GATEWAY, fetchImpl, toolCallsPerMinute: 1, now: () => time }, '0.0.0-test'));
    await client.callTool({ name: 'waiting_on_you', arguments: {} });

    const refused = await client.callTool({ name: 'waiting_on_you', arguments: {} });
    time += 60_000;
    const later = await client.callTool({ name: 'waiting_on_you', arguments: {} });

    expect([refused.isError, (refused.content as { text: string }[])[0]?.text.split('\n')[0], fetchImpl.calls.length, later.isError]).toEqual([true, 'This server allows 1 tool call per minute and that limit is used up. Retry in 60 seconds.', 2, undefined]);
  });
});

/**
 * Rules the server does not meet yet. Each is a follow-up in the audit.
 * They are listed here as todo so the gap stays visible in every test run, and each becomes a real test when it is closed.
 */
describe('MCP 2026-07-28, not met yet (see docs/architecture/mcp-spec-audit.md)', () => {
  it.todo('basic/index _meta: serve a request that carries io.modelcontextprotocol/protocolVersion and clientCapabilities without an initialize handshake');
  it.todo('basic/index _meta: reject a request that lacks the required _meta fields with -32602');
  it.todo('basic/versioning: answer an unsupported version with UnsupportedProtocolVersionError (-32022)');
  it.todo('server/discover: answer server/discover with supportedVersions, capabilities and identity');
  it.todo('basic/index Results: carry resultType "complete" on every result');
  it.todo('server/utilities/caching: carry ttlMs and cacheScope on server/discover and tools/list results');
  it.todo('server/tools Error Handling: answer an unknown tool with a protocol error (-32602), not a tool result with isError');
  it.todo('basic/index _meta: put io.modelcontextprotocol/serverInfo in each result _meta');
  it.todo('basic/index Error Codes: stop answering the removed ping method');
  it.todo('server/tools Security Considerations: cap the size of a gateway body before it is returned (sanitise tool outputs)');
  it.todo('basic/index _meta: pass traceparent, tracestate and baggage from a request through to the gateway request');
});
