import { describe, expect, it } from 'vitest';
import { MOCK_SECRET_VALUE, makeMockCliContext } from '../__mocks__/makeMockCliContext.mock';
import { makeMockFetch, makeMockMcpClient } from '../../mcp/__mocks__/makeMockMcpClient.mock';
import { formatText } from '../format';
import { UsageError } from '../types';
import { mcpCommand } from './mcp';

describe('mcpCommand', () => {
  it('should refuse to start when GATEWAY_URL points off this machine', async () => {
    const context = makeMockCliContext({ env: { GATEWAY_URL: 'https://factory.acme-widgets.example' } });

    await expect(mcpCommand(context, {}, () => Promise.resolve())).rejects.toThrow(UsageError);
  });

  it('should serve the tools and print nothing on stdout when started', async () => {
    let tools: string[] = [];
    const result = await mcpCommand(makeMockCliContext(), {}, async (server) => {
      tools = (await (await makeMockMcpClient(server)).listTools()).tools.map((tool) => tool.name);
    });

    expect([tools, formatText(result), result.data]).toEqual([['waiting_on_you', 'metrics_summary', 'job_status', 'definition_validate'], '', { gatewayUrl: 'http://127.0.0.1:3000', toolCallsPerMinute: 60 }]);
  });

  it('should use MCP_TOOL_CALLS_PER_MINUTE when it is set', async () => {
    const result = await mcpCommand(makeMockCliContext({ env: { MCP_TOOL_CALLS_PER_MINUTE: '5' } }), {}, () => Promise.resolve());

    expect(result.data.toolCallsPerMinute).toBe(5);
  });

  it.each(['', ' ', '  \t '])('should use the default of 60 when MCP_TOOL_CALLS_PER_MINUTE is blank (%j)', async (value) => {
    const result = await mcpCommand(makeMockCliContext({ env: { MCP_TOOL_CALLS_PER_MINUTE: value } }), {}, () => Promise.resolve());

    expect(result.data.toolCallsPerMinute).toBe(60);
  });

  it('should trim a padded MCP_TOOL_CALLS_PER_MINUTE', async () => {
    const result = await mcpCommand(makeMockCliContext({ env: { MCP_TOOL_CALLS_PER_MINUTE: ' 7 ' } }), {}, () => Promise.resolve());

    expect(result.data.toolCallsPerMinute).toBe(7);
  });

  it('should not echo the invalid MCP_TOOL_CALLS_PER_MINUTE value in the error', async () => {
    const pasted = 'ghp_notANumberPastedByMistake';
    const error = await mcpCommand(makeMockCliContext({ env: { MCP_TOOL_CALLS_PER_MINUTE: pasted } }), {}, () => Promise.resolve()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(UsageError);
    expect(String((error as Error).message)).not.toContain(pasted);
  });

  it.each(['0', '-1', '2.5', 'many'])('should refuse to start when MCP_TOOL_CALLS_PER_MINUTE is %s', async (value) => {
    await expect(mcpCommand(makeMockCliContext({ env: { MCP_TOOL_CALLS_PER_MINUTE: value } }), {}, () => Promise.resolve())).rejects.toThrow(UsageError);
  });

  it('should pass the limit to the server so the first call over it is refused', async () => {
    const fetchImpl = makeMockFetch({ items: [] });
    let refused: unknown;
    await mcpCommand(makeMockCliContext({ env: { MCP_TOOL_CALLS_PER_MINUTE: '1', EVENTS_READ_TOKEN: MOCK_SECRET_VALUE } }), { fetchImpl }, async (server) => {
      const client = await makeMockMcpClient(server);
      await client.callTool({ name: 'waiting_on_you', arguments: {} });
      refused = (await client.callTool({ name: 'waiting_on_you', arguments: {} })).isError;
    });

    expect([refused, fetchImpl.calls.length]).toEqual([true, 1]);
  });
});
