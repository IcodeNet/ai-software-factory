# 0110. The factory gives the agent the repo's own rules

- **Status:** accepted
- **Date:** 2026-10-28

## Context

The first agent run got only the ticket and lessons from earlier runs (`initialPrompt` in `src/workflows/ticket-to-pr.ts`). A repo's own rules, such as its AGENTS.md, reached the agent only if the agent chose to read them. The user asked for context the factory chooses, the way an MCP client offers fixed resources rather than letting the model decide. Each persona file already has an `inputs` list, but nothing reads it.

## Decision

- `AGENT_RESOURCES` lists repo files, comma-separated, such as `AGENTS.md,docs/glossary.md`. Blank (the default) sends none, so nothing changes until it is set.
- The files are read from the ticket's own worktree, so they match the branch being changed, and put into the first agent prompt after the ticket and lessons, each fenced with its path.
- Path checks run in config and again when reading: plain relative paths only, no `..`, no hidden files or folders, no `.env`, `.pem` or `.key`, and a symlink that resolves outside the worktree is skipped. A missing file is skipped, so one list works across repos.
- Each file is capped at 8,000 characters and the pack at 24,000, and a cut file is marked as cut.
- Only the first run gets the pack. Repair runs follow on from it (and with `AGENT_REUSE_SESSION`, share its session), so repeating the pack would only cost tokens.

- Doc sections: when `RETRIEVAL_DOCS_DIR` is set and the implement persona (`coder`) lists `retrieved` in its `inputs`, the factory searches the doc index with the ticket's title and description and adds up to four matching passages, each named by path and line span (`money.md:1-4`). They share the 24,000-character cap with the listed files. This is the first code that reads a persona's `inputs`. The search uses the one index the defect responder already builds, so docs are indexed once.

## Proved by running it

- `src/workflows/agent-resources.test.ts` (18 tests): refused paths, order, missing files, both caps, an outside symlink, a refused file that exists, and the exact section text. Mutation check: removing the outside-symlink check fails a test.
- `ticket-to-pr.test.ts`: the listed file reaches the first agent prompt; with no list, no section is sent. `env.test.ts`: default, list parsing, refused entries.
- `agent-resources.test.ts` also covers the passage limit, the shared cap and the `retrieved` check; `ticket-to-pr.test.ts` shows passages reach the prompt only when the persona lists `retrieved`; `edges-docs.test.ts` runs the real index query and gets the right file back first.
- A real gateway (`src/gateway/index.ts`) with `PERSONAS_DIR`, `RETRIEVAL_DOCS_DIR` and a stand-in agent CLI, sent one signed ticket ("Add a cart total for prices"): the first agent prompt held `--- money.md:1-4 ---` with the doc's text.
- A copy of `scripts/sample-ticket.ts` through the real `wire()` with a stand-in agent CLI that saves its prompt: with `AGENT_RESOURCES=AGENTS.md,MISSING.md` the first prompt held the repo's AGENTS.md under `--- AGENTS.md ---` and skipped the missing file; with it unset, the prompt had no section.

## Not covered

- Whether a real model follows the rules better with the pack. That needs a live run.
