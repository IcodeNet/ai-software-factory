# MCP specification audit: revision 2026-07-28

This page checks the factory MCP server (`factory mcp`, [ADR 0133](../decisions/0133-read-only-factory-mcp-server.md), [guide](../guide/factory-mcp.md)) against the latest revision of the Model Context Protocol (MCP) specification. It lists each change the revision made against the one before it, says whether the change applies to a server like this one, and says whether the server meets it. Nothing is rounded up: a rule is "yes" only when a test or a line of code shows it.

## What was audited

| Item | Value |
|---|---|
| Revision audited | `2026-07-28` (the newest dated revision; `draft` is not a release) |
| Previous revision | `2025-11-25` |
| Source | `modelcontextprotocol/modelcontextprotocol`, folder `docs/specification/2026-07-28/`, page `changelog.mdx` |
| Commit read | `4f01812225e7f3862d9ebf19de6b8e173e253102` (default branch, 18 December 2026); the revision's pages last changed at `2bbace557bbf2cb5d03d6f9b48905415cd7607b0` |
| Server code | `src/mcp/factory-mcp.ts`, `src/cli/commands/mcp.ts` |
| SDK | `@modelcontextprotocol/server` 2.6.0 (Apache-2.0), served with `serveStdio(factory, { legacy: 'serve' })`, so it serves `2025-11-25` and `2026-07-28` ([ADR 0142](../decisions/0142-mcp-protocol-revision-2026-07-28.md)). Before that move: `@modelcontextprotocol/sdk` 1.32.2, which stopped at `2025-11-25`. |
| Transport | stdio only; no network port is opened |
| Declared capabilities | `tools` only, with `listChanged: false` |

In this page, SEP means Specification Enhancement Proposal: the numbered change proposals that the protocol's maintainers publish, which the changelog cites by number. RFC means Request for Comments, the numbered standards of the Internet Engineering Task Force.

How it was checked: the changelog was read line by line, each rule was compared with the code, and the server was run over stdio with raw JSON-RPC requests (an `initialize` request, a request in the new per-request `_meta` form, `server/discover`, `ping`, an unknown tool, bad arguments, extra arguments); the probes were run again after the move to the version 2 SDK, and the ones that matter are now tests. Rules the server meets are pinned by `src/mcp/mcp-spec-conformance.test.ts`; each of its describe blocks names the revision and page it covers.

## Summary

The server serves both revisions, `2025-11-25` and `2026-07-28`, from one factory ([ADR 0142](../decisions/0142-mcp-protocol-revision-2026-07-28.md), option (b)). A client that opens with `initialize` is served as before; a client that opens with `server/discover`, or with a request that carries the version and capabilities in `_meta`, is served the new revision with no handshake.

- The changelog lists 26 changes (9 major, 12 minor, 4 deprecations, 1 schema note). Governance and process items (the deprecation policy and the proposal workflow) are not rules for a server and are left out.
- 15 do not apply: they concern HTTP transports, authorisation servers, clients, resources, tasks or elicitation, none of which this stdio, tools-only server has.
- 11 apply. Of these, **10 are met** and **1 is not met**: m2, trace context in `_meta`, which is optional.
- Security items from the revision's tools page: see the second table. 8 are met and 2 are partly met (access controls, and a size cap on tool output). None is unmet.
- Not yet checked against a real chat app: what Claude Code and Claude Desktop send first. That is the condition kept open in ADR 0142, so the tests speak to the server as the SDK's own client does, and with raw requests, and not as either app does.

## Changes in 2026-07-28

Evidence paths are relative to the repository root. "Probe" means a raw request sent to `factory mcp` on stdio while writing this page.

### Major changes

