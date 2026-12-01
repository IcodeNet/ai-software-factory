# 0082. Local stand-ins live in the repo

- **Status:** accepted
- **Date:** 2026-10-24

## Context

Testing the setup screens, the gateway and the failure paths needs a model server, a git remote and a ticket sender. Each time they were built as one-off scripts in a scratch folder and thrown away. The next person, or the next agent on another PC, had to build them again, and a test that cannot be repeated is not proof.

## Decision

- The stand-ins are committed code in `src/standins/`, with tests, and one command starts them: `npm run standins`.
- They use no paid service and no real secret. The webhook secret they print is invented.
- Each piece works alone and is imported by tests: `startModelServer`, `startFaultyModelServer`, `createGitSandbox`, `sendTicket`.
- `npm run standins:ui -- <env file> <port> <link file>` starts the real `factory ui` and writes its link to a file, so a browser-driving agent can open it without scraping terminal output.
- Anything that needs a real outside service (a hosted model, a code host, a ticket tool) is reported as "not tested with real services", never as passed.

## Consequences

- A setup-screen or gateway test can be repeated by anyone with `npm run standins`.
- The kit must be kept in step with the real adapters: the test file runs the real `openai-compatible` adapter against the stand-in model server, so a change to the adapter that breaks the stand-in fails a test.
