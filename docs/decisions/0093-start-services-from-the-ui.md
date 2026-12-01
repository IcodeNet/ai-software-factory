# 0093. The UI starts and stops the gateway

- **Status:** accepted
- **Date:** 2026-10-25

## Context

`factory ui` could show the gateway but not start it. A person had to open a second terminal and run a command, which the Setup wizard and Doctor could only describe.

## Decision

- A **Services** panel at the top of the Dashboard shows each service's state with Start, Stop, Restart and Show log. Today the only service is the gateway.
- Routes (same token, host and origin checks as every write): `GET /api/services`, `GET /api/services/:id/log`, `POST /api/services/:id/(start|stop|restart)`. The id must be in a fixed list and the action one of three words. No part of the request reaches a command line.
- The launch command is fixed: `tsx src/gateway/index.ts` from this checkout, else `node dist/gateway/index.js`.
- **Settings the gateway gets:** the factory's own settings (names from the settings list) from the env file, with the shell on top, plus `PATH`, `HOME`, `LANG`, `TMPDIR`, `USER`, `SHELL`, `NODE_OPTIONS`. Other shell variables, such as cloud keys, are not passed on.
- **Secrets stay out of the page.** If `WEBHOOK_SECRET` is missing, Start is refused with a Fix that says to set it in the shell that starts `factory ui`. The same settings checks as `config check` run first, so a bad value is refused before anything starts.
- The program leads its own process group, and Stop signals the whole group. Without that, Stop only ended the `tsx` wrapper and left the real server running (found in a real run, see below).
- `SIGTERM` after 10 seconds becomes `SIGKILL`. A program that ends by itself is shown as "Ended unexpectedly" with its code or signal, never as "Stopped".
- Output is kept as the last 200 lines, each cut at 500 characters and masked by the event redactor.
- The services are children of the UI process. When the UI ends (exit, `SIGINT`, `SIGTERM`, `SIGHUP`) they are stopped too. A `SIGKILL` of the UI itself cannot be caught; the gateway then keeps running.

## Found by running it

1. Stop left the real gateway alive on its port, because `tsx` starts the server as a child. Fixed with the process group.
2. The UI exiting on a signal left the gateway running, because the `exit` event does not fire on a signal. Fixed with signal handlers in `listenUi` (not `createUiApp`, so tests do not add listeners).

## Consequences

- Not covered: a second service (Ollama, the model server), starting on boot, and a gateway that was started outside the page (the panel shows it as Stopped and a Start then fails on the busy port; the log says why).
