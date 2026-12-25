# Human gates: a person says yes before the factory goes on

A human gate stops a workflow, saves where it was, and waits for a named person to say yes before it carries on.

## What it is for

Some steps should not run until a person has looked. The defect responder uses a gate before it tries a fix. The risk-capture workflow uses two gates, one before scoring and one before it creates tickets. A gate keeps the workflow's saved state, lists the things to review (called "items"), and records every decision with who made it and when. The record is never edited or deleted. The ticket-to-PR pipeline can stop at a `work-plan` gate, where a person reviews the plan before any code is written; it is off unless `factory.json` switches it on ([ADR 0130](../decisions/0130-stages-as-data.md)). Once a person approves the plan, the factory writes the code and opens the pull request on its own. Rejecting the plan with a reason asks for a new one, and that one click starts an agent run, up to `plan.maxRevisions` times.

## How to turn it on

Gates are always created by the workflows that use them. What you turn on is the way to answer them: a web address on the gateway that needs a token (a shared secret).

1. Make a token. The factory never writes this secret for you. Set it in the shell that starts the gateway: `export GATE_APPROVE_TOKEN="$(openssl rand -hex 32)"`. It must be at least 16 characters long. It must differ from `WEBHOOK_SECRET` and `EVENTS_READ_TOKEN`. If it matches one of them, the gateway refuses to start.
2. Restart the gateway (`npm start`) from that shell.
3. Pick a handle for yourself, such as `river.lead`. Send it in the `x-gate-approver` header on every write. It may use letters, digits, `.`, `_` and `-`, up to 64 characters. An email address is refused. The shared token cannot prove who you are, so the handle is only what you say it is. It goes on record as who decided.

With no token, the gate routes do not exist and nothing can be approved. A workflow that opens a gate then just waits until the gate expires.

## What happens, step by step

1. **The workflow opens a gate.** The defect responder does this after it has a diagnosis whose confidence reaches `DEFECT_FIX_CONFIDENCE` (see [the defect responder](defect-responder.md)). The gate holds one item, called `proposal`. The gate id looks like `defect-responder:DEF-42:ddd27a51`.
2. **The run pauses.** The workflow's saved state is stored in the gateway's SQLite file (`SQLITE_DB_PATH`). Secrets and emails are masked before anything is stored. The run shows as `paused`, and the Monitor shows "waiting for gate".
3. **You see what is waiting.** `GET /gates` lists every gate that is still open or decided. `GET /gates/<id>` shows one, with its items. Every call needs the header `Authorization: Bearer <your token>`.
4. **You decide on each item.** Send `POST /gates/<id>/decisions` with one of these bodies:
   - `{"kind":"approve","itemId":"proposal","reason":"..."}` (the reason is optional)
   - `{"kind":"edit","itemId":"proposal","payload":{...},"reason":"..."}` (changes the item; a reason is needed)
   - `{"kind":"reject","itemId":"proposal","reason":"..."}` (a reason is needed)
   - `{"kind":"add","payload":{...},"reason":"..."}` (adds an item of your own)
   - `{"kind":"batch_reject","itemIds":["a","b"],"reason":"..."}`

   Every item must have a decision before the gate can be confirmed. If every item is rejected, the gate becomes `rejected` and the workflow does not carry on.
5. **You confirm.** Send `POST /gates/<id>/confirm`. This is the explicit final yes, and it is the only thing that lets the workflow go on. It is refused unless every item has a decision. A shortcut does both at once: `POST /gates/<id>/approve` approves each item still undecided and then confirms. `POST /gates/<id>/reject` with `{"reason":"..."}` rejects every item.
6. **The run resumes.** Once the gate is confirmed, the gateway starts the workflow again at the step after the gate. It gives that step the saved outputs of the earlier steps and the gate's result (who confirmed it, and which items were accepted). Only a confirmed gate resumes, and only once: a second confirm or a double click cannot run the later steps twice. That holds for one gateway per database, the job ledger's own rule; a second copy of the gateway on the same database file is not supported.
7. **The record stays.** Every decision, the confirm and an expiry each write one audit entry: who, when, which gate and item, a hash of the item before and after, the decision and the reason.

If nobody decides in time, the gate expires. `GATE_EXPIRY_HOURS` sets how long it waits. An expired gate does nothing and cannot be acted on. The expiry is recorded as an entry by `system`.

If something goes wrong, the answers are plain: `401` is a wrong or missing token, `400` is a bad handle or body, `404` is an unknown gate, and `409` means the gate refused (for example it is already `confirmed`, `expired` or has undecided items). A failed resume after a confirm is written to the gateway log as "resume after gate confirmation failed". The gate stays confirmed.

The risk-capture ticket gate adds one more check. To confirm it, the body must include `"ticketCount"` with the number of tickets that will be created. A wrong count is refused with a `409` that says the right number.

## Where you see the result

- The gate routes: `GET /gates`, `GET /gates/<id>`, `GET /gates/<id>/audit`.
- The gateway log: `gate decision recorded`, with the gate id, its state and the approver's handle.
- The Monitor screen: a run waiting at a gate shows "waiting for gate". There is no screen in the console for deciding a gate. You decide with the routes above.
- The audit log as a file: `npm run audit:export -- --format csv --out audit.csv` (or `--format json`). Add `--gate <gate id>` for one gate. It reads the database and writes nothing to the log.

## How to turn it off

1. Take the token out of the shell that starts the gateway: `unset GATE_APPROVE_TOKEN`.
2. Restart the gateway. The gate routes disappear. The stop, steer and pause routes in [stop, steer and pause](stop-steer-pause.md) use the same token, so they disappear too.

Gates themselves cannot be switched off. The defect responder only opens a gate when a fix runner is wired and the diagnosis is confident enough.

## Settings

| Setting | Default | What it does |
|---|---|---|
| `GATE_APPROVE_TOKEN` | not set | Turns on the gate routes. At least 16 characters. A secret: set it in your shell. |
| `GATE_EXPIRY_HOURS` | `72` | How many hours a gate waits for a decision before it expires. |
| `SQLITE_DB_PATH` | `./data/factory-memory.db` | The database file that holds gates and their audit log. |

Technical record: [ADR 0013](../decisions/0013-persisted-human-gates-with-audit-log.md), [ADR 0030](../decisions/0030-sqlite-gate-store.md), [ADR 0031](../decisions/0031-gate-resume-by-tail-runtime.md), [ADR 0032](../decisions/0032-shared-gate-approve-token.md).
