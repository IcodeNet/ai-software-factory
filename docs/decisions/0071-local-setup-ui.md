# 0071. A local setup page and run monitor

- **Status:** accepted
- **Date:** 2026-10-23

## Context

[ADR 0070](0070-setup-cli.md) put every setup operation in functions that return data. People who do not use a terminal still need to set the project up, run the doctor and watch a run. The page must not become a way for another website, or another machine, to read settings or approve work.

## Decision

- Add `factory ui [--port N]` (default 4317). It serves a React bundle from `dist/ui` and a small JSON API under `/api`. `npm run build:ui` makes the bundle with esbuild. `npm run typecheck:ui` checks the page code.
- Bind `127.0.0.1` only. `GATEWAY_URL` must also be a loopback address, so the read token never leaves the machine.
- Every `/api` call must carry a random 64-hex token in a header. The token is made at start-up, printed once in the link (`#t=...`), kept in memory by the page, and removed from the address bar. It is not written to disk.
- Every `/api` call must also name `127.0.0.1:<port>` or `localhost:<port>` as Host (stops DNS rebinding). Writes must also send a matching `Origin`.
- Static files are served from a fixed list (`index.html`, `app.js`, `app.css`) with a strict Content-Security-Policy and no caching.
- The Setup tab saves and clears values with the same functions as `config set|unset`, and builds its own grouped list for reading. It never shows or saves a secret; it shows the shell line instead.
- The Monitor tab calls the gateway's `/runs`, `/runs/:id` and `/events` through the server, using `EVENTS_READ_TOKEN` from the shell that started the command. If it is missing, the tab says so and gives the Fix line. The value must be the same one the gateway holds: a different value is refused with 401 and the tab says so (fixed after a real run showed the first Fix line made a mismatched value). The page draws the workflow as a graph with xyflow.
- Only one demo runs at a time (`POST /api/demo`).

## Consequences

- New dev dependencies: `react`, `react-dom`, `@xyflow/react`, `esbuild`, and the React type packages. None of them reach the gateway image.
- Anyone who can read the printed link, or the process list of the same machine, can use the page. Treat the link as a password.
- Verified: the pages render in a browser, and the Monitor shows its missing-token message. **Not yet verified:** the live graph against a running gateway with real events, and `src/ui/server.ts` has no tests of its own.
- `dist/ui` is built output and is git-ignored, so a fresh checkout must run `npm run build:ui` first.
