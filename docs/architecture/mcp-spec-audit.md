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
| SDK | `@modelcontextprotocol/sdk` 1.32.2, which supports up to `2025-11-25` (`SUPPORTED_PROTOCOL_VERSIONS`) |
| Transport | stdio only; no network port is opened |
| Declared capabilities | `tools` only (with `listChanged: true`, set by the SDK) |

In this page, SEP means Specification Enhancement Proposal: the numbered change proposals that the protocol's maintainers publish, which the changelog cites by number. RFC means Request for Comments, the numbered standards of the Internet Engineering Task Force.

How it was checked: the changelog was read line by line, each rule was compared with the code, and the server was run over stdio with raw JSON-RPC requests (an `initialize` request, a request in the new per-request `_meta` form, `server/discover`, `ping`, an unknown tool, bad arguments, extra arguments). Rules the server meets are pinned by `src/mcp/mcp-spec-conformance.test.ts`; each of its describe blocks names the revision and page it covers.

## Summary

The server speaks revision `2025-11-25`, not `2026-07-28`. The new revision removes the `initialize` handshake and makes every request carry its own version and capabilities; the server does not do this yet.

- The changelog lists 26 changes (9 major, 12 minor, 4 deprecations, 1 schema note). Governance and process items (the deprecation policy and the proposal workflow) are not rules for a server and are left out.
- 15 do not apply: they concern HTTP transports, authorisation servers, clients, resources, tasks or elicitation, none of which this stdio, tools-only server has.
- 11 apply. Of these, **5 are met**, **1 is partly met** and **5 are not met**.
- Security items from the revision's tools page: see the second table. 6 are met, 3 are partly met and 1 is not met.

## Changes in 2026-07-28

Evidence paths are relative to the repository root. "Probe" means a raw request sent to `factory mcp` on stdio while writing this page.

### Major changes

| # | Rule | Applies | Meets | Evidence | What would close the gap |
|---|---|---|---|---|---|
| M1 | Remove protocol-level sessions and `Mcp-Session-Id`; list endpoints must not vary per connection (SEP-2567, the proposal that removed sessions) | partly (the header is HTTP only; the list rule applies) | yes | `tools/list` is built once from four fixed registrations, `src/mcp/factory-mcp.ts:110-157`. Test: "should return the same list to a new connection and after other calls". | Nothing. |
| M2 | Stateless: no `initialize` handshake; every request carries `io.modelcontextprotocol/protocolVersion` and `clientCapabilities` in `_meta`; a version mismatch returns `UnsupportedProtocolVersionError` (SEP-2575, the proposal that made the protocol stateless) | yes | no | Probe: the server still answers `initialize` and echoes `2025-11-25`; a `tools/list` carrying the new `_meta` is served by ignoring it, and a request without it is also served, where the revision requires `-32602`. The SDK in use does not know the revision (`node_modules/@modelcontextprotocol/sdk/dist/cjs/types.js:33-35`). | Move to an SDK release that implements `2026-07-28` and keep `initialize` only if dual-era support is wanted. |
| M3 | `server/discover` must be implemented | yes | no | Probe: `server/discover` returns `-32601 Method not found`. | Same SDK move, or answer `server/discover` by hand with `supportedVersions`, `capabilities` and identity. |
| M4 | `subscriptions/listen` replaces the GET stream and `resources/subscribe` | no (it matters only to a server that sends change notifications, and this one sends none) | not applicable | The server never sends `notifications/tools/list_changed`: its four tools are fixed. Note: the SDK still advertises `tools.listChanged: true` (probe), which promises a notification that never comes. | When moving SDK, do not advertise `listChanged`. |
| M5 | Remove `ping`, `logging/setLevel`, `notifications/roots/list_changed`; never emit `notifications/message` without the per-request `logLevel` | yes | partly | Met: no code emits `notifications/message` (no use of the SDK logging call in `src/`). Not met: probe shows `ping` is still answered with `{}`. | Falls away with the SDK move. |
| M6 | Tasks moved to the extension `io.modelcontextprotocol/tasks` | no | not applicable | Every tool lists `execution.taskSupport: "forbidden"` (probe). | None. |
| M7 | Multi round-trip requests replace server-initiated `roots/list`, `sampling/createMessage`, `elicitation/create` | no | not applicable | The server never asks the client for input (no use of those calls in `src/`). | None. |
| M8 | Every result carries `resultType` (`"complete"` or `"input_required"`) | yes | no | Probe: results have no `resultType`. | SDK move. A client must treat a missing field as `"complete"`, so older servers still work with new clients; the gap matters for clients that check strictly. |
| M9 | Remove SSE resumability (`Last-Event-ID`) from Streamable HTTP | no | not applicable | stdio only. | None. |