| # | Rule | Applies | Meets | Evidence | What would close the gap |
|---|---|---|---|---|---|
| M1 | Remove protocol-level sessions and `Mcp-Session-Id`; list endpoints must not vary per connection (SEP-2567, the proposal that removed sessions) | partly (the header is HTTP only; the list rule applies) | yes | `tools/list` is built once from four fixed registrations, `src/mcp/factory-mcp.ts`, where each connection gets a server built from the same four registrations. Test: "should return the same list to a new connection and after other calls". | Nothing. |
| M2 | Stateless: no `initialize` handshake; every request carries `io.modelcontextprotocol/protocolVersion` and `clientCapabilities` in `_meta`; a version mismatch returns `UnsupportedProtocolVersionError` (SEP-2575, the proposal that made the protocol stateless) | yes | yes | A request that carries the `_meta` is served with no `initialize`; once a connection has opened that way, a request without it is refused with `-32602`; an unsupported version gets `-32022` with `supported: ["2026-07-28"]`. A client that opens with `initialize` is still served in `2025-11-25` (`serveStdio(factory, { legacy: 'serve' })`, `src/cli/commands/mcp.ts`; [ADR 0142](../decisions/0142-mcp-protocol-revision-2026-07-28.md)). Tests: "both eras are served from one factory" in `src/mcp/mcp-spec-conformance.test.ts` and, over a spawned process, `src/mcp/factory-mcp-stdio.test.ts`. | Nothing. The `2025-11-25` opening is kept on purpose; a first request with neither `initialize` nor `_meta` is served as a `2025-11-25` opening. |
| M3 | `server/discover` must be implemented | yes | yes | `server/discover` with the `_meta` envelope returns `supportedVersions`, `capabilities`, the server identity (`_meta` key `io.modelcontextprotocol/serverInfo`), `resultType`, `ttlMs` and `cacheScope`. A bare `server/discover` with no `_meta` returns `-32601`, so a client that probes without the envelope falls back to `initialize`. Test: "should answer server/discover with the supported version, the capabilities and the server identity". | Nothing. `supportedVersions` lists only `2026-07-28`, although `2025-11-25` is also served through `initialize` (a finding of ADR 0142). |
| M4 | `subscriptions/listen` replaces the GET stream and `resources/subscribe` | no (it matters only to a server that sends change notifications, and this one sends none) | not applicable | The server never sends `notifications/tools/list_changed`: its four tools are fixed, and it declares `tools.listChanged: false` in both revisions (tests "should declare listChanged false"). | None. |
| M5 | Remove `ping`, `logging/setLevel`, `notifications/roots/list_changed`; never emit `notifications/message` without the per-request `logLevel` | yes | yes | No code emits `notifications/message` (no use of the SDK logging call in `src/`). `ping` is answered with `{}` on a `2025-11-25` connection, which is correct for that revision, and refused with `-32601` on a `2026-07-28` connection. Test: "should still answer ping on a 2025-11-25 connection and refuse it with -32601 on a 2026-07-28 connection". | Nothing. |
| M6 | Tasks moved to the extension `io.modelcontextprotocol/tasks` | no | not applicable | No tool lists an `execution` field in either revision: a raw `tools/list` returns only `name`, `title`, `description`, `inputSchema` and `annotations` (probe). Under SDK 1.32.2 every tool listed `execution.taskSupport: "forbidden"`; SDK 2.6.0 leaves the field out, and the server offers no tasks either way. | None. |
| M7 | Multi round-trip requests replace server-initiated `roots/list`, `sampling/createMessage`, `elicitation/create` | no | not applicable | The server never asks the client for input (no use of those calls in `src/`). | None. |
| M8 | Every result carries `resultType` (`"complete"` or `"input_required"`) | yes | yes | Every `2026-07-28` result carries `resultType: "complete"` (the SDK adds it); a `2025-11-25` result carries none, as that revision defines. Tests: "should carry resultType complete" on `tools/list` and `tools/call`. | Nothing. |
| M9 | Remove SSE resumability (`Last-Event-ID`) from Streamable HTTP | no | not applicable | stdio only. | None. |

### Minor changes

