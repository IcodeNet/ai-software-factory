# 0022. User-supplied ticket templates

- **Status:** accepted
- **Date:** 2026-10-22

## Context

The pipeline works only as well as the ticket it is given. A ticket with no acceptance criteria gives the reviewer nothing to check against. Jira has no acceptance-criteria field, so `parseWorkItem` always set it to `''`. Each team writes tickets differently, so the rules must come from the team, not from code. The tool must never fill a gap by guessing: a guessed field looks real and sends an agent in the wrong direction.

## Decision

1. **Templates are files the user provides.** One file per kind: `ticket`, `defect`, `signal`. Each declares its fields (required or not, where to read each one, minimum length, an allow-list, a default), the tracker type names it applies to, and the acceptance-criteria block (marker heading, format `checklist`, `given-when-then` or `free-text`, minimum items). A zod schema in `src/ports/ticket-template.ts` checks every file.
2. **JSON, not YAML.** JSON needs no new dependency: Node parses it, and zod checks it. YAML would add a parser package to a small, security-sensitive gateway, and its implicit typing (`no` becomes `false`, `1.10` becomes `1.1`) is a known source of silent errors in exactly this kind of hand-written config. The cost is that JSON has no comments, so each field carries a `description` instead.
3. **A field is read from exactly one place.** Either a neutral property (`title`, `body`, `acceptanceCriteria`, `severity`, `service`, `environment`, `workItemType`) or a marked section of the body (`Steps to reproduce:`, `## Expected`, `**Origin**`). A section runs to the next heading or the next known marker.
4. **validate never guesses.** `validate(workEventOrTicket, template)` returns `{ ok: true, fields }` or `{ ok: false, missing, unclear }`.
   - `missing`: no value and no default.
   - `unclear`: a value was found but is a placeholder (`TBD`, `?`, `<fill in>`), shorter than `minLength`, outside the allow-list, in the wrong criteria format, or the marker appears twice.
   - A default fills only an absent field. A present but unclear value is reported, even for an optional field, so a typo never passes as the default.
   - An allow-listed value is matched ignoring case and returned in the template's spelling. No fuzzy match.
   - The raw payload of a `WorkEvent` is never read.
5. **Intake wiring, off by default.** When `TICKET_TEMPLATE_DIR` is set, the webhook picks the template whose `workItemTypes` lists the tracker's type (Jira `issuetype.name`, Azure DevOps `System.WorkItemType`), else the `ticket` template. A failure answers `400` with `{ error, missing, unclear }` (the existing error shape plus two lists) and nothing is queued. On success, acceptance criteria come from the tracker field when it is filled, else from the body section under the template's marker. That closes the Jira gap. With `TICKET_TEMPLATE_DIR` unset, behaviour is exactly as before.
6. **Fail at startup, not per request.** A bad file, a duplicate kind or an empty folder stops the gateway with every problem listed. The doctor runs the same load. Only top-level regular `*.json` files are read; symlinks and sub-folders are skipped, and files over 64 KB are refused.

## Consequences

- Teams set their own bar for "ready" without a code change.
- Tickets that used to slip through with no criteria are now refused with a reason the author can act on.
- Turning templates on for an existing tracker will refuse some tickets at once. Roll out with the `ticket` template first and watch the `400` count.
- Section parsing is line-based. Rich text that the tracker flattens badly (tables, nested lists) may split a section in the wrong place. The result is `missing` or `unclear`, never a wrong value.
- A refused webhook is not retried by the tracker with new content. The author must edit the ticket, which sends a new event.
- No comments in JSON. Descriptions in the file must do that job.

## Where it lives in code

- `src/ports/ticket-template.ts`: schema and result types.
- `src/templates/load.ts`, `src/templates/validate.ts`, `src/templates/sections.ts`.
- `src/gateway/webhook.ts` (`checkAgainstTemplate`, type extraction), `src/gateway/app.ts` (the 400 response).
- `templates/ticket.json`, `templates/defect.json`, `templates/signal.json`: examples with invented content.
- Runbook: [ticket-templates.md](../runbooks/ticket-templates.md).

## Open questions

1. Should a refused ticket also get a comment on the tracker, through `TicketPort.comment`, so the author sees the reason there?
2. Should `alert` and `change` events get templates too, or are machine sources always trusted?
