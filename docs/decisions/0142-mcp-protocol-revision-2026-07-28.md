# 0142. Moving the factory MCP server to protocol revision 2026-07-28

- **Status:** accepted
- **Date:** 2026-12-20
- **Decided by:** the owner, on 20 December 2026, choosing option (b).
- **Condition kept as a follow-up:** one real run each of Claude Code and Claude Desktop against the build, writing down what each sent first. That check is not done. Until it is, every line under "What clients are likely to send" stays **unverified**.

## Context

The Context and Options sections describe the state before this decision: where they say the server speaks `2025-11-25` only, that is how it was then.

**Terms used here.**
- An **ADR** (architecture decision record) is a short page that records one design decision and why it was made.
- The **SDK** (software development kit) is the MCP library the server is built on.
- **stdio** means the chat app starts the server as a child process and the two talk over its standard input and output.
- A **protocol revision** is a dated version of the MCP specification.
- `initialize` is the opening handshake that older revisions require before any other request.
- `-32601` (method not found), `-32602` (invalid parameters) and `-32022` (unsupported protocol version) are JSON-RPC error codes, the numbers a server sends back when it refuses a request.
- Audit ids such as M2 or m5 are row names on [the audit page](../architecture/mcp-spec-audit.md): a capital M marks a major change in the revision's changelog and a small m a minor one.
- `it.todo` marks a test that is planned but not yet written; it shows in every test run.

The factory MCP server (`factory mcp`, [ADR 0133](0133-read-only-factory-mcp-server.md)) speaks revision `2025-11-25` of the Model Context Protocol (MCP). The newest dated revision is `2026-07-28`. [The audit](../architecture/mcp-spec-audit.md) checked the server against it and found five rules that apply to a stdio, tools-only server and are not met. These five are the gaps this ADR is about; options (b) and (c) also close three smaller audit items (M5, the `listChanged` note and the unknown-tool row), listed under each option:

1. **Stateless requests with no `initialize` (audit row M2).** The new revision removes the `initialize` handshake. Every request carries its protocol version and the client's capabilities in `_meta`, and a request without them is refused with `-32602`. The server still answers `initialize` and serves requests that lack the fields.
2. **`server/discover` (M3).** Servers must implement it. It returns the supported versions, capabilities and identity. The server answers `-32601`.
3. **`resultType` (M8).** Every result carries `resultType`, `"complete"` or `"input_required"`. The server's results carry neither. A client must treat a missing field as `"complete"`, so only a strict client notices.
4. **`ttlMs` and `cacheScope` (m5).** List results and the discover result say how long a client may cache them and for whom. The tool list is constant, so a long lifetime would be accurate. The server sends neither field.
5. **Trace context in `_meta` (m2).** The revision documents `traceparent`, `tracestate` and `baggage` as `_meta` keys. This is a convention a server may follow, not a requirement. The server reads no `_meta`.

Closing the first four by hand means writing a second protocol layer next to the SDK. That is the work ADR 0133 chose the SDK to avoid. Closing them with the SDK needs a release that implements the revision, and that is the fact that decides whether this work can start.

### What the SDK offers

Checked on 20 December 2026 against the npm registry and the SDK's Git tags (`modelcontextprotocol/typescript-sdk`).

| Package line | Latest | Knows `2026-07-28`? |
| --- | --- | --- |
| `@modelcontextprotocol/sdk` (version 1, the one the factory uses) | 1.32.3, published 17 December 2026 | **No.** `SUPPORTED_PROTOCOL_VERSIONS` in `src/types.ts` lists `2025-11-25`, `2025-06-18`, `2025-03-26`, `2024-11-05` and `2024-10-07`. The string `2026-07-28` appears nowhere in its `src/` folder, and its README says support for that revision is not planned for 1.x and lives in version 2. No 1.x release has it, so the move needs the new package names. |
| `@modelcontextprotocol/server` and `@modelcontextprotocol/client` (version 2, new package names) | 2.6.0, published 17 December 2026 | **Yes.** |

