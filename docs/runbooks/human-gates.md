# Human gates: review, approve, export

Use this when a workflow is waiting at a gate, or when you need the audit log.

## Turn the review API on

1. Make a token: `openssl rand -hex 32`.
2. Set `GATE_APPROVE_TOKEN` to it. It must be at least 16 characters and differ from `WEBHOOK_SECRET` and `EVENTS_READ_TOKEN`; the gateway refuses to start otherwise.
3. Restart the gateway. With the token unset, no `/gates` route exists at all.

## See what is waiting

```sh
curl -s -H "Authorization: Bearer $GATE_APPROVE_TOKEN" http://localhost:3000/gates
```

Each gate lists its items. A `fix-proposal` item holds the proposal, the files, the confidence, the suggested owner and the sources it cited.

## Approve or reject

Use your own handle in `x-gate-approver`. It goes into the audit log. Do not use an email address; it is refused.

```sh
ID='defect-responder:DEF-42:42c3e486'
GATE="http://localhost:3000/gates/$(node -p 'encodeURIComponent(process.argv[1])' "$ID")"

# approve every item and confirm in one call
curl -s -X POST -H "Authorization: Bearer $GATE_APPROVE_TOKEN" -H 'x-gate-approver: river.lead' \
  -H 'Content-Type: application/json' -d '{"reason":"cited runbook matches"}' "$GATE/approve"

# or reject everything, with a reason
curl -s -X POST -H "Authorization: Bearer $GATE_APPROVE_TOKEN" -H 'x-gate-approver: river.lead' \
  -H 'Content-Type: application/json' -d '{"reason":"wrong service"}' "$GATE/reject"
```

To change the proposal before approving, send an edit, then confirm:

```sh
curl -s -X POST -H "Authorization: Bearer $GATE_APPROVE_TOKEN" -H 'x-gate-approver: river.lead' -H 'Content-Type: application/json' \
  -d '{"kind":"edit","itemId":"proposal","reason":"narrow the change","payload":{"title":"Fix: key","proposal":"Add region to the key only","files":["src/cache/key.ts"],"confidence":0.86,"sources":[]}}' \
  "$GATE/decisions"
curl -s -X POST -H "Authorization: Bearer $GATE_APPROVE_TOKEN" -H 'x-gate-approver: river.lead' "$GATE/confirm"
```

A `409` means the store refused: the gate expired, was already decided, a reason is missing, or the second-person rule applies.

## What happens after a confirm

The run resumes at the step after the gate, once. For `defect-responder` that is `fix`: it runs ticket-to-pr only if the confidence is still at or above `DEFECT_FIX_CONFIDENCE`. The work lands on a branch in the repository worktree. Nothing is merged.

The gateway resumes the workflow by itself after a gate is confirmed (`onConfirmed` in `src/gateway/edges.ts`). Seen live for risk capture: after the first gate was approved, the run resumed and went on to its scoring step. The defect-responder resume was run only in `npm run sample:defect`, not through a running gateway.

## Export the audit log

```sh
npx tsx scripts/audit-export.ts --format csv --out audit.csv
npx tsx scripts/audit-export.ts --gate "$ID"            # one gate, JSON to stdout
SQLITE_DB_PATH=/data/factory-memory.db npx tsx scripts/audit-export.ts --format json
```

The file is written with mode 600. Store it somewhere admins of the gateway cannot edit if you need tamper evidence.

## Expired gates

A gate expires `GATE_EXPIRY_HOURS` after it opened (default 72). It then does nothing; the audit log shows an `expire` entry by `system`. To act on the defect again, send the event again; a new gate opens.

## Try it offline

`npx tsx scripts/sample-defect.ts` builds a temp repo and runs the whole trail: rejected uncited diagnosis, retry, cited suggestion, pause, approval, resume, fix.
