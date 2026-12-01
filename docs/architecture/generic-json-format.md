# generic-json: the neutral input format

- **Status:** accepted
- **Adapter ids:** `generic-json` (push, over HTTP) and `file` (pull, from a drop folder)
- **Code:** `src/adapters/source/generic-json-schema.ts`, `src/adapters/source/generic-json.ts`, `src/adapters/source/file.ts`

`generic-json` is our own documented shape. Any tool that can send JSON can raise work without a vendor adapter: a cron job, a test runner, a small script. It is the default source.

## Envelope

The body is either one event object, or a batch:

```json
{ "events": [ { "...": "one event" }, { "...": "another" } ] }
```

A batch holds 1 to 100 events. One bad event rejects the whole body, so a sender never has to guess which half was stored.

## Event fields

| Field | Type | Required | Rules |
| --- | --- | --- | --- |
| `version` | number | yes | Must be `1`. A later version is a new shape. |
| `id` | string | yes | 1 to 120 characters: letters, digits, `.`, `_`, `:`, `-`. Unique per event at the sender. |
| `kind` | string | yes | `ticket`, `defect`, `alert`, `change` or `signal`. |
| `title` | string | yes | 1 to 1000 characters. |
| `body` | string | no | Up to 100 000 characters. Default `""`. |
| `severity` | string | no | `info`, `low`, `medium`, `high` or `critical`. |
| `occurredAt` | string | no | ISO-8601 time the problem happened at the sender. Kept in `raw` only. |
| `environment` | string | no | Up to 100 characters, for example `production`. |
| `service` | string | no | Up to 200 characters, for example `basket`. |
| `labels` | string[] | no | Up to 20 labels, each 1 to 50 characters. Routing rules can match on them. |
| `fingerprint` | string | no | 1 to 160 characters. Two events with the same fingerprint are the same problem. |
| `links` | object[] | no | Up to 20 of `{ "rel": "origin" \| "related" \| "duplicate" \| "parent" \| "evidence", "url": "https://…", "title"?: "…" }`. |
| `revision` | number | no | Whole number from 0. Bump it when you resend an update to the same item. Default `0`. |

Unknown fields are refused, so a typo such as `severty` fails loudly instead of being ignored.

## How it becomes a WorkEvent

- `WorkEvent.id` and `correlationId` are `generic-json:<id>` (`file:<id>` for the drop folder).
- `source` is the adapter id. `receivedAt` is the gateway's clock, not `occurredAt`.
- `fingerprint` is `generic-json:<your fingerprint>` when you send one. Otherwise it is a hash of `kind`, `service`, `environment` and the title, with the title lower-cased and every run of digits replaced by `#`. So `timeout after 3012ms` and `timeout after 2990ms` count as the same problem.
- `hops` is `0`. `raw` is the event object you sent.

## Authenticity (push only)

Sign the exact request body with HMAC-SHA256 (a keyed hash), using the secret for `generic-json` (see `SOURCE_SECRETS` in `.env.example`; it falls back to `WEBHOOK_SECRET`). Send the hex digest in one header:

```
x-factory-signature-256: sha256=<hex digest>
```

The check runs before the body is parsed. A missing or wrong signature answers `401` and the body is never logged.

```sh
body='{"version":1,"id":"evt-1","kind":"defect","title":"Basket total is wrong"}'
sig=$(printf '%s' "$body" | openssl dgst -sha256 -hmac "$SECRET" -hex | sed 's/^.* //')
curl -X POST http://localhost:3000/sources/generic-json \
  -H 'content-type: application/json' -H "x-factory-signature-256: sha256=$sig" -d "$body"
```

## Drop folder (pull)

The `file` source reads the same shape from `<SOURCE_DROP_DIR>/<project>/*.json`. Files are not signed: whoever can write to the folder is trusted, so set its permissions with care. `project` must be on `SOURCE_PROJECTS`. Only regular files up to 256 KB are read; links and sub-folders are skipped. A read file moves to `processed/`; a bad file moves to `rejected/` with a `.reason.txt` beside it.

## Example

```json
{
  "version": 1,
  "id": "chk-2026-10-22-0007",
  "kind": "defect",
  "title": "Basket total ignores the voucher",
  "body": "Steps to reproduce:\n1. Add two items\n2. Apply voucher SAMPLE10\n\nExpected: total drops by 10%.",
  "severity": "high",
  "environment": "production",
  "service": "basket",
  "labels": ["checkout", "customer-facing"],
  "links": [{ "rel": "evidence", "url": "https://logs.example.test/q/abc" }]
}
```