| # | Rule | Applies | Meets | Evidence | What would close the gap |
|---|---|---|---|---|---|
| m1 | `extensions` field in capabilities | no (optional) | not applicable | No extension is offered. | None. |
| m2 | Document OpenTelemetry trace context in `_meta` (`traceparent`, `tracestate`, `baggage`) | partly (a convention a server may follow) | no | The server reads no `_meta` and forwards no trace context to the gateway. The SDK's `openTelemetry` option is left off ([ADR 0142](../decisions/0142-mcp-protocol-revision-2026-07-28.md)). | Pass `traceparent` through to the gateway request once the tracing work lands ([ADR 0141](../decisions/0141-tracing-names-pinned-before-export.md)). Optional. |
| m3 | Servers SHOULD return tools from `tools/list` in a deterministic order | yes | yes | Fixed registration order, `src/mcp/factory-mcp.ts`. Test: "should return the same tools in the same order". | Nothing. |
| m4 | `Mcp-Method` and `Mcp-Name` headers on Streamable HTTP; `x-mcp-header` | no | not applicable | stdio only. | None. |
| m5 | `ttlMs` and `cacheScope` on `server/discover`, `tools/list` and other list results | yes | yes | `tools/list` and `server/discover` carry `ttlMs: 3600000` and `cacheScope: "public"` in the `2026-07-28` revision (`TOOL_LIST_CACHE_HINT` in `src/mcp/factory-mcp.ts`, which explains the value). The `2025-11-25` revision has no such fields. Test: "should carry resultType complete, ttlMs, cacheScope and the server identity in _meta on tools/list". | Nothing. Review the value whenever a tool is added. |
| m6 | Resource not found is `-32602`, not `-32002` | no | not applicable | The server declares no `resources` capability; `resources/*` answer `-32601` (test "should answer a method it does not offer with -32601"). | None. |
| m7 | Authorisation servers SHOULD send `iss`; clients MUST validate it (RFC 9207, [OAuth 2.0 Authorization Server Issuer Identification](https://www.rfc-editor.org/rfc/rfc9207)) | no | not applicable | stdio takes credentials from the environment. | None. |
| m8 | Clients must set `application_type` in Dynamic Client Registration | no | not applicable | Client rule. | None. |
| m9 | Client credentials are bound to the issuing authorisation server | no | not applicable | Client rule. | None. |
| m10 | `inputSchema` and `outputSchema` may use any JSON Schema 2020-12 keyword; `structuredContent` may be any JSON value | partly | yes | The four input schemas are plain objects with typed, bounded fields (probe, `src/mcp/factory-mcp.ts:132,142,152,167`). The version 2 SDK writes `$schema` as the 2020-12 dialect on each of them in both revisions (test "should write the input schemas in the JSON Schema 2020-12 dialect"); the keywords used (`type`, `properties`, `required`, length and range bounds, `additionalProperties`) mean the same in either dialect. No `outputSchema` or `structuredContent` is used. Test: "should give every tool an object inputSchema". | Nothing. |
| m11 | Remove `notifications/elicitation/complete` and `elicitationId` | no | not applicable | No elicitation. | None. |
| m12 | Error code policy: `-32000` to `-32019` legacy, `-32020` to `-32099` reserved for the specification; new codes `-32020` (`HeaderMismatch`), `-32021` (`MissingRequiredClientCapability`), `-32022` (`UnsupportedProtocolVersion`) | yes | yes | The server's own code emits only the standard codes `-32601` (unknown method) and `-32602` (bad arguments), and no other code from the reserved range. Test: "should not emit a code from the range reserved for the specification". The one reserved-range code a client can see is `-32022`, which the SDK sends for an unsupported version (M2); the specification defines it, so the policy allows it. | Nothing. |

### Deprecations and schema note

| # | Rule | Applies | Meets | Evidence | What would close the gap |
|---|---|---|---|---|---|
| d1 | Roots, Sampling and Logging are deprecated; new implementations should not add them | yes | yes | Capabilities are `tools` only. Test: "should declare only the tools capability". | Nothing. |
| d2 | HTTP+SSE transport deprecated | no | not applicable | stdio only. | None. |
| d3 | `includeContext` values `thisServer` and `allServers` deprecated | no | not applicable | No sampling. | None. |
| d4 | Dynamic Client Registration deprecated in favour of Client ID Metadata Documents | no | not applicable | No authorisation server. | None. |
| s1 | `schema.json` numeric `minimum`, `maximum`, `default` are numbers, not only integers | no | not applicable | Schema generation detail; the server uses none of these as protocol types. | None. |

## Security and tool rules checked against the same revision

These come from the revision's `server/tools` and `basic/authorization` pages. Most were not changed by it, but a server audit that leaves them out would say little about safety. Status is stated as the rule reads.

| Rule | Status | Evidence | What would close the gap |
|---|---|---|---|
| Authorisation: stdio servers SHOULD NOT follow the HTTP flow and SHOULD take credentials from the environment | met | `readToken` reads `EVENTS_READ_TOKEN` from the shell or settings file on each call, `src/mcp/factory-mcp.ts:36-40`; it goes out only as a header. Tests: "should take the read token from the environment and send it only as a header" and "should never put the read token in the URL, whichever tool is called". | Nothing. |
| Tools: validate all tool inputs (MUST); input errors are tool errors with `isError` | met | Zod schemas with types and bounds at `src/mcp/factory-mcp.ts:132,142,152,167`; the SDK rejects bad input before the handler runs and returns `isError: true` with `Input validation error: Invalid arguments for tool <name>:` and the argument named (version 1 put `MCP error -32602:` in front of that text; version 2 does not). Nine bad inputs are tested, each with no gateway call. Every argument object is closed (`z.strictObject`), so an argument a tool does not take is refused, not dropped. `definition_validate` also confines paths (`definitionPathProblem`, line 79). | Nothing. |
| Tools: implement access controls (MUST) | partly met | No per-tool or per-caller control. Access rests on who can start the process (the chat app runs it as the user), the shared read token, a loopback-only gateway address (`src/cli/commands/mcp.ts:35`) and the fact that no tool writes. | Decide whether a per-tool allow list is wanted before any write tool is added (ADR 0133 already requires its own decision for writes). |
| Tools: rate limit tool invocations (MUST) | met | A token bucket for the whole server process (`src/mcp/rate-limit.ts`), checked before every tool handler (`limited`, `src/mcp/factory-mcp.ts:122`). It allows a burst of up to `MCP_TOOL_CALLS_PER_MINUTE` calls (default 60, blank means 60), then that many a minute on average: it starts full and refills evenly, counted in whole units so repeated refills do not drift. Over the limit the tool returns an error that names the limit and the seconds to wait, and the gateway is not called. It holds two numbers, so memory does not grow with the number of calls. Each call still makes at most one gateway read with a 10 second timeout (`TIMEOUT_MS`, line 15) and no redirects. Tests: "MCP 2026-07-28, server/tools: Security Considerations (rate limit tool invocations)" and `src/mcp/rate-limit.test.ts`, which use an injected clock. | Nothing. The limit is per process, not per caller: a stdio server has one caller. |
| Tools: sanitise tool outputs (MUST) | partly met | Text copied from tickets and runs is led by a fixed untrusted-data line (`UNTRUSTED_NOTE`, line 67; [ADR 0127](../decisions/0127-untrusted-ticket-text-in-prompts.md)), and the gateway masks secrets, token shapes and email addresses before it stores it (`src/events/redact.ts`). When the gateway answers with an error code, its `error` text is put on one line with the read token and any credential after `Bearer`, `Basic` or `Token` masked (`safeGatewayError`, `src/mcp/safe-text.ts`; test "should keep the token out of the tool result when the gateway echoes the Authorization header in its error"). The server does not otherwise filter or cap the size of a gateway body. | A size cap on what is returned. Follow-up; held as an `it.todo`. |
| Tool annotations are untrusted unless from a trusted server; servers describe behaviour | met | `readOnlyHint`, `destructiveHint`, `idempotentHint` and `openWorldHint` are set on all four tools (`READ_ONLY` and `LOCAL_READ_ONLY`, lines 16-18). `openWorldHint` is `false` on all of them: the three gateway tools call only the gateway on this machine, which `src/cli/commands/mcp.ts:35` enforces, and `definition_validate` reads a local file. Tests: "should declare every tool read-only, not destructive and idempotent when annotations are listed" and "should say the three gateway tools reach no open world…". | Nothing. |
| Tool input schemas are closed (`additionalProperties: false`); a tool with no parameters uses the recommended closed form | met | All four tools take `z.strictObject(...)` (`noParameters`, line 31, for `waiting_on_you`; the others inline), so each lists with `additionalProperties: false` and an argument it does not take is refused with an `isError` result (`Input validation error: Invalid arguments for tool <name>: Unrecognized key: "<key>"`), not dropped, with no gateway call. `job_status` still requires `ticket`; `days` and `file` stay optional. Tests: "should close the schema of" each tool, "should refuse an argument" the tool does not take (each name stands in for the tool under test), and "should still answer valid calls to the closed tools…". | Nothing. |
| Unknown tool is a protocol error (`-32602`) | met | An unknown tool returns the JSON-RPC error `-32602` with `Tool nope not found`, in both revisions, and no result. Test: "should answer an unknown tool with the protocol error -32602, not a tool result with isError, in both eras". Under SDK 1.32.2 it was a result with `isError`. | Nothing. |
| `listChanged` is declared only when the server sends the notification | met | Declared `false` in both revisions (`createFactoryMcpServer`), and never sent. Tests: "should declare listChanged false". | Nothing. |
| stdio: nothing but valid MCP messages on stdout | met | `mcpCommand` prints nothing and the guide requires `--silent`; test "should serve the tools and print nothing on stdout when started" in `src/cli/commands/mcp.test.ts`. | Nothing. |

## Follow-ups

Built since the first version of this page: the rate limit, the annotation fix, the closed argument schemas of all four tools, and the move to the version 2 SDK that serves both revisions (M2, M3, M5, M8, m5, the unknown-tool rule and the `listChanged` note), all in the tables above.

Still to do:

1. **Run Claude Code and Claude Desktop, one real run each, against a build, and write down what each sent first.** This is the condition on which ADR 0142 was accepted. It is the owner's check and is not done.
2. Cap the size of a returned gateway body. This needs a decision on the cap and on what a truncated answer says.
3. Pass `traceparent` through to the gateway (m2), after the tracing export work. The SDK's `openTelemetry` option is off.
4. Move to serving `2026-07-28` only (`legacy: 'reject'`) as its own decision, once every client the team uses has been seen opening with the new revision for a full release cycle (ADR 0142).

The two follow-ups with no test yet (the body-size cap and `traceparent`) are held as `it.todo` entries at the end of `src/mcp/mcp-spec-conformance.test.ts`. They show in every test run, and each becomes a real test when it is closed.

## When to repeat this audit

When the specification publishes a newer dated revision, or when `@modelcontextprotocol/server` is upgraded. The tests "should serve the 2025-11-25 era to a client that opens with initialize and the 2026-07-28 era to one that opens with server/discover" and "should answer an unsupported version with -32022" fail if the SDK stops serving either revision, which is the prompt to re-run the probes above and update this page.
