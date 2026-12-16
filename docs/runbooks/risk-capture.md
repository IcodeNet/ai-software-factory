# Risk capture: run, review, purge

Use this to try the risk-capture workflow, to review its two gates, or to handle the data it keeps.

The workflow is wired into the gateway. It is on only when `RISK_TAXONOMY_PATH` is set. Start a scan with `POST /risk/scans` and the gate approve token. See [risk-capture.md](../architecture/risk-capture.md#not-built-yet) for what is not built. You can also run the offline sample below.

## Run the offline sample

```sh
npx tsx scripts/sample-risk.ts
```

No model, tracker or network is used. It copies `examples/risk/signals/` into a temp folder, runs the real `file` source and SQLite stores, and prints: scan, gate 1 decisions, scores, drafts, gate 2 decisions, the confirmation, created tickets and both audit trails. The last lines show whether an email or phone number reached the model; both must say `false`.

## Settings

| Variable | Default | Meaning |
| --- | --- | --- |
| `RISK_TAXONOMY_PATH` | unset | JSON taxonomy file. Unset keeps the workflow off. |
| `RISK_PROJECTS` | empty | Projects a scan may read. Empty allows none. |
| `RISK_RETENTION_DAYS` | `30` | Stored signals older than this are purged. Minimum 1. |
| `RISK_MIN_SCORE` | `1` | Scored signals below this product are not drafted. |

The `file` source has its own allow-list, `SOURCE_PROJECTS`. A project must be on both lists to be read.

## Write a taxonomy

1. Copy `examples/risk/taxonomy.json`.
2. List your categories. Give each a few hint phrases.
3. Order each scale lowest first.
4. Make the priority bands cover 1 to `likelihood length * impact length` with no gaps.
5. Check it. An error names each bad field:

   ```sh
   npx tsx -e "const { loadTaxonomy } = require('./src/risk/taxonomy'); console.log(loadTaxonomy(process.argv[1]).categories.length, 'categories ok')" your-taxonomy.json
   ```

## Review gate 1: signal-review

Each item is one signal: a masked title, a short excerpt and the source id.

- **approve** the ones that may be a risk.
- **edit** to fix wording. Do not paste names, emails or phone numbers back in. Edits are masked again, but keep them clean.
- **reject** or **batch_reject** social chat and noise, with a reason.
- **add** a risk you know of that the scan missed.

Add any new item before you reject the last open one. When every item on a gate is rejected, the gate store closes the gate as `rejected` and refuses an add.

Then confirm the gate. The run resumes at `score`.

## Review gate 2: ticket-review

Each item is one ticket draft. A draft labelled `risk:unclear` means the score could not be trusted; read its Rationale section for why. A draft with `warnings` does not fully match your ticket template.

- **approve**, **edit** (for example a title), **reject** or **add**.
- Then give the final yes with `confirmTicketCreation(..., n)`, where `n` is the number in `Create N tickets?`. A different number is refused.

Do **not** confirm a ticket-review gate with `POST /gates/:id/confirm` or `/approve`. Those routes do not check the count. Until the gateway is wired, use the function.

## Read the audit trail

- Gate decisions: `npm run audit:export` or `GET /gates/:id/audit` (see [human-gates.md](human-gates.md)).
- Workflow events (scan, score, draft, confirm, create, purge): the `risk_audit` table in `SQLITE_DB_PATH`.

```sh
sqlite3 "$SQLITE_DB_PATH" "SELECT at, who, action, subject, detail FROM risk_audit ORDER BY seq"
```

Both tables refuse `UPDATE` and `DELETE`.

## Purge stored signals

Retention is on by default. The gateway purges signals older than `RISK_RETENTION_DAYS` at startup and then every `JOB_LEDGER_PURGE_HOURS` hours (default 6; `0` purges at startup only), through `startSignalPurge` in `src/risk/signal-store.ts`. Each purge writes one `purge` row with the count, even when it removed nothing, so expect one such row per tick. A failed tick is logged at `warn` as "timed risk signal purge failed" and the next tick tries again.

## Privacy notes

- **What is collected.** Messages people wrote, which hold personal data.
- **What is kept.** Only a masked excerpt, at most about 500 characters, and the title, source id and time. The source payload is never stored.
- **What is masked.** Emails, phone numbers, bearer and API tokens, signed web tokens, private keys and credentials in URLs. Masking runs before storage, before the gate, before the model call, and again on every write. Names in free text are **not** masked; reviewers should edit them out at gate 1.
- **What the model sees.** The taxonomy labels and the masked excerpt only.
- **Who can read projects.** Only projects on `RISK_PROJECTS` (and, for the drop folder, `SOURCE_PROJECTS`).
- **How long.** Signals: `RISK_RETENTION_DAYS`. Gate items and audit rows: not purged yet; see open questions in the architecture page.
- **Before real use.** Decide whether the people whose messages are read need notice or consent. This is an open question, not a solved one.
