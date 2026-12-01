# Scans: the factory looks for work by itself

A scan runs a checking tool over your repo on a timetable and turns each problem it finds into a ticket.

## What it is for

The factory normally waits for someone to send it a ticket. A scan lets it find work by itself. On a timetable you choose (for example once a day), it runs a checking tool over your repo, collects the problems the tool finds (called "gaps"), and writes each one up as a ticket. Scans are off by default, and the factory runs fine without them.

## How to turn it on

1. Turn scans on: `npm run factory -- config set SCAN_ENABLED=true`.
2. Say how often each kind of scan runs: `npm run factory -- config set SCAN_SCHEDULE=design=daily`. The kinds are `testing`, `security`, `design` and `other`. The times are `hourly`, `daily`, `weekly` and `monthly`.
3. That is enough. With no tool named, the factory uses the agent scanner (see below).
4. Optional: pick other tools with `SCAN_ADAPTERS`, for example `npm run factory -- config set SCAN_ADAPTERS=agent,command`.
5. Restart the gateway (`npm start`).

If the scan setup is still broken (for example `SCAN_ADAPTERS=command` with no `SCAN_COMMAND`), the gateway still starts. Scans stay off, and the startup log says what is missing. `npm run factory -- config check` says the same, with a Fix.

## What happens, step by step

1. **Pick the tool.** `SCAN_ADAPTERS` names one or more tools:
   - `agent` (the default): an AI coding agent reads a throwaway copy of the repo and suggests small improvements. It is not allowed to edit any file. The read-only `improver` persona in the shipped `personas/` folder enforces this.
   - `command`: any program you name in `SCAN_COMMAND`. It must print one problem per line as JSON. `SCAN_COMMAND_DIMENSION` says what kind of problems it looks for.
   - `stryker`: mutation testing. It changes your code on purpose, in small ways, and checks that your tests notice. A change the tests miss is a gap in your tests.
2. **Run on time.** The gateway runs each kind of scan when `SCAN_SCHEDULE` says it is due. A scan that runs longer than `SCAN_TIMEOUT_MS` is stopped.
3. **Give each problem a fixed id.** Each problem has a fingerprint (a stable id), so the same problem is never ticketed twice.
4. **Filter.** Problems below `SCAN_MIN_SEVERITY` are listed but not ticketed. At most `SCAN_MAX_TICKETS_PER_RUN` tickets are made per run; the rest wait for the next run.
5. **Dry run first.** By default (`SCAN_DRY_RUN=true`) the scan sends nothing and writes nothing. It only counts the tickets it would make and shows them on the Dashboard.
6. **Real tickets, when you allow it.** With `SCAN_DRY_RUN=false`, each ticket goes to `SCAN_TICKET_PROJECT` through the ticket adapter (`TICKET_ADAPTER`). With the default adapter, `file`, tickets are files in `TICKET_DIR` (default `./data/tickets`) and the project is only a label. With `github-issues`, the project is the repo (for example `IcodeNet/ai-software-factory`) and each problem becomes a GitHub issue there. The factory refuses to send real tickets without a project, so they never land somewhere random.
7. **For the agent scanner only.** `SELF_IMPROVE_MODE=auto` sends its suggestions straight into the factory's own queue instead, so the factory works on them itself. The default, `draft`, goes through steps 5 and 6.

## Where you see the result

- The Dashboard, in the Scans panel: each run, its kind, its state, and for example "2 finding(s), 2 ticket(s) drafted, none sent".
- The gateway log: one line per run, for example `scan agent (design): 1 findings, 1 tickets (dry run), 0 held back`.
- To run every scan once now, whatever the timetable says: `npm run factory -- scan run`. This is a dry run unless you turned the dry run off.

## How to turn it off

1. `npm run factory -- config set SCAN_ENABLED=false`.
2. Restart the gateway.

## Settings

| Setting | Default | What it does |
|---|---|---|
| `SCAN_ENABLED` | `false` | Turns scans on. |
| `SCAN_ADAPTERS` | `agent` when scans are on | Which tools run: `agent`, `command`, `stryker`. |
| `SCAN_SCHEDULE` | empty | How often each kind runs, like `testing=weekly,security=daily`. Empty means only `scan run` by hand. |
| `SCAN_COMMAND` | not set | Your own tool, for `command`. |
| `SCAN_COMMAND_DIMENSION` | `testing` | What your command looks for. |
| `SCAN_DRY_RUN` | `true` | Counts tickets and sends none. |
| `SCAN_MAX_TICKETS_PER_RUN` | `3` | Most tickets per run. |
| `SCAN_MIN_SEVERITY` | `low` | Problems below this are not ticketed. |
| `SCAN_TIMEOUT_MS` | `1800000` (30 minutes) | Stops a scan that runs too long. |
| `SCAN_TICKET_PROJECT` | not set | Where real tickets go. Needed when the dry run is off. |
| `SCAN_TICKET_TYPE` | `Task` | The tracker's work-item type. |
| `SELF_IMPROVE_MODE` | `draft` | `auto` queues agent suggestions for the factory itself. |

Technical record: [ADR 0084](../decisions/0084-scheduled-gap-scans.md), [ADR 0107](../decisions/0107-self-improvement.md), [ADR 0121](../decisions/0121-optional-features-never-stop-the-gateway.md).
