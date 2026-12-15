# 0133. A read-only factory MCP server

- **Status:** accepted
- **Date:** 2026-12-15

## Context

MCP (Model Context Protocol) is the open standard that lets a chat app or a coding agent call tools that another program offers. Other software factory platforms offer an MCP server so a person can ask their chat app "what is waiting on me?" and an agent can look up its factory without a browser. The factory already answers those questions on read-only gateway routes behind `EVENTS_READ_TOKEN` (ADR 0129): `GET /inbox` (ADR 0132), `GET /metrics/summary` (ADR 0128) and `GET /jobs`. The factory definition is checked by `factory definition validate` (ADR 0126). This is build plan step 9, part 3.

## Decision

1. **A new command, off unless started.** `npm run --silent factory -- mcp` starts an MCP server on stdin and stdout. The chat app or agent starts it as a child process and stops it by closing stdin. Nothing runs while no app has started it, and no port is opened. `--silent` is needed because `npm run` otherwise prints two lines of its own on stdout, which breaks the protocol; `node dist/cli/index.js mcp` after `npm run build` works too.
2. **Four read-only tools**, each with a plain-English description and `readOnlyHint` set:
   - `waiting_on_you` reads `GET /inbox`.
   - `metrics_summary` reads `GET /metrics/summary`, with an optional `days` from 1 to 365.
   - `job_status` reads `GET /jobs?limit=200` and returns the jobs whose id or job key is the value given, or whose key ends in `:<value>`, so a bare ticket key such as `ACME-42` finds the job keyed `tracker:ACME-42`. The gateway has no route for one job, so only the newest 200 jobs are searched; the tool says so when nothing matches.
   - `definition_validate` runs the same check as `factory definition validate` on a local file. It makes no network call.
3. **No write tools.** Approving or rejecting a gate, sending a ticket, stopping a run and resuming a held run stay out. Each of those needs its own token (`GATE_APPROVE_TOKEN`, `WEBHOOK_SECRET`) and leaves an audit trail with a named person. A chat app can call a tool because of text it read, including ticket text the factory treats as untrusted (ADR 0127). A read tool can only show data the person could already see; a write tool could act on that text. Adding writes needs its own decision on who confirms each call.
4. **Same token, same rules as the console.** The server reads `EVENTS_READ_TOKEN` from the shell, then `.env` (or `--file`), on every call, and sends it only as a Bearer header. The gateway address comes from the shell variable `GATEWAY_URL` (default `http://127.0.0.1:3000`), which must be on this machine, as for `factory ui` (ADR 0071), so the token never leaves it. The token is never printed, returned or logged.
5. **Errors a person can act on.** A failed call returns an MCP tool error whose text is one sentence on what went wrong (with the HTTP status when the gateway answered) and one `Fix:` line: a missing token, a token the gateway refused (401), a gateway with its read routes off (404), a gateway that did not answer, or a body that is not JSON.
6. **The MCP SDK is a new runtime dependency.** `@modelcontextprotocol/sdk` (MIT licence, the protocol's own reference library) handles the protocol, the tool input checks and the stdio transport. Writing the JSON-RPC framing and the protocol version handshake by hand would be more code to keep in step with the standard. It is free and runs locally, so the free-by-default rule holds. It brings about 25 packages into `package-lock.json`, most of them for its HTTP transports, which this server does not use.

## Consequences

- Claude Code, Claude Desktop and any other MCP client can read the factory's inbox, metrics and job states, and check a definition file. The guide page [Ask the factory from a chat app](../guide/factory-mcp.md) shows how to connect them.
- A chat app's answer is only as fresh as its last tool call; nothing is pushed to it.
- `job_status` cannot find a job older than the newest 200. A `/jobs/:key` route would remove that limit; it is not needed yet.
- The cost summary (`GET /cost/summary`) is not a tool yet; `metrics_summary` already has the cost per delivered change.
- `definition_validate` reads any file path it is given, relative to the folder the server started in, and returns the schema problems it finds. It runs with the person's own file access, like the command it reuses.

## Where it lives in code

- `src/mcp/factory-mcp.ts`: `createFactoryMcpServer`, the four tools, `matchesJob`.
- `src/cli/commands/mcp.ts`: `mcpCommand` (the loopback check and the stdio transport); `src/cli/run.ts`, `help.ts` and `format.ts` list it.
- Tests: `src/mcp/factory-mcp.test.ts` and `src/cli/commands/mcp.test.ts`, which use a fake fetch and an in-memory MCP client (`src/mcp/__mocks__/makeMockMcpClient.mock.ts`).
