# 0026. File-first ticket and notice adapters

- **Status:** accepted
- **Date:** 2026-10-22

## Context

ADR 0016 makes the defaults free and local. A workflow that files a ticket or sends a notice must work with no tracker and no chat account.

## Decision

1. `TICKET_ADAPTER=file` (default) writes `TKT-0001.json` and `TKT-0001.md` under `TICKET_DIR`. `NOTIFY_ADAPTER=file` (default) writes one markdown file per notice under `NOTIFY_DIR/<channel>/`. Refs and channel names are checked against narrow patterns, so they cannot name a path outside the folder.
2. `stdout` prints one JSON line per call, for containers and pipes.
3. One vendor ticket adapter: `github-issues`, built only from GitHub's REST docs (create and update an issue, create a comment; read 2026-10-22). It pins API version `2022-11-28` and needs `TICKET_TOKEN`. Its errors carry status and URL only. Fields that API has no plain slot for (`priority`, `parentRef`) go into the body text.
4. Every adapter redacts title and body text before writing or sending.

## Consequences

- The sample and local runs leave readable files a human can check.
- File tickets have no locking. Two gateways on one folder could pick the same number. One container per folder is the supported setup (ADR 0018).
- Other trackers and chat tools are new adapters behind the same ports.

## Where it lives in code

- `src/adapters/ticket/*.ts`, `src/adapters/notify/*.ts`
