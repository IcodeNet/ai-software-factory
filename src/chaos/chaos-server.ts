import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

/** Every way a model endpoint can misbehave. `stall-body` sends headers and then goes quiet, which is a different path from `silent`. */
export const SERVER_FAULTS = ['unauthorized', 'forbidden', 'not-found', 'server-error', 'too-many', 'html', 'truncated-json', 'empty-body', 'wrong-shape', 'no-choices', 'reset', 'silent', 'stall-body'] as const;
export type ServerFault = (typeof SERVER_FAULTS)[number];

export interface ChaosServer {
  url: string;
  requests: () => number;
  close: () => Promise<void>;
}

const JSON_TYPE = { 'content-type': 'application/json' };

function misbehave(fault: ServerFault, response: ServerResponse, request: IncomingMessage): void {
  switch (fault) {
    case 'unauthorized':
      response.writeHead(401, JSON_TYPE).end('{"error":"invalid key"}');
      return;
    case 'forbidden':
      response.writeHead(403, JSON_TYPE).end('{"error":"forbidden"}');
      return;
    case 'not-found':
      response.writeHead(404, { 'content-type': 'text/html' }).end('<html>Not Found</html>');
      return;
    case 'server-error':
      response.writeHead(500, { 'content-type': 'text/plain' }).end('boom');
      return;
    case 'too-many':
      response.writeHead(429, { 'retry-after': '0', 'content-type': 'text/plain' }).end('slow down');
      return;
    case 'html':
      response.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><title>Sign in</title>');
      return;
    case 'truncated-json':
      response.writeHead(200, JSON_TYPE).end('{"choices":[{"message":{"content":"hel');
      return;
    case 'empty-body':
      response.writeHead(200, JSON_TYPE).end('');
      return;
    case 'wrong-shape':
      response.writeHead(200, JSON_TYPE).end('{"choices":"not a list"}');
      return;
    case 'no-choices':
      response.writeHead(200, JSON_TYPE).end('{"choices":[]}');
      return;
    case 'reset':
      request.socket.destroy();
      return;
    case 'silent':
      return;
    case 'stall-body':
      response.writeHead(200, { 'content-type': 'application/json', 'content-length': '500' });
      response.write('{"choices":[');
      return;
  }
}

/** A tiny local server that answers every request with one chosen fault. Real sockets, so the real client code runs. */
export async function startChaosServer(fault: ServerFault): Promise<ChaosServer> {
  let count = 0;
  const server: Server = createServer((request, response) => {
    count += 1;
    request.resume();
    misbehave(fault, response, request);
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
