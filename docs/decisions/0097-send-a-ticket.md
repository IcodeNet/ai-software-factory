# 0097. Send a ticket from the UI

- **Status:** accepted
- **Date:** 2026-10-26

## Context

A person had to build a signed curl request by hand to send the factory a ticket. The format and the signing were only in an architecture note.

## Decision

- `docs/tickets.md` lists the curl examples. Each one was run against a live gateway before it was written down.
- The Dashboard has a **Send a ticket** form (kind, title, description).
- `POST /api/tickets` on the UI server builds the neutral JSON, signs the exact bytes with `WEBHOOK_SECRET` from the shell that started the UI, and posts it to `/sources/generic-json`. The gateway answer is passed back with the new id (`ui-<8 hex>`).
- The secret is never sent to the page. If it is unset or a placeholder (blank, `none`) the route answers 422 with a shell Fix and sends nothing.
- The route has its own 200 kb body limit. Every other UI route keeps 4 kb.
- The same token and origin checks apply as for every other write.

## Proved by running it

- A real form submit in Chrome reached a real gateway and the page showed `Sent as ui-...`.
- The page source did not contain the secret.

## Not covered

- Sending to a gateway that is not on this machine: the UI only talks to a loopback address.
- Two tickets with the same title and kind are still treated as one (ask 105a).
