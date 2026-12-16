# Stop, steer and pause: control a ticket while it runs

You can stop a live run, send a note to a running ticket, or pause the whole queue, without stopping the gateway.

## What it is for

Once a ticket starts, it can run for a long time. You may see that it is wrong, or that the agent is missing one fact, or you may need to hold all new work for a while. These three controls cover that:

- **Stop** ends one live run and keeps its work.
- **Steer** sends a short note to a running ticket. The agent reads it on its next repair.
- **Pause** holds the queue. New tickets are still accepted, but none starts until you resume.

The Dashboard also shows "Last output N s ago" on a running ticket, so you can tell a slow agent from a stuck one.

## How to turn it on

The three controls are HTTP routes (web addresses the gateway answers). They exist only when `GATE_APPROVE_TOKEN` is set. They use the same token and the same handle header as the review gates.

1. Make a token. The factory never writes this secret for you. Set it in the shell that starts the gateway: `export GATE_APPROVE_TOKEN="$(openssl rand -hex 32)"`. It must be at least 16 characters and differ from `WEBHOOK_SECRET` and `EVENTS_READ_TOKEN`.
2. Restart the gateway (`npm start`) from that shell. With no token, none of these routes exist.
3. Pick a handle for yourself, such as `river.lead`. Send it in the `x-gate-approver` header on every call. It may use letters, digits, `.`, `_` and `-` (up to 64 characters). An email address is refused. The handle goes on record as who made the change.
4. Optional, so that a silent agent is caught by itself: `npm run factory -- config set AGENT_IDLE_TIMEOUT_MS=300000`. This is 5 minutes. A ticket whose agent prints nothing for that long is held. The default, `0`, is off.

"Last output N s ago" needs no setting. It shows on the Dashboard as soon as the job ledger is on (`JOB_LEDGER_ENABLED`, on by default).

## What happens, step by step

**Stop a live run**

1. Find the run id. In the Monitor screen, each run is listed by id, for example `ticket-to-pr:TICKET-42:1a2b3c4d`.
2. Send the stop. `drain` lets the step that is running now finish, then stops before the next step or attempt. `force` abandons the running step at once and kills the agent process.

   ```sh
   curl -X POST -H "Authorization: Bearer $GATE_APPROVE_TOKEN" -H "x-gate-approver: river.lead" -H "Content-Type: application/json" -d '{"mode":"drain"}' "$GATEWAY_URL/control/runs/<run id>/stop"
   ```

3. The gateway answers `202`. A second request does not replace the first, but `force` after `drain` upgrades it. The first person stays on record.
4. The work so far is committed to the quarantine branch. Nothing is deleted. The run closes with the outcome `cancelled`, naming who stopped it and how, and the fault label is RUN_CANCELLED: "A person stopped this run. The work so far is on the quarantine branch; resume it or close it." To carry on from that branch, use `npm run factory -- resume --ticket FILE`.
5. A stop is not an undo. After a `force`, the agent may have written half a change. That half change is kept on the branch for you to read.
6. A run that has ended, or one lost in a gateway restart, answers `404`. A ticket still waiting in the queue has no run yet, so you cannot stop it this way. A run paused at a gate is not live either.

**Steer a running ticket**

1. Find the run id, as above.
2. Send the note. It is 1 to 1000 characters.

   ```sh
   curl -X POST -H "Authorization: Bearer $GATE_APPROVE_TOKEN" -H "x-gate-approver: river.lead" -H "Content-Type: application/json" -d '{"note":"Use the existing money helper in src/money.ts"}' "$GATEWAY_URL/control/runs/<run id>/steer"
   ```

