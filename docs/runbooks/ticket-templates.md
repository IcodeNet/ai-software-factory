# Ticket templates

Templates set what a ticket must contain before the gateway queues it. They are off until you turn them on. Background: [ADR 0022](../decisions/0022-ticket-templates.md).

## Turn them on

1. Copy the examples: `cp -r templates ./data/templates`. Edit them to match how your team writes tickets.
2. Set `TICKET_TEMPLATE_DIR=./data/templates` in `.env`.
3. Run `npm run build && npm run doctor`. Check: a line `ok    ticket-templates  ./data/templates: defect, signal, ticket`.
4. Restart the gateway. A bad file stops it at startup with one line per problem.

## Write a template

One JSON file per kind (`ticket`, `defect`, `signal`). Only top-level `*.json` files are read.

```json
{
  "kind": "defect",
  "version": 1,
  "workItemTypes": ["Bug"],
  "fields": [
    { "name": "summary", "required": true, "from": "title", "minLength": 8 },
    { "name": "severity", "required": true, "marker": "Severity", "allowed": ["low", "medium", "high", "critical"] }
  ],
  "acceptanceCriteria": { "required": false, "marker": "Acceptance criteria", "format": "given-when-then", "minItems": 1 }
}
```

- `workItemTypes`: tracker type names this template applies to. A type no template lists uses the `ticket` template. With no `ticket` template, that type is not checked.
- Each field sets exactly one of `from` (a property: `title`, `body`, `acceptanceCriteria`, `severity`, `service`, `environment`, `workItemType`) or `marker` (a heading in the description).
- A marker matches `Severity`, `Severity:`, `## Severity`, `**Severity**`, or `Severity: high` on one line. The section runs to the next heading or the next marker.
- `default` fills a field only when it is absent. It never replaces an unclear value.
- `format`: `checklist` counts `-`, `*`, `1.` or `[ ]` lines; `given-when-then` counts scenarios with Given, When and Then in order; `free-text` needs any text.

## What the tracker sees when a ticket is refused

The webhook answers `400`:

```json
{ "error": "work item does not match the defect template", "missing": ["stepsToReproduce"], "unclear": ["severity"] }
```

- `missing`: not found, and no default.
- `unclear`: found but a placeholder (`TBD`, `?`, `<…>`), too short, not on the allow-list, the wrong criteria shape, or the marker appears twice.

Nothing is queued. The author edits the ticket; the tracker sends a new event.

## Acceptance criteria from Jira

Jira has no criteria field. With a template on, the gateway reads the section under the template's `acceptanceCriteria.marker` in the description. Azure DevOps uses its own criteria field first, and the marker only when that field is empty.

## Check a ticket by hand

```sh
BODY='{"issue":{"key":"DEMO-1","fields":{"summary":"Add a greet helper","issuetype":{"name":"Story"},"description":"Acceptance criteria\n- greet returns Hello"}}}'
curl -s -X POST localhost:3000/webhooks/jira-or-ado -H 'Content-Type: application/json' -H "X-Factory-Token: $WEBHOOK_SECRET" -d "$BODY"
```

Check: `{"status":"queued","ticketId":"DEMO-1"}`. Remove the criteria lines and send again; you get `400` naming `acceptanceCriteria`. Not run against a live tracker: **unverified**.

## Turn them off

Blank `TICKET_TEMPLATE_DIR` and restart. Intake goes back to accepting every parsed ticket.

## Troubleshooting

| Symptom | Cause | Fix |
| --- | --- | --- |
| `Invalid ticket templates: … is not valid JSON` | A trailing comma or a comment in the file | JSON has no comments; use `description` |
| `set exactly one of from or marker` | A field sets both, or neither | Keep one |
| `a second template for kind ticket` | Two files with the same `kind` | Merge them |
| Every ticket refused with `acceptanceCriteria` | The marker text differs from what authors write | Match the marker to the heading they use |
| A section holds too much text | The next section has no heading or marker | Add that section as a field, or ask authors to use headings |