**The first release that supports `2026-07-28` is `@modelcontextprotocol/server` 2.0.0-beta.1** (published 30 June 2026), which carries the revision's types and the first serving entry points. **The first stable release is 2.0.0** (published 27 July 2026, the day before the revision's date). The current release, 2.6.0, is what this ADR proposes to adopt. Version 2.0.0-beta.1 is named only because the question was which release comes first; a prerelease is not a candidate.

What matters for the choice:

- The version 2 line is built to serve both revisions. Its documentation names two behaviour families, called eras: `legacy` (`2024-10-07` to `2025-11-25`, opens with `initialize`) and `modern` (`2026-07-28`, no `initialize`, `server/discover`, a `_meta` envelope on each request).
- For a stdio server the entry is `serveStdio(factory)` from `@modelcontextprotocol/server/stdio`. It replaces `server.connect(new StdioServerTransport())`. The opening exchange pins the connection to one era. The factory receives that era. The option `legacy: 'serve'` (the default) also serves `2025-11-25` clients; `legacy: 'reject'` answers a `2025` opening with `-32022` (unsupported protocol version) naming the one revision served and keeps the connection open for a modern opening.
- `LATEST_PROTOCOL_VERSION` in the version 2 core package is still `'2025-11-25'`, because the SDK treats the new revision as an opt-in era and not as its default. A test that asks whether a version list contains `2026-07-28`, like the one the audit relies on, would not show whether the era is being served. The tests have to speak to the server in each era.
- On the server side, the SDK stamps `resultType`, `ttlMs` and `cacheScope` itself when it serves the new revision. It defaults to `ttlMs: 0` and `cacheScope: 'private'`, the most conservative policy; a `cacheHints` server option sets real values. A constant tool list could carry a long lifetime.
- The SDK has an `openTelemetry: true` option (present in 2.6.0; the release that added it is **unverified**) that carries W3C trace context in `params._meta`. It is off by default.
- It still advertises `tools.listChanged: true` unless the server sets it, so the audit's note on M4 is not closed by the move alone. The server has to declare `listChanged: false`.
- The package ships CommonJS and ESM builds (`require` and `import` entries), needs Node 20 or later (the factory needs 22.12), and needs `zod` 4.2 or later (the factory has 4.6.7). Its licence is Apache-2.0; version 1 is MIT. Both are permissive.
- Version 1 is still being patched (1.32.3 came out three days before this ADR), so staying on it is a real option and not a dead end.