3. The gateway masks secrets in the note and answers `202`. A run holds at most 5 waiting notes; the sixth gets `429`. An unknown or finished run gets `404`.
4. The next repair prompt, or the next review fix prompt, ends with "A person watching this ticket sent these notes. Follow them unless they conflict with the constraints above:" and one line per note, `- <your handle>: <note>`. Each note is used once.
5. A note never reaches the first edit of a run already under way. It never changes the checks, the review or the push rules. Notes waiting for the next prompt live in memory, so a gateway restart drops them.
6. When the job ledger is on (`JOB_LEDGER_ENABLED`), the gateway also keeps a short record of each accepted note: the ticket id, the run id, your handle, the time and how many characters the note had. The note's words are not kept. The record lets the Dashboard count steering notes under "Times work needed a person", and a steered ticket is not counted as hands-off. Records older than `JOB_LEDGER_RETENTION_DAYS` days are deleted when the gateway starts and every `JOB_LEDGER_PURGE_HOURS` hours after that (6 by default), but never while the ticket's own job record is still kept.

**Pause and resume the queue**

1. Pause. The job that is running now finishes. Tickets that arrive are still accepted and saved, but none starts.

   ```sh
   curl -X POST -H "Authorization: Bearer $GATE_APPROVE_TOKEN" -H "x-gate-approver: river.lead" "$GATEWAY_URL/control/queue/pause"
   ```

2. The gateway answers with who paused and how many tickets are waiting. If two people pause, the first stays on record.
3. Resume when you are ready. Waiting tickets then start, one at a time.

   ```sh
   curl -X POST -H "Authorization: Bearer $GATE_APPROVE_TOKEN" -H "x-gate-approver: river.lead" "$GATEWAY_URL/control/queue/resume"
   ```

4. The pause lives in memory. A gateway restart starts the queue unpaused, and any saved tickets then run.

**Last output N s ago**

1. Each live run notes the time of its latest sign of life: the agent printed something, or a call finished.
2. The Dashboard shows that time for each running ticket as "Last output 14 s ago". After two minutes it reads in minutes, for example "Last output 5 min ago".
3. A long silence is the first sign of a stuck agent. That is the moment to steer or stop.

## Where you see the result

- Dashboard, job table: the line "Last output N s ago" under a running ticket.
- Dashboard, top banner: "The queue is paused by river.lead. 3 tickets are waiting; none starts until it is resumed." It shows the resume command as its fix.
- The sidebar badge: "Queue: 3 waiting, 1 running", or "Queue: paused by river.lead".
- Monitor: the closing event of a stopped run, with the outcome `cancelled` and the handle of the person who stopped it.
- The gateway log: `stop requested for a run`, `steering note for a run`, `queue paused`, `queue resumed` and `run stopped by a person`.
- The quarantine branch of a stopped ticket, holding the work so far.
- The pages hold no token, so they have no stop, steer or pause button. Use the shell commands.

## How to turn it off

1. Take the token out of the shell that starts the gateway: `unset GATE_APPROVE_TOKEN`.
2. Restart the gateway. The stop, steer and pause routes are gone. The review gates close too, because they use the same token.
3. If the queue is paused right now, resume it first. A restart also clears the pause.

"Last output N s ago" has no switch. It shows whenever the job ledger is on. To turn the idle catch off, set `npm run factory -- config set AGENT_IDLE_TIMEOUT_MS=0`.

## Settings

| Setting | Default | What it does |
|---|---|---|
| `GATE_APPROVE_TOKEN` | not set | Turns on the stop, steer and pause routes, and the review gates. At least 16 characters. A secret: set it in your shell. |
| `AGENT_IDLE_TIMEOUT_MS` | `0` (off) | Holds a ticket whose agent prints nothing for this long. |
| `JOB_LEDGER_ENABLED` | `true` | Keeps the job list that the Dashboard and its "Last output" line read from, and the record of each steering note. |
| `JOB_LEDGER_RETENTION_DAYS` | `30` | How many days finished jobs and steering note records are kept. |
| `SHUTDOWN_TIMEOUT_MS` | `25000` | How long a gateway stop signal waits for the running ticket. |

Technical record: [ADR 0088](../decisions/0088-stop-a-live-run.md), [ADR 0115](../decisions/0115-steer-a-running-ticket.md), [ADR 0119](../decisions/0119-pause-the-queue.md), [ADR 0120](../decisions/0120-last-output-on-running-jobs.md).
