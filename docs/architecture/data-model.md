# Data model

The lesson store is one SQLite file (`SQLITE_DB_PATH`). `src/memory/sqlite-store.ts` creates the schema on startup with `IF NOT EXISTS`, so no migration step is needed.

The same file also holds `job_ledger` and `delivery_ids` ([ADR 0050](../decisions/0050-durable-job-ledger.md), [ADR 0051](../decisions/0051-delivery-id-idempotency.md)); every text column is listed in `src/lib/redaction-coverage.test.ts` ([ADR 0054](../decisions/0054-redact-before-persist-audit.md)). `job_ledger` has two indexes (lookup structures that make some queries fast): `job_ledger_state` on `(state, created_at)` for listing jobs by state, and `job_ledger_key` on `(job_key, created_at)` for finding the newest row for a ticket, which the "waiting on you" inbox needs ([ADR 0132](../decisions/0132-waiting-on-you-inbox.md)). Both are created with `CREATE INDEX IF NOT EXISTS`, so older files gain them on the next start. `steering_notes` (one row per accepted steering note: job key, run id, approver handle, note length in characters and time; never the note's text) is created by the job ledger with `CREATE TABLE IF NOT EXISTS` and purged with the same `JOB_LEDGER_RETENTION_DAYS`, at startup and every `JOB_LEDGER_PURGE_HOURS`, but not while its job key still has a kept ledger row ([ADR 0050](../decisions/0050-durable-job-ledger.md), [ADR 0134](../decisions/0134-autonomy-interventions-and-step-times.md)). `instruction_loads` (one row per persona file and `factory.json` at each gateway start, written in one transaction once the listener is up: `start_id`, `loaded_at`, `target`, `present` (0 for a target an earlier start loaded but this one did not), `sha256` of the bytes the gateway parsed and `markers`, a JSON list of fixed lesson ids or workflow values; never file text) is created by `src/improve/instruction-loads.ts` only when `IMPROVE_PROPOSE_TARGETS` names a target, with the index `instruction_loads_target` on `(target, id)`. It is purged with `JOB_LEDGER_RETENTION_DAYS` at startup and every `JOB_LEDGER_PURGE_HOURS`, always keeping the newest row per target ([ADR 0147](../decisions/0147-improvement-proposals-for-personas-and-workflows.md)).

## `episodes` table

| Column | Type | Meaning |
| --- | --- | --- |
| `rowid` | integer (implicit) | SQLite row id. The FTS index links to this. |
| `id` | TEXT PRIMARY KEY | `ep-<uuid>`. |
| `category` | TEXT | Why it was stored. Today always `test_failure_self_healed`. |
| `trigger_signature` | TEXT | First error-looking line of the failure (max 200 chars). |
| `context_summary` | TEXT | `Ticket <id>; files: <changed files>`. No ticket text. |
| `failure_reason` | TEXT | One-sentence root cause. |
| `remedy` | TEXT | One-sentence rule injected into later prompts. |
| `created_at` | TEXT | `CURRENT_TIMESTAMP` (UTC). |
| `status` | TEXT | `active`; `quarantined` when blocked from prompts by the unsafe-text scan; `retired` after repeated misses. Added later; old rows read `active`. |
| `seen_count` | INTEGER | How many near-duplicate lessons were merged into this one. |
| `use_count` | INTEGER | How many times a search handed this lesson out. |
| `last_used_at` | TEXT | When it was last handed out; drives the 30-day stale rule. |
| `helped_count` | INTEGER | How many tickets given this lesson then pushed their change ([ADR 0112](../decisions/0112-lessons-in-repair-and-review.md)). |
| `missed_count` | INTEGER | How many tickets given this lesson were still held after failing checks. A stop before the agent worked (failed prepare, failing baseline check, plan stop) does not count. At 3 misses, with no more helps than misses, the status becomes `retired` and recall skips it ([ADR 0117](../decisions/0117-retire-lessons-that-keep-missing.md)). |

## `episodes_fts` index

```sql
CREATE VIRTUAL TABLE episodes_fts USING fts5(
  trigger_signature, context_summary, failure_reason, remedy,
  content='episodes', content_rowid='rowid'
);
```

It is an "external content" FTS5 table: it stores only the index, and reads text from `episodes`. Three triggers keep it in sync:

- `episodes_ai`, after insert: adds the new row to the index.
- `episodes_ad`, after delete: sends the FTS5 `'delete'` command for the old row.
- `episodes_au`, after update: deletes the old row from the index, then adds the new one.

`recordEpisode` uses `INSERT … ON CONFLICT(id) DO UPDATE`. The rowid stays the same, so the update trigger fires. Tests check that insert, delete and re-record all keep search correct.

## Recall query

1. Lower-case the text and strip punctuation.
2. Drop words of 2 letters or fewer, and the FTS5 operators `and`, `or`, `not`, `near`.
3. Remove duplicate words, keep the first 8, put each in quotes, and join them with `OR`.
4. `SELECT … WHERE episodes_fts MATCH ? AND status = 'active' ORDER BY stale, bm25(episodes_fts), rowid`. A lesson not recorded or recalled for 30 days (`stale`) ranks after every fresher match. Quarantined lessons are never returned. A new lesson that closely matches an existing one in the same category (word overlap of 0.8 or more) is merged into it instead of stored again.

Quoting every word means user text can never be read as FTS5 syntax.

## Pragmas

- `journal_mode`: `WAL` by default. `DELETE` when `SQLITE_JOURNAL_MODE=DELETE`, which the Bicep sets for Azure Files. SMB shares do not support the shared memory WAL needs.
- Memory lesson store: `synchronous = NORMAL`. Job ledger: `synchronous = EXTRA` (FULL durability plus rollback-journal directory sync in DELETE mode); `busy_timeout = 5000` for both. The ledger verifies the actual selected journal and synchronous settings on its own connection and fails closed if unavailable.


### AEEP dispatch reservation (Factory issue #35)

The existing job ledger can reserve an immutable dispatch identity with an immediate SQLite transaction. Unique partial indexes bind a dispatch key and hashed task identity to one stable generated job ID; the same key and payload digest returns the existing receipt and a changed digest or generation conflicts. The raw task ID, worker identity and work-order text are not persisted by this reservation. Receipt lookup by key or exact job ID exposes only the identity, digest and ledger state. A reservation is an inert quarantined row, not an accepted execution job: generic claim, finish, recovery, retention, delivery-window metrics and improvement evidence paths exclude it. The generic ledger listing still exposes its quarantined state for inspection. No endpoint calls this method yet; a future authenticated controller-only ingress must validate the canonical payload and current authoritative fence, and an independently reviewed fenced worker boundary must enforce authority before effects, including recovery. Until then no live dispatch is permitted. Retention for reservation identities requires a separately approved policy and must not reopen an old dispatch key.

The quarantined state also prevents automatic execution by a pre-change gateway binary. Do not downgrade against a database containing reservations: older retention logic may delete reserved identities. No production migration is authorised by this change.

The AEEP job-to-PR binding adds nullable `dispatch_pr_identity_hash` and `dispatch_pr_binding_hash` to the same ledger and a unique partial index on the PR identity. Only exact previously reserved jobs may receive an immutable independently observed PR tuple; an exact re-observation is idempotent and a conflicting tuple is refused. No raw repository or PR content is stored and reservations remain quarantined. See [the receipt receiver and binding boundary](aeep-receipt-receiver.md).

A nullable `dispatch_pr_attempt_hash` is a one-shot pre-effect marker on the reservation, added before any future authorised PR creation. An immediate SQLite transaction permits exactly one reservation for the precise dispatch, job, repository and base/head tuple. A repeated marker is uncertain (including a crash before any remote call), not a permission to retry; an existing binding blocks another attempt. Reconciliation refuses an observed commit that conflicts with the original attempt. The marker contains only a versioned digest, is retained with the inert receipt and never activates a generic worker. No actual provider mutation or current effect-authority grant is supplied by this ledger method; a trusted resource-side boundary must enforce approval before any real mutation. Missing PR observations remain unresolved and a human-governed reconciliation path is required for uncertain outcomes.

The unmounted `AeepPrCreation` orchestrator reserves before effect invocation, rechecks authority after the durable marker, and permits no automatic repeat even if the request throws or the authority expires before invocation. Its receiver port requires independent atomic current resource-side enforcement; a generic provider CLI or preflight check does not satisfy that contract. A clean effect return is still unresolved until the independent read-only PR observer verifies and binds the exact receipt. No real receiver is configured or invoked in production. `attempt` returns `blocked`, before any authority check or reservation, when given a receiver that is not ready; callers pass `blockedAeepPrEffectReceiver` until the gateway exists ([ADR 0139](../decisions/0139-aeep-pr-effect-authority-unsupported-on-github.md)).

Immediately after the final awaited authority check, the orchestrator reobserves that the exact attempt is still pending and no PR binding exists; if independent reconciliation bound it during the await, it refuses the receiver call. This local observation does not close a cross-process or external-provider race, which the required receiving-side create-once/fencing boundary must enforce.

The job ledger commits the attempt, dispatch and binding with `synchronous=EXTRA`, not the lesson store's `NORMAL` mode. WAL receives the FULL commit sync; DELETE receives the additional directory sync. This assumes a local durable filesystem and storage stack that honours sync. In-memory databases exist only for fixtures and cannot provide durability. No test simulates actual storage power loss; production volume and resource-side create-once acceptance remain required.

The gateway core adds four tables to the same ledger file, additive only (an older file gains a missing one when it is opened): `aeep_fence` (per task hash, the highest lease generation seen and the highest revoked), `aeep_revocation_nonce` (hashed nonces already spent, for replay protection) `aeep_effect` (per dispatch key, the fence copied in, when "started" was recorded and how the calls ended) and `aeep_close_claim` (per dispatch key and pull request number, the repair job's right to close it: a generation, a state from a fixed list (`held`, `closing`, `completed`, `released`, `voided`, `unconfirmed`) and times). The repair job prunes two of them each run, at most 500 rows each, oldest first: `aeep_revocation_nonce` rows first seen more than 10 minutes ago (twice the message-age limit, so a replay inside the window is still recognised), and `aeep_close_claim` rows in a final state (`completed`, `released` or `voided`) settled more than 7 days ago. A `held`, `closing` or `unconfirmed` claim is never pruned. They hold hashes, integers and fixed vocabularies, never raw task text. See [the gateway page](aeep-pr-gateway.md). The reassignment hold ([issue #105](https://github.com/IcodeNet/ai-software-factory/issues/105), "AEEP PR gateway: what must exist before the switch is turned on") adds five more, also additive only: `aeep_repair_close` (per dispatch key and pull request number, the repair job's record that it closed that pull request on a revoked key, with the time of the listing it closed from and the time of the close; the first record stands), `aeep_repair_reclose` (one row for each later close of a pull request that already has a closing record: the dispatch key, the pull request number, the listing time and the close time; the ledger records any later close and does not check for a reopen, though the repair job closes only a pull request it lists open; the settlement check dates a list against the latest close in this table and `aeep_repair_close` together), `aeep_settlement` (one row per dispatch key: how a hold was settled, from a fixed list (`did-not-land`, `closed-by-repair`, `cleared-by-operator`), whether by observer evidence or an operator, the evidence time and settlement time, and for an operator the handle and the masked reason), `aeep_settlement_contradiction` (one row each time later evidence brought a settled hold back: the source from a fixed list, when it was seen and recorded, and how many operator clearances stood then) and `aeep_hold_clearance` (one row per later operator clearance beside a settlement: the handle, the masked reason and the time). None of the five is pruned. `aeep_repair_reclose`, `aeep_settlement`, `aeep_settlement_contradiction` and `aeep_hold_clearance` are append-only: database triggers refuse any `UPDATE` or `DELETE` on them, as for `gate_audit` and `risk_audit`.
