import fs from 'node:fs';
import path from 'node:path';
import { contextEnv } from '../env-file';
import { createUiApp, DEFAULT_GATEWAY_URL, DEFAULT_UI_PORT, isLoopbackUrl, listenUi, LOOPBACK_HOST, makeToken, type UiServerOptions } from '../../ui/server';
import { quotedAddress, withoutUserinfo } from '../../mcp/safe-text';
import { UsageError, type CliContext, type CommandResult } from '../types';
import { findPackageRoot } from './demo';

export interface UiData {
  /** The only place the token appears: the link to open. It is not stored anywhere. */
  url: string;
  port: number;
  /** GATEWAY_URL as printed at start-up: without a user name, password, query or fragment. */
  gatewayUrl: string;
  envFile: string;
  distDir: string;
}

export interface UiCommandOptions {
  port?: string;
  distDir?: string;
  commands?: UiServerOptions['commands'];
  fetchImpl?: UiServerOptions['fetchImpl'];
}

/** Resolves once the server is listening; it keeps the process alive until the person stops it. */
export type UiListener = typeof listenUi;

function parsePort(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_UI_PORT;
  const port = /^\d{1,5}$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new UsageError(`--port must be a whole number from 1 to 65535, got "${raw}"`, `npm run factory -- ui --port ${DEFAULT_UI_PORT}`);
  return port;
}

/** `npm run build` wipes dist/, and a server with no page files still answers 200 and shows a blank screen. */
export function missingPageFiles(distDir: string): string[] {
  return ['index.html', 'app.js', 'app.css', 'tokens.css', 'flow.css', 'theme-init.js', 'logo-mark.png', 'favicon.png'].filter((file) => !fs.existsSync(path.join(distDir, file)));
}

export async function uiCommand(context: CliContext, options: UiCommandOptions = {}, listen: UiListener = listenUi): Promise<CommandResult<UiData>> {
  const port = parsePort(options.port);
  const gatewayUrl = contextEnv(context).GATEWAY_URL ?? DEFAULT_GATEWAY_URL;
  if (!isLoopbackUrl(gatewayUrl)) throw new UsageError(`GATEWAY_URL must point at this machine (127.0.0.1 or localhost), so the read token never leaves it; got ${quotedAddress(gatewayUrl)}`, `export GATEWAY_URL=${DEFAULT_GATEWAY_URL}   # this shell session only`);
  const distDir = options.distDir ?? path.join(findPackageRoot(__dirname), 'dist', 'ui');
  const missing = missingPageFiles(distDir);
  if (missing.length > 0) throw new UsageError(`the ui pages are not built: ${missing.join(', ')} not found in ${distDir}. The page would load blank.`, 'npm run build:ui');
  const token = makeToken();
  const app = createUiApp({ port, token, context, gatewayUrl, distDir, ...(options.commands === undefined ? {} : { commands: options.commands }), ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }) });
  await listen(app, port, LOOPBACK_HOST);
  return { command: 'ui', exitCode: 0, data: { url: `http://${LOOPBACK_HOST}:${port}/#t=${token}`, port, gatewayUrl: withoutUserinfo(gatewayUrl), envFile: context.envFile, distDir }, problems: [] };
}