Things not confirmed by reading the SDK, and so **unverified**: whether the version 2 server answers an unknown tool name with a protocol error (the audit's `-32602` row), and whether its `serveStdio` keeps `ping` working for `2025` connections only. Both are for the build to check with the probes the audit describes.

### What clients are likely to send

None of this could be confirmed against the clients' own code or documentation for this ADR. Every statement in this section is **unverified** and has to be checked with a real client before the decision is accepted.

- **Claude Code and Claude Desktop.** Anthropic has published a post titled "Bringing MCP 2026-07-28 to Claude". Its content was not read for this ADR, so what these clients send over stdio today (an `initialize` request, a `server/discover` probe first, or either depending on the version) is **unverified**. The likely cases are an `initialize` request from a client that has not moved yet, and a `server/discover` probe followed by a fall-back to `initialize` from a client that has.
- **Other MCP hosts.** The same: **unverified**. The specification's stdio rules say a client that supports both eras should probe with `server/discover` first and fall back to `initialize` on any error that is not a recognised modern error, or on silence. A client that supports only the old era sends `initialize` and nothing else. A client that supports only the new era sends `server/discover` or a request with `_meta` and does not fall back.
- **Clients built with the version 2 SDK.** Their default is the `2025` handshake with no probe; `versionNegotiation: { mode: 'auto' }` probes with `server/discover`. Those two facts are from the SDK's documentation, which is evidence about SDK clients only and not about any host application.

The specification's compatibility matrix gives the outcome for each pairing. A modern-only client and a legacy-only server fail. A legacy-only client and a modern-only server fail, with no way forward for the client. A dual-era server works with every client. That matrix is the reason option (b) exists.

## Decision

Option (b) is accepted: the factory MCP server moves to `@modelcontextprotocol/server` 2.6.0 and serves both revisions, `2025-11-25` and `2026-07-28`, with `serveStdio(factory, { legacy: 'serve' })`. The owner decided this on 20 December 2026.

The condition in the recommendation below, a real run of each chat app the team uses, is kept as a follow-up and is not done. It does not block the release, because the specification's compatibility matrix says a server that serves both revisions works with every client, but it is the only way to turn the **unverified** lines above into facts.

## Options

### (a) Stay on 2025-11-25 until clients move

Keep `@modelcontextprotocol/sdk` 1.x. Change nothing in `src/mcp/`.

- **What clients are likely to send:** an `initialize` request, or a `server/discover` probe that the server answers with `-32601`, which the specification treats as the signal to fall back to `initialize`. Both reach a working server. A client that supports only the new era (and so cannot fall back) cannot use the server at all. **Unverified** for any named host.
- **Risk:** low today and rising with time. Each client that drops the old era becomes unable to use the server, and the first sign is a user report. The sunset of the old era is not dated in the specification. Version 1 may stop receiving fixes (**unverified**; it was patched this week).
- **Test changes:** none. The conformance test that expects `2026-07-28` to be missing from the SDK's list keeps passing and keeps standing guard.
- **Audit rows closed:** none. M2, M3, M8 and m5 stay open, m2 stays open, and the `listChanged` and `ping` notes stay.

### (b) Upgrade the SDK and serve both revisions

Move to `@modelcontextprotocol/server` 2.x, serve with `serveStdio(factory, { legacy: 'serve' })`, and keep the four tools and their descriptions unchanged. The SDK negotiates both eras from one factory, so this option is available.

- **What clients are likely to send:** every case above works. An `initialize` opening gets the `2025-11-25` behaviour exactly as today. A `server/discover` probe or a request with `_meta` gets the `2026-07-28` behaviour. **Unverified** for any named host, but the specification's matrix says a dual-era server works with every pairing, so the exposure is to the SDK and not to the clients.
- **Risk:** medium, and all of it in the move, not in the protocol.
  - The package names and import paths change (`@modelcontextprotocol/sdk/server/mcp.js` and `.../stdio.js` become `@modelcontextprotocol/server` and `@modelcontextprotocol/server/stdio`).
  - The command wires a server object to a transport (`McpConnect` in `src/cli/commands/mcp.ts`); `serveStdio` takes a factory and owns the transport, so that seam changes.
  - A version 2 server object serves one connection at a time (said to date from 2.3.0; **unverified**), so the code must build the server from a factory and not share one.
  - The era a connection lands on is chosen by the client. The server has two behaviours to keep correct, not one.
  - The `listChanged` capability and the unknown-tool answer need explicit checks, as above.
  - The licence line changes from MIT to Apache-2.0.
  - The audit's page and `ADR 0133` name the old package; both need a pointer to this decision.
- **Test changes:**
  - Replace the test that expects `2026-07-28` to be absent from the SDK's list with tests that talk to the server in each era.
  - Run each existing conformance test twice, once through a `2025` connection and once through a `2026` connection. The version 2 client package (as a development dependency) gives both with `versionNegotiation` set to `'legacy'` and to `{ pin: '2026-07-28' }`.
  - Turn the nine `it.todo` entries in `src/mcp/mcp-spec-conformance.test.ts` into real tests. Add raw JSON-RPC probes over a spawned process for what an SDK client hides: `server/discover` with no prior request, a request with no `_meta` refused with `-32602`, an `initialize` request served as before, and the output of the command still being only valid protocol messages on stdout.
  - Add a test that the server declares `listChanged: false` in both eras.
- **Audit rows closed:** M2, M3, M5 for the `2026-07-28` era (a `2025` connection keeps `ping`, which is correct for that era), M8 and m5 (the SDK emits the fields; setting `cacheHints` makes the lifetime accurate), and the `listChanged` note once it is set explicitly. The unknown-tool row closes if the version 2 server answers it as the audit requires (**unverified**). m2 closes if the server turns on the SDK's `openTelemetry` option and the tracing work ([ADR 0141](0141-tracing-names-pinned-before-export.md)) is ready to use it; it is optional.

### (c) Upgrade the SDK and serve only 2026-07-28

As (b), with `serveStdio(factory, { legacy: 'reject' })`.

- **What clients are likely to send:** a `2025` opening gets `-32022` naming `2026-07-28` as the one revision served, and the connection stays open for a modern opening. A client that probes first and supports the new era works. A legacy-only client fails with no fall-forward, and the message it shows may be the only diagnostic. A client that falls back to `initialize` only on `-32601` (and not on any error, as the specification says it should) might report a failure where it should have retried. **Unverified** for any named host, and these are exactly the cases to test with a real one.
- **Risk:** highest for users, lowest for the code. One era to build and test. The cost is every client that has not moved. There is no gradual path: the day the server is released is the day older clients stop working, and the user who finds out is not the one who made the change.
- **Test changes:** as (b), but only the `2026` leg of each test, plus one test that a `2025` opening gets `-32022` with `supported: ["2026-07-28"]` and that the connection then serves a modern request.
- **Audit rows closed:** the same as (b), and M5 completely, because `ping` is gone in every connection.

## Recommendation

*This was the author's recommendation. The owner accepted option (b); see the Decision section.*

Choose **(b)**, and build it now, because a release that supports the revision exists (`@modelcontextprotocol/server` 2.6.0; first stable release 2.0.0).

- It closes four of the five gaps (M2, M3, M8 and m5) in one change, and the fifth (m2, trace context) too if tracing is turned on, while leaving no client behind. Option (a) closes none, and its cost only grows as hosts move. Option (c) trades a smaller test matrix for a failure that users would meet before the team did.
- The factory's server is read-only, has four fixed tools and holds no session state, so it has little to lose by serving two eras. The SDK keeps each era's behaviour behind one factory, so the tool code does not change.
- Do (b) in one pull request that changes the dependency, the command's wiring and the tests together, with the tools untouched. Keep trace context (m2) out of it unless the tracing export is already on, so the pull request stays small.
- Before the ADR is accepted, run one real client of each kind the team uses against a build of (b) over stdio, and write down what each sent first. That turns the **unverified** lines above into facts.
- Move to (c) later, as its own decision, when the evidence in the next section is in.

## Consequences

If (b) is chosen:

- The server answers both revisions. A client that sends `initialize` sees no change. A client that sends `server/discover` or `_meta` is served without a handshake, and gets `resultType`, `ttlMs` and `cacheScope`.
- The audit page's five gaps become met rows, and the nine `it.todo` entries become tests. The audit's "SDK" row, its summary counts and the guide page need updating in the same change.
- The command depends on a different package, with a different licence and a different shape (a factory and not a server object). That is a one-off cost, paid in the same pull request.
- The test suite has two connection eras to cover, so it takes longer and has more cases.
- The tool list gets a cache lifetime. A client may then show an old list for that long after the factory adds a tool. With four fixed tools the cost is small; a longer lifetime should be set only if a new tool is not expected soon, and the setting should be reviewed whenever a tool is added (ADR 0133 already requires its own decision for write tools).
- Version 1 of the SDK drops out of `package.json`. If a security fix lands only in version 1, it no longer reaches this server; the same is true of version 2 fixes for any other server.

## What would make the team revisit this

- A real client of the kind the team uses sends something the server mishandles in either era, or the check before acceptance shows a host that sends `initialize` only after a failed probe in a way (b) does not serve.
- The version 2 SDK changes how `serveStdio` negotiates eras, or drops the `legacy` option.
- Every client the team uses has been seen sending the new era first for a full release cycle. That is the signal to move to (c), and the old era's removal date in the specification (not set at the time of writing) would be the other.
- The old era is removed from the specification or the version 1 line stops receiving fixes. Staying with (a) would then no longer be an option.
- A write tool is proposed. Per-request identity in `_meta` (`clientInfo` is only a SHOULD) is not an access control, so the access-control row in the audit has to be decided first.

## Where it lives in code

- `src/mcp/factory-mcp.ts`: `createFactoryMcpServer` returns the factory that `serveStdio` calls. It builds one server for each connection, declares `tools.listChanged: false` and sets `cacheHints` (`TOOL_LIST_CACHE_HINT`: one hour, public). The rate limiter is built once, outside the factory, so the limit is for the process and not for a connection.
- `src/cli/commands/mcp.ts`: `serveStdio(factory, { legacy: 'serve' })` replaces `McpConnect` and `connectStdio`. `openTelemetry` stays off.
- `src/mcp/mcp-spec-conformance.test.ts`, `src/mcp/factory-mcp.test.ts`, `src/mcp/factory-mcp-stdio.test.ts`, `src/mcp/__mocks__/makeMockMcpClient.mock.ts`, `src/cli/commands/mcp.test.ts`: the tests, each run through both revisions, and raw probes over a spawned process.
- `package.json` and `package-lock.json`: `@modelcontextprotocol/sdk` replaced by `@modelcontextprotocol/server` 2.6.0, and `@modelcontextprotocol/client` 2.6.0 added as a development dependency. Both are Apache-2.0, which the repository's licence is compatible with; the repository has no automated licence check.
- `docs/architecture/mcp-spec-audit.md` and `docs/guide/factory-mcp.md`: the audit's rows and the guide's description of the protocol.

The current state is described in [the audit](../architecture/mcp-spec-audit.md) and in [ADR 0133](0133-read-only-factory-mcp-server.md).

## What the build found

The two items that were **unverified** above were checked against `@modelcontextprotocol/server` 2.6.0 with raw requests over a spawned `factory mcp` process, and are now pinned by tests.

- **An unknown tool name** is answered with a JSON-RPC error, code `-32602` and the message `Tool nope not found`, in both revisions. It is not a tool result with `isError`. The audit row is closed.
- **`ping`** is answered with `{}` on a `2025-11-25` connection and refused with `-32601` on a `2026-07-28` connection. `serveStdio` keeps `ping` for the older revision only, as the specification expects.

Other behaviour seen while building, none of which was in the ADR:

- **A bare `server/discover` is answered with `-32601`.** A discover request is served only when it carries the `2026-07-28` `_meta` envelope, which is what the SDK's own client sends. A request with no `_meta` is read as a `2025` opening, so a client that probes without the envelope falls back to `initialize`, as the specification says it should.
- **`server/discover` does not by itself fix the revision of the connection.** After a discover probe, an `initialize` request is still served in the `2025-11-25` revision. The first request that is neither a probe nor an `initialize` and carries the envelope fixes the connection to `2026-07-28`; from then on a request without `_meta` is refused with `-32602`.
- **A request with no `_meta` and no `initialize`, as the first request, is served** in the `2025-11-25` revision. That is what `legacy: 'serve'` means; `legacy: 'reject'` would answer it with `-32022`.
- **`supportedVersions` in the discover result lists only `2026-07-28`**, and `-32022` carries `supported: ["2026-07-28"]`, even though `2025-11-25` is also served through `initialize`. A client that reads the list as the full set of revisions is told only about the newer one.
- **An argument that fails validation is still a tool result with `isError`, but its text no longer starts with `MCP error -32602:`.** It starts with `Input validation error: Invalid arguments for tool <name>:` and names the argument. The version 1 library added the code to the text; version 2 does not. No wire-level code changed, because the refusal was always a tool result.
- **The tool input schemas now carry `$schema` `https://json-schema.org/draft/2020-12/schema`** in both revisions, where version 1 wrote the draft-07 dialect.
