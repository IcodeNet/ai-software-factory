import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import type { McpServerFactory } from '@modelcontextprotocol/server';
import { serveStdio, type ServeStdioOptions } from '@modelcontextprotocol/server/stdio';

/** The two protocol revisions the factory MCP server serves: the 2025 era opens with `initialize`, the 2026 era with a request that carries its own version in `_meta`. */
export const ERAS = [
  { name: '2025-11-25', versionNegotiation: { mode: 'legacy' } },
  { name: '2026-07-28', versionNegotiation: { mode: { pin: '2026-07-28' } } },
] as const;

export type Era = (typeof ERAS)[number];

/** A client joined to `serveStdio` through an in-memory pair, so a test speaks the real protocol, and the real era choice, without a child process. */
export async function makeMockMcpClient(factory: McpServerFactory, era: Era = ERAS[0]): Promise<Client> {
  return makeMockServe(era).connectTo(factory);
}

/**
 * A stand-in for `serveStdio` that is handed to `mcpCommand`: it serves over an in-memory pair, records the options the
 * command passed, and joins a client to it. `client()` resolves once the client has connected.
 */
export function makeMockServe(era: Era = ERAS[0]) {
  const clients: Promise<Client>[] = [];
  const optionsSeen: (ServeStdioOptions | undefined)[] = [];
  const connectTo = async (factory: McpServerFactory, options?: ServeStdioOptions): Promise<Client> => {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    serveStdio(factory, { ...options, transport: serverSide });
    const client = new Client({ name: 'acme-test-client', version: '0.0.0' }, { versionNegotiation: era.versionNegotiation });
    await client.connect(clientSide);
    return client;
  };
  const serve = ((factory: McpServerFactory, options?: ServeStdioOptions) => {
    optionsSeen.push(options);
    clients.push(connectTo(factory, options));
    return { close: () => Promise.resolve() };
  }) as typeof serveStdio;
  return { serve, connectTo: (factory: McpServerFactory) => connectTo(factory, { legacy: 'serve' }), client: () => clients[0] ?? Promise.reject(new Error('serve was not called')), optionsSeen };
}

/** A fake fetch that answers every call with one JSON body and status. */
export function makeMockFetch(body: unknown, status = 200): typeof fetch & { calls: { url: string; init: RequestInit | undefined }[] } {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const fake = (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    return Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }));
  };
  return Object.assign(fake, { calls });
}
