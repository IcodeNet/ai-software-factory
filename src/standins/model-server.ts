import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { startChaosServer, type ChaosServer, type ServerFault } from '../chaos/chaos-server';

export interface StandInModelServer {
  /** Base URL to put in `MODEL_<TIER>_URL`; the client adds `/chat/completions`. */
  url: string;
  requests: () => number;
  close: () => Promise<void>;
}

/** Answers every chat request with a fixed, well-formed reply, so a run needs no paid or hosted model. */
export async function startModelServer(reply = 'OK'): Promise<StandInModelServer> {
  let count = 0;
  const server: Server = createServer((request, response) => {
    count += 1;
    request.resume();
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ model: 'stand-in', choices: [{ message: { role: 'assistant', content: reply } }] }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests: () => count,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** The same address shape as the good server, but every answer is one chosen fault. */
export function startFaultyModelServer(fault: ServerFault): Promise<ChaosServer> {
  return startChaosServer(fault);
}
