import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { createFactoryMcpServer } from '../../mcp/factory-mcp';
import { DEFAULT_GATEWAY_URL, isLoopbackUrl } from '../../ui/server';
import { contextEnv } from '../env-file';
import { UsageError, type CliContext, type CommandResult } from '../types';
import { findPackageRoot } from './demo';

export interface McpData {
  gatewayUrl: string;
}

/** Wires the server to its transport; tests pass an in-memory one, the command uses stdin and stdout. */
export type McpConnect = (server: McpServer) => Promise<void>;

const connectStdio: McpConnect = (server) => server.connect(new StdioServerTransport());

function packageVersion(): string {
  const raw: unknown = JSON.parse(fs.readFileSync(path.join(findPackageRoot(__dirname), 'package.json'), 'utf8'));
  return z.object({ version: z.string() }).parse(raw).version;
}

/**
 * Starts the read-only factory MCP server on stdin and stdout, for a chat app or agent that starts it itself.
 * stdout belongs to the protocol, so the command's own result prints nothing; it runs until the app closes stdin.
 */
export async function mcpCommand(context: CliContext, options: { fetchImpl?: typeof fetch } = {}, connect: McpConnect = connectStdio): Promise<CommandResult<McpData>> {
  const gatewayUrl = contextEnv(context).GATEWAY_URL ?? DEFAULT_GATEWAY_URL;
  if (!isLoopbackUrl(gatewayUrl)) throw new UsageError(`GATEWAY_URL must point at this machine (127.0.0.1 or localhost), so the read token never leaves it; got "${gatewayUrl}"`, `export GATEWAY_URL=${DEFAULT_GATEWAY_URL}   # this shell session only`);
  await connect(createFactoryMcpServer({ context, gatewayUrl, ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }) }, packageVersion()));
  return { command: 'mcp', exitCode: 0, data: { gatewayUrl }, problems: [] };
}
