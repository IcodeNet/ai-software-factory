# Local stand-ins for testing

Use these to test the factory without a paid service or a real secret. They are committed code (ADR 0082), so any person or agent can start them.

## What is in the kit

| Piece | File | What it gives you |
| --- | --- | --- |
| Model server | `src/standins/model-server.ts` | A local web server that answers `chat/completions` with a fixed reply. `startFaultyModelServer(fault)` answers with one chosen fault instead (see `src/chaos/chaos-server.ts`). |
| Git sandbox | `src/standins/git-sandbox.ts` | A bare "remote", a seeded clone to use as `REPO_PATH`, and a passing check command. `remove()` deletes it all. |
| Ticket sender | `src/standins/ticket-sender.ts` | `sendTicket(gatewayUrl, secret, ticket, 'valid' or 'wrong')` posts a signed ticket the way a real sender does. |
| One command | `scripts/standins.ts` | `npm run standins` starts the model server and the sandbox, writes an env file that points the factory at them, and prints where it is. Ctrl+C stops it and removes the folder. |
| UI launcher | `scripts/standins-ui.ts` | `npm run standins:ui -- <env file> <port> <link file>` starts the real `factory ui` and writes its link to a file. |

## How to use it

1. Start the kit: `npm run standins`. It prints the env file path and a manifest path. The manifest (JSON) lists every address and the invented webhook secret.
2. Check that the factory accepts the env file: `npm run factory -- --file <env file> config check`. Set `WEBHOOK_SECRET` to the value in the manifest first.
3. Start the UI against it: `npm run standins:ui -- <env file> 4803 <link file>`. Open the link in the file. The link holds a session token: keep it out of chat and logs.
4. Stop both with Ctrl+C.

## What it proves, and what it does not

- Proves: every Setup field can be saved, reloaded, cleared and refused with a reason, against a real UI and a real env file. The Doctor and the Monitor work against a real gateway: start it with the kit's env file plus `AGENT_RUNNER=scripted`, send a signed ticket with `sendTicket`, and give the UI the same `EVENTS_READ_TOKEN` as the gateway.
- Does not prove: anything about a real model, code host or ticket tool. Report those fields as "not tested with real services".

## Rules for the next agent

- A fix or screen is not tested until it ran against these stand-ins and the failing step was repeated.
- Add a new stand-in here, with a test, when a new outside service is added. Do not write a throwaway script.
