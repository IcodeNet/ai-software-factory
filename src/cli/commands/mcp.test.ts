import { describe, expect, it } from 'vitest';
import { makeMockCliContext } from '../__mocks__/makeMockCliContext.mock';
import { makeMockMcpClient } from '../../mcp/__mocks__/makeMockMcpClient.mock';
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

    expect([tools, formatText(result), result.data]).toEqual([['waiting_on_you', 'metrics_summary', 'job_status', 'definition_validate'], '', { gatewayUrl: 'http://127.0.0.1:3000' }]);
  });
});
