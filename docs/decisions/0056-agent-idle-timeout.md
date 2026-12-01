# 0056. Idle timeout for agent runs

- **Status:** accepted
- **Date:** 2026-10-22

## Context

A slow but working agent and a hung agent look alike against one overall timeout. A hung run held the queue until `AGENT_TIMEOUT_MS`.

## Decision

`AGENT_IDLE_TIMEOUT_MS` (default 0, off) quarantines the implement or verify step after that many ms with no agent output. Codex, claude-code and scion run through `streamCommand` (`src/adapters/agent/stream-command.ts`), and each output chunk counts as a heartbeat. The scripted runner prints nothing, so it never beats; do not combine it with an idle timeout.

## Consequences

Whether `scion start` streams the agent's own output is not verified. Turning the setting on without `streamCommand` wired in would cut off slow runs; `src/gateway/index.ts` wires both.

## Where it lives in code

src/adapters/agent/stream-command.ts, src/gateway/engine.ts, src/gateway/index.ts
