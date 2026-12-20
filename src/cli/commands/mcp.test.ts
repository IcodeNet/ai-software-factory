import { describe, expect, it, vi } from 'vitest';
import { MOCK_SECRET_VALUE, makeMockCliContext } from '../__mocks__/makeMockCliContext.mock';
import { ERAS, makeMockFetch, makeMockServe } from '../../mcp/__mocks__/makeMockMcpClient.mock';
import { formatText } from '../format';
import { UsageError } from '../types';
import { mcpCommand } from './mcp';

describe('mcpCommand', () => {
  it('should refuse to start when GATEWAY_URL points off this machine', async () => {
    const context = makeMockCliContext({ env: { GATEWAY_URL: 'https://factory.acme-widgets.example' } });

    await expect(mcpCommand(context, {}, () => ({ close: () => Promise.resolve() }))).rejects.toThrow(UsageError);
  });

  it('should leave the user and password out of the refusal when GATEWAY_URL holds them', async () => {
    const context = makeMockCliContext({ env: { GATEWAY_URL: `https://acme-user:${MOCK_SECRET_VALUE}@factory.acme-widgets.example` } });

    const error = await mcpCommand(context, {}, () => ({ close: () => Promise.resolve() })).catch((e: unknown) => e);

    expect([error instanceof UsageError, (error as Error).message]).toEqual([true, 'GATEWAY_URL must point at this machine (127.0.0.1 or localhost), so the read token never leaves it; got "https://factory.acme-widgets.example"']);
  });

  it('should write one stderr line without the token when the MCP library reports an error outside a request', async () => {
    const mock = makeMockServe();
    const written: string[] = [];
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => written.push(String(chunk)) > 0);
    await mcpCommand(makeMockCliContext({ env: { EVENTS_READ_TOKEN: MOCK_SECRET_VALUE } }), {}, mock.serve);

    mock.optionsSeen[0]?.onerror?.(new Error(`could not parse a message holding ${MOCK_SECRET_VALUE}`));
    spy.mockRestore();

    expect(written).toEqual(['factory mcp: the MCP library reported an error outside a request (Error): could not parse a message holding [redacted]\n']);
  });

  it('should leave the address out of the refusal when GATEWAY_URL does not parse', async () => {
    const context = makeMockCliContext({ env: { GATEWAY_URL: `acme-user:${MOCK_SECRET_VALUE}@factory.acme-widgets.example` } });

    const error = await mcpCommand(context, {}, () => ({ close: () => Promise.resolve() })).catch((e: unknown) => e);

    expect((error as Error).message).toBe('GATEWAY_URL must point at this machine (127.0.0.1 or localhost), so the read token never leaves it; got an address that is not a valid URL (not shown)');
  });

  it('should not throw from onerror when the library passes something that is not an error or stderr fails', async () => {
    const mock = makeMockServe();
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation(() => {
      throw new Error('stderr closed');
    });
    await mcpCommand(makeMockCliContext({ env: { EVENTS_READ_TOKEN: MOCK_SECRET_VALUE } }), {}, mock.serve);
    const onerror = mock.optionsSeen[0]?.onerror as ((error: unknown) => void) | undefined;

    const thrown = [undefined, null, { message: 7 }, new Error('m')].map((error) => {
      try {
        onerror?.(error);
        return 'no throw';
      } catch {
        return 'threw';
      }
    });
    spy.mockRestore();

    expect(thrown).toEqual(['no throw', 'no throw', 'no throw', 'no throw']);
  });

  it('should serve the tools and print nothing on stdout when started', async () => {
    const mock = makeMockServe();
    const result = await mcpCommand(makeMockCliContext(), {}, mock.serve);
    const tools = (await (await mock.client()).listTools()).tools.map((tool) => tool.name);

    expect([tools, formatText(result), result.data]).toEqual([['waiting_on_you', 'metrics_summary', 'job_status', 'definition_validate'], '', { gatewayUrl: 'http://127.0.0.1:3000', toolCallsPerMinute: 60 }]);
  });

  it('should use MCP_TOOL_CALLS_PER_MINUTE when it is set', async () => {
    const result = await mcpCommand(makeMockCliContext({ env: { MCP_TOOL_CALLS_PER_MINUTE: '5' } }), {}, () => ({ close: () => Promise.resolve() }));

    expect(result.data.toolCallsPerMinute).toBe(5);
  });

  it.each(['', ' ', '  \t '])('should use the default of 60 when MCP_TOOL_CALLS_PER_MINUTE is blank (%j)', async (value) => {
    const result = await mcpCommand(makeMockCliContext({ env: { MCP_TOOL_CALLS_PER_MINUTE: value } }), {}, () => ({ close: () => Promise.resolve() }));

    expect(result.data.toolCallsPerMinute).toBe(60);
  });

  it('should trim a padded MCP_TOOL_CALLS_PER_MINUTE', async () => {
    const result = await mcpCommand(makeMockCliContext({ env: { MCP_TOOL_CALLS_PER_MINUTE: ' 7 ' } }), {}, () => ({ close: () => Promise.resolve() }));

    expect(result.data.toolCallsPerMinute).toBe(7);
  });

  it('should not echo the invalid MCP_TOOL_CALLS_PER_MINUTE value in the error', async () => {
    const pasted = 'ghp_notANumberPastedByMistake';
    const error = await mcpCommand(makeMockCliContext({ env: { MCP_TOOL_CALLS_PER_MINUTE: pasted } }), {}, () => ({ close: () => Promise.resolve() })).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(UsageError);
    expect(String((error as Error).message)).not.toContain(pasted);
  });

  it.each(['0', '-1', '2.5', 'many'])('should refuse to start when MCP_TOOL_CALLS_PER_MINUTE is %s', async (value) => {
    await expect(mcpCommand(makeMockCliContext({ env: { MCP_TOOL_CALLS_PER_MINUTE: value } }), {}, () => ({ close: () => Promise.resolve() }))).rejects.toThrow(UsageError);
  });

  it('should pass the limit to the server so the first call over it is refused', async () => {
    const fetchImpl = makeMockFetch({ items: [] });
    const mock = makeMockServe();
    await mcpCommand(makeMockCliContext({ env: { MCP_TOOL_CALLS_PER_MINUTE: '1', EVENTS_READ_TOKEN: MOCK_SECRET_VALUE } }), { fetchImpl }, mock.serve);
    const client = await mock.client();
    await client.callTool({ name: 'waiting_on_you', arguments: {} });

    const refused = (await client.callTool({ name: 'waiting_on_you', arguments: {} })).isError;

    expect([refused, fetchImpl.calls.length]).toEqual([true, 1]);
  });

  it('should serve both protocol revisions, so a client that opens with initialize and one that opens with server/discover are both answered', async () => {
    const answers: unknown[] = [];
    for (const era of ERAS) {
      const mock = makeMockServe(era);
      await mcpCommand(makeMockCliContext(), {}, mock.serve);
      const client = await mock.client();
      answers.push([mock.optionsSeen[0]?.legacy, client.getNegotiatedProtocolVersion(), (await client.listTools()).tools.length]);
    }

    expect(answers).toEqual([['serve', '2025-11-25', 4], ['serve', '2026-07-28', 4]]);
  });
});