### Minor changes

| # | Rule | Applies | Meets | Evidence | What would close the gap |
|---|---|---|---|---|---|
| m1 | `extensions` field in capabilities | no (optional) | not applicable | No extension is offered. | None. |
| m2 | Document OpenTelemetry trace context in `_meta` (`traceparent`, `tracestate`, `baggage`) | partly (a convention a server may follow) | no | The server reads no `_meta` and forwards no trace context to the gateway. | Pass `traceparent` through to the gateway request once the tracing work lands. Optional. |
| m3 | Servers SHOULD return tools from `tools/list` in a deterministic order | yes | yes | Fixed registration order, `src/mcp/factory-mcp.ts:110-157`. Test: "should return the same tools in the same order". | Nothing. |
| m4 | `Mcp-Method` and `Mcp-Name` headers on Streamable HTTP; `x-mcp-header` | no | not applicable | stdio only. | None. |
| m5 | `ttlMs` and `cacheScope` on `server/discover`, `tools/list` and other list results | yes | no | Probe: `tools/list` has neither field. | SDK move, or set them in a custom list handler. The tool list is constant, so a long `ttlMs` with `cacheScope: "public"` would be accurate. |
| m6 | Resource not found is `-32602`, not `-32002` | no | not applicable | The server declares no `resources` capability; `resources/*` answer `-32601` (test "should answer a method it does not offer with -32601"). | None. |
| m7 | Authorisation servers SHOULD send `iss`; clients MUST validate it (RFC 9207, [OAuth 2.0 Authorization Server Issuer Identification](https://www.rfc-editor.org/rfc/rfc9207)) | no | not applicable | stdio takes credentials from the environment. | None. |
| m8 | Clients must set `application_type` in Dynamic Client Registration | no | not applicable | Client rule. | None. |
| m9 | Client credentials are bound to the issuing authorisation server | no | not applicable | Client rule. | None. |
| m10 | `inputSchema` and `outputSchema` may use any JSON Schema 2020-12 keyword; `structuredContent` may be any JSON value | partly | yes | The four input schemas are plain objects with typed, bounded fields (probe, `src/mcp/factory-mcp.ts:113,123,133,148`). The SDK writes `$schema` as the older draft-07 dialect on each of them; the keywords used (`type`, `properties`, `required`, length and range bounds, `additionalProperties`) mean the same in draft-07 and 2020-12, so nothing here depends on the dialect. No `outputSchema` or `structuredContent` is used. Test: "should give every tool an object inputSchema". | Nothing. |
| m11 | Remove `notifications/elicitation/complete` and `elicitationId` | no | not applicable | No elicitation. | None. |
| m12 | Error code policy: `-32000` to `-32019` legacy, `-32020` to `-32099` reserved for the specification; new codes `-32020` (`HeaderMismatch`), `-32021` (`MissingRequiredClientCapability`), `-32022` (`UnsupportedProtocolVersion`) | yes | yes | The server emits only the standard codes `-32601` (unknown method) and `-32602` (bad arguments), and none from the reserved range. Test: "should not emit a code from the range reserved for the specification". | Nothing for the policy. `-32021` and `-32022` arrive with M2. |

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
| Authorisation: stdio servers SHOULD NOT follow the HTTP flow and SHOULD take credentials from the environment | met | `readToken` reads `EVENTS_READ_TOKEN` from the shell or settings file on each call, `src/mcp/factory-mcp.ts:37-40`; it goes out only as a header. Tests: "should take the read token from the environment and send it only as a header" and "should never put the read token in the URL, whichever tool is called". | Nothing. |
| Tools: validate all tool inputs (MUST); input errors are tool errors with `isError` | met | Zod schemas with types and bounds at `src/mcp/factory-mcp.ts:113,123,133,148`; the SDK rejects bad input before the handler runs and returns `isError: true` with the argument named. Nine bad inputs are tested, each with no gateway call. Every argument object is closed (`z.strictObject`), so an argument a tool does not take is refused, not dropped. `definition_validate` also confines paths (`definitionPathProblem`, line 79). | Nothing. |
| Tools: implement access controls (MUST) | partly met | No per-tool or per-caller control. Access rests on who can start the process (the chat app runs it as the user), the shared read token, a loopback-only gateway address (`src/cli/commands/mcp.ts:36`) and the fact that no tool writes. | Decide whether a per-tool allow list is wanted before any write tool is added (ADR 0133 already requires its own decision for writes). |
| Tools: rate limit tool invocations (MUST) | met | A token bucket for the whole server process (`src/mcp/rate-limit.ts`), checked before every tool handler (`limited`, `src/mcp/factory-mcp.ts:103`). It allows a burst of up to `MCP_TOOL_CALLS_PER_MINUTE` calls (default 60, blank means 60), then that many a minute on average: it starts full and refills evenly, counted in whole units so repeated refills do not drift. Over the limit the tool returns an error that names the limit and the seconds to wait, and the gateway is not called. It holds two numbers, so memory does not grow with the number of calls. Each call still makes at most one gateway read with a 10 second timeout (`TIMEOUT_MS`, line 15) and no redirects. Tests: "MCP 2026-07-28, server/tools: Security Considerations (rate limit tool invocations)" and `src/mcp/rate-limit.test.ts`, which use an injected clock. | Nothing. The limit is per process, not per caller: a stdio server has one caller. |
| Tools: sanitise tool outputs (MUST) | partly met | Text copied from tickets and runs is led by a fixed untrusted-data line (`UNTRUSTED_NOTE`, line 67; [ADR 0127](../decisions/0127-untrusted-ticket-text-in-prompts.md)), and the gateway masks secrets, token shapes and email addresses before it stores it (`src/events/redact.ts`). The server does not itself filter or cap the size of a gateway body. | A size cap on what is returned. Follow-up; held as an `it.todo`. |
| Tool annotations are untrusted unless from a trusted server; servers describe behaviour | met | `readOnlyHint`, `destructiveHint`, `idempotentHint` and `openWorldHint` are set on all four tools (`READ_ONLY` and `LOCAL_READ_ONLY`, lines 16-18). `openWorldHint` is `false` on all of them: the three gateway tools call only the gateway on this machine, which `src/cli/commands/mcp.ts:36` enforces, and `definition_validate` reads a local file. Tests: "should declare every tool read-only, not destructive and idempotent when annotations are listed" and "should say the three gateway tools reach no open world…". | Nothing. |
| Tool input schemas are closed (`additionalProperties: false`); a tool with no parameters uses the recommended closed form | met | All four tools take `z.strictObject(...)` (`noParameters`, line 31, for `waiting_on_you`; the others inline), so each lists with `additionalProperties: false` and an argument it does not take is refused with an `isError` result that carries `-32602`, not dropped, with no gateway call. `job_status` still requires `ticket`; `days` and `file` stay optional. Tests: "should close the schema of" each tool, "should refuse an argument" the tool does not take (each name stands in for the tool under test), and "should still answer valid calls to the closed tools…". | Nothing. |
| Unknown tool is a protocol error (`-32602`) | not met | Probe: an unknown tool returns a normal result with `isError: true` and the text `MCP error -32602: Tool nope not found`, not a JSON-RPC error. This is how SDK 1.32.2 behaves (`dist/cjs/server/mcp.js:157`). | SDK move or a custom handler. Follow-up. |
| `listChanged` is declared only when the server sends the notification | partly met | Declared `true` by the SDK (probe), never sent. See M4. | Same SDK move. |
| stdio: nothing but valid MCP messages on stdout | met | `mcpCommand` prints nothing and the guide requires `--silent`; test "should serve the tools and print nothing on stdout when started" in `src/cli/commands/mcp.test.ts`. | Nothing. |

## Follow-ups

Built since the first version of this page: the rate limit, the annotation fix and the closed argument schemas of all four tools (see the second table).

Still to do:

1. **Move to an SDK release that implements `2026-07-28`** (closes M2, M3, M5, M8, m5, the unknown-tool rule and the `listChanged` note in one step). Needs its own decision on whether to keep serving `2025-11-25` clients, since a legacy client cannot reach a server that has dropped `initialize`. That decision is proposed in [ADR 0142](../decisions/0142-mcp-protocol-revision-2026-07-28.md), so the move is not started here.
2. Cap the size of a returned gateway body. This also needs a decision on the cap and on what a truncated answer says, so it belongs with the ADR above or its own.
3. Pass `traceparent` through to the gateway (m2), after the tracing export work.

The nine revision gaps (the SDK-move items above) and the two security follow-ups (the body-size cap and `traceparent`) are held as `it.todo` entries at the end of `src/mcp/mcp-spec-conformance.test.ts`, eleven in all. They show in every test run, and each becomes a real test when it is closed.

## When to repeat this audit

When the specification publishes a newer dated revision, or when `@modelcontextprotocol/sdk` is upgraded. The test `should list the revision 2025-11-25 as supported and not yet 2026-07-28` fails when the SDK gains the new revision, which is the prompt to re-run the probes above and update this page.
