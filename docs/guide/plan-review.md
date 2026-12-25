# Plan review: a person approves the plan before any code is written

The factory writes a short plan for a ticket and waits for a named person to approve it before the coding agent starts.

## What it is for

A coding agent can spend a whole run going the wrong way. With plan review on, a planner agent first writes a plan: a short list of the changes it will make, each with the files it touches, and the risks. A person approves the plan, edits it, or asks for changes. Only an approved plan goes to the coding agent. It is off by default, and it applies only to tickets sent to the webhook, not to scan tickets or defect fixes.

## How to turn it on

1. Make the gate token, the shared secret a person sends to answer a gate. Run this in the shell that starts the gateway; it makes the token once, keeps it in a file only you can read, and reads it back in every later shell:
   `mkdir -p ~/.config/ai-software-factory && { [ -s ~/.config/ai-software-factory/gate_approve_token ] || (umask 077 && openssl rand -hex 32 > ~/.config/ai-software-factory/gate_approve_token); } && export GATE_APPROVE_TOKEN="$(cat ~/.config/ai-software-factory/gate_approve_token)"`
2. Keep the job ledger on (it is on by default). The ledger is the list of jobs kept on disk, so an approved plan is not lost in a restart: `npm run factory -- config set JOB_LEDGER_ENABLED=true`
3. Add this block to your `factory.json` (the file `FACTORY_DEFINITION` names), and change it by pull request:

   ```json
   "workflows": { "ticketToPr": { "plan": { "enabled": true, "maxAttempts": 1, "maxRevisions": 1, "gate": { "expiryHours": 48 } } } }
   ```

   `maxAttempts` is how many times the planner may try per round (1 to 3). `maxRevisions` is how many times a person may ask for changes (0 to 2). `expiryHours` is how long a plan waits for an answer (1 to 168). The Pipeline screen's **Copy JSON snippet** button gives you this block.
4. Restart the gateway. It refuses to start with plan review on if `GATE_APPROVE_TOKEN` is not set or the job ledger is off, and the message ends with a Fix line.

To try the whole flow offline first: `npm run sample:workflow -- --plan`, or `npm run sample:workflow -- --plan --reject` to see a round of changes.

## What happens, step by step

1. A ticket arrives at the webhook. Triage and recall run as always.
2. The planner reads a temporary copy of the code (it may not change any file) and writes the plan.
3. The run stops at a **plan gate**: a saved stop that waits for a person. No branch or worktree exists yet.
4. You answer it with the gate calls below. Each call needs the token and your handle (letters, digits, `.`, `_` or `-`; no email address). In these examples the gateway listens on `http://127.0.0.1:3000` and `<id>` is the gate id from Waiting on you.
   - **Approve:**
     `curl -X POST -H "Authorization: Bearer $GATE_APPROVE_TOKEN" -H "x-gate-approver: <your-handle>" http://127.0.0.1:3000/gates/<id>/approve`
   - **Edit, then confirm:** send your version of the plan, then confirm. A plan that is not a valid plan is refused with `409` (the request conflicts with the gate's state).
     `curl -X POST -H "Authorization: Bearer $GATE_APPROVE_TOKEN" -H "x-gate-approver: <your-handle>" -H "Content-Type: application/json" -d '{"kind":"edit","itemId":"plan","reason":"<why>","payload":{"steps":[{"summary":"<change>","files":["<path>"]}],"risks":[]}}' http://127.0.0.1:3000/gates/<id>/decisions`
     `curl -X POST -H "Authorization: Bearer $GATE_APPROVE_TOKEN" -H "x-gate-approver: <your-handle>" http://127.0.0.1:3000/gates/<id>/confirm`
   - **Ask for changes:** reject with a reason. While change requests are left, this starts one planner run with your reason, and a new gate opens. At the limit, a reject ends the run.
     `curl -X POST -H "Authorization: Bearer $GATE_APPROVE_TOKEN" -H "x-gate-approver: <your-handle>" -H "Content-Type: application/json" -d '{"reason":"<what to change>"}' http://127.0.0.1:3000/gates/<id>/reject`
5. After an approval, the factory writes the code with the plan as a guide, checks it, and opens the pull request, as for any ticket. The pull request says the run resumed after a plan review.
6. **Expiry:** if no one answers within `expiryHours`, the gate expires. The run ends as failed with the fault code GATE_EXPIRED (the code for "no one answered the plan gate in time"), nothing is deleted, and you can send the ticket again to plan afresh.

## Where you see the result

- **Dashboard → Waiting on you:** each waiting plan, with its ticket, what it asks and the gate calls to answer it.
- **Dashboard → job list:** the ticket reads "Waiting for plan review", then "In progress after plan review" once you answer, then its result.
- **Pipeline screen:** the Plan box and a Plan gate box showing how many plans wait now.
- **The ticket itself:** with `TICKET_WRITE_BACK=on`, the result is posted on the ticket.

## How to turn it off

1. Set `"enabled": false` in the `workflows.ticketToPr.plan` block of `factory.json`, or remove the block.
2. Restart the gateway. Tickets then go straight from recall to the coding agent, as before.

## Settings

| Setting | Default | What it does |
|---|---|---|
| `GATE_APPROVE_TOKEN` | not set | The shared secret a person sends to answer a gate. Needed for plan review. |
| `JOB_LEDGER_ENABLED` | `true` | Keeps jobs on disk so an approved plan survives a restart. Needed for plan review. |
| `GATE_EXPIRY_HOURS` | `72` | How long a gate waits when `factory.json` sets no `expiryHours`. |
| `FACTORY_DEFINITION` | not set | The `factory.json` file that holds the plan block. |

Technical record: [ADR 0130](../decisions/0130-stages-as-data.md).
