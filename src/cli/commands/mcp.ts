import { serveStdio } from '@modelcontextprotocol/server/stdio';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { createFactoryMcpServer } from '../../mcp/factory-mcp';
import { DEFAULT_TOOL_CALLS_PER_MINUTE } from '../../mcp/rate-limit';
import { quotedAddress, sdkErrorLine } from '../../mcp/safe-text';
import { DEFAULT_GATEWAY_URL, isLoopbackUrl } from '../../ui/server';
import { contextEnv } from '../env-file';
import { writeErr } from '../output';
import { UsageError, type CliContext, type CommandResult } from '../types';
import { findPackageRoot } from './demo';

export interface McpData {
  gatewayUrl: string;
  toolCallsPerMinute: number;
}

const toolCallsSchema = z.coerce.number().int().positive();

/** Starts serving the server factory; tests pass a wrapper that gives `serveStdio` an in-memory transport, the command uses stdin and stdout. */
export type McpServe = typeof serveStdio;

function packageVersion(): string {
  const raw: unknown = JSON.parse(fs.readFileSync(path.join(findPackageRoot(__dirname), 'package.json'), 'utf8'));
  return z.object({ version: z.string() }).parse(raw).version;
}

/**
 * Starts the read-only factory MCP server on stdin and stdout, in both protocol revisions it serves, for a chat app or agent that starts it itself.
 * stdout belongs to the protocol, so the command's own result prints nothing; it runs until the app closes stdin.
 */
export async function mcpCommand(context: CliContext, options: { fetchImpl?: typeof fetch } = {}, serve: McpServe = serveStdio): Promise<CommandResult<McpData>> {
  const gatewayUrl = contextEnv(context).GATEWAY_URL ?? DEFAULT_GATEWAY_URL;
  if (!isLoopbackUrl(gatewayUrl)) throw new UsageError(`GATEWAY_URL must point at this machine (127.0.0.1 or localhost), so the read token never leaves it; got ${quotedAddress(gatewayUrl)}`, `export GATEWAY_URL=${DEFAULT_GATEWAY_URL}   # this shell session only`);
  const rawLimit = contextEnv(context).MCP_TOOL_CALLS_PER_MINUTE?.trim();
  const limit = rawLimit === undefined || rawLimit === '' ? { success: true as const, data: DEFAULT_TOOL_CALLS_PER_MINUTE } : toolCallsSchema.safeParse(rawLimit);
  if (!limit.success) throw new UsageError(`MCP_TOOL_CALLS_PER_MINUTE must be a whole number of at least 1 (the value is not shown, in case a secret was pasted by mistake)`, `export MCP_TOOL_CALLS_PER_MINUTE=${DEFAULT_TOOL_CALLS_PER_MINUTE}   # this shell session only`);
  // `legacy: 'serve'` answers a client that opens with `initialize` (revision 2025-11-25) as well as one that opens with `server/discover` or a request carrying `_meta` (revision 2026-07-28), ADR 0142.
  serve(createFactoryMcpServer({ context, gatewayUrl, toolCallsPerMinute: limit.data, ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }) }, packageVersion()), { legacy: 'serve', onerror: (error) => reportLibraryError(context, error) });
  return { command: 'mcp', exitCode: 0, data: { gatewayUrl, toolCallsPerMinute: limit.data }, problems: [] };
}

/**
 * The `onerror` callback: what the library raises outside a request, as one masked stderr line. The settings are read
 * again each time, so a token exported after start-up is masked too. It never throws: a throw here would come back
 * into the library's own error path.
 */
export function reportLibraryError(context: CliContext, error: unknown): void {
  try {
    const env = contextEnv(context);
    writeErr(sdkErrorLine(error, Object.values(env), env.EVENTS_READ_TOKEN));
  } catch {
    // Reading the settings or writing to stderr failed; there is nowhere left to report it.
  }
}
