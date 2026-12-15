# The console: what each screen shows

The local console is a web page on your own computer with seven screens, one for each job: set up, watch, check, spend and read.

## What it is for

The console puts the factory's settings, health checks, live runs and costs on one page, so you do not need the command line for everyday use. It runs on your computer only. It listens on `127.0.0.1` (this machine, not the network). It also refuses to talk to a gateway that is not on this machine. Each screen below is one short section.

## How to turn it on

1. Build the pages once: `npm run build:ui`. If they are missing, `npm run factory -- ui` stops with the message "the ui pages are not built" and the fix `npm run build:ui`.
2. Start it: `npm run factory -- ui`. It prints a private link. The link carries a token (a private key for this session) after `#t=`. Open that link in your browser. Add `--port N` to use a port other than `4317`.
3. If your gateway is not at `http://127.0.0.1:3000`, set the shell variable GATEWAY_URL in the shell that starts the console. It must point at this computer (`127.0.0.1` or `localhost`), or the console refuses to start.
4. The Monitor, the Dashboard queue, the Cost screen and the Setup screen's PR template picker need the same `EVENTS_READ_TOKEN` in the shell that starts the gateway and in the shell that starts the console. If they differ, the page says: "the ui and the gateway must hold the SAME EVENTS_READ_TOKEN". If it is unset, the page shows a fix. If only the gateway lacks it, the page says the gateway does not serve its read-only routes, with the fix to set `EVENTS_READ_TOKEN` in the shell that starts the gateway and restart it. For the first run, see [start the factory](start-the-factory.md).

The token is removed from the address bar once the page loads. It is kept for the one browser tab, so a reload keeps working. Closing the tab forgets it. The token lasts until you stop the console.

## What happens, step by step

The sidebar lists the screens in this order. The title bar shows the name of the screen you are on. Setup is the home screen.

1. **Setup.** Opens as a guided wizard: one plain question per screen, with Back and Next. The steps are Tickets, Repository, Checks, Agent, Models, Pull requests, Scans and a Final check. Some steps are required and some can be skipped. Every answer is saved at once, with the same rules as the command line (`config set`). A refused answer shows the reason and a fix. Secrets are never typed here. The secret step shows the line to run in your shell. "All settings" shows every setting in sections with counts, with a search box and a Check button. Under each setting name a small line says where its value comes from: the shell, the settings file (`.env`), the factory definition (the file that `FACTORY_DEFINITION` names, often `factory.json`), or the built-in default. This is the same answer as the FROM column of `npm run factory -- config show`. If `FACTORY_DEFINITION` is set, a read-only "Factory definition" box shows its name, description and full path, whether it is valid (each problem with its fix), the settings it fills, and which of them the shell or `.env` overrides. If you change a value that came from the definition, a warning says that saving writes it to the settings file, and that line then wins over the definition file. `HOOKS_ENABLED` is the exception: the hooks in the settings file and in the definition file are combined, so the definition's hooks stay on. The warnings name the real settings file: `.env`, or the file `FACTORY_ENV_FILE` names. If you change a value the shell sets, a warning says saving has no effect while the shell sets it. This includes a variable the shell sets to an empty value (for example `export CHANGE_RISK_MODE=`): the value shown then comes from the definition or the default, but the empty shell variable still hides the settings file until you remove it from the shell (`unset CHANGE_RISK_MODE`) and start the console again. A gateway already started from that shell keeps the empty value until you restart it. "Back to the guided setup" goes back.
2. **Dashboard.** At the top, a "Waiting on you (N)" panel lists every gate that needs a decision and every run held for a person (stopped, or held because the change looked risky), oldest first: the ticket and what the work is, how long it has waited, what you are asked to do, and how to act. A gate shows its id and the gateway calls that answer it, with the gate approval token they need (the console has no review page for gates yet; see [Human gates](human-gates.md)). A held run shows why it stopped, each branch its work is kept on, a pointer to the triage guide on the Docs screen, and the command to carry on from the branch. It only reads; you act through those routes. If it cannot read the gateway, it says so. Below it, a "Last 30 days" panel: the share of finished tickets delivered with no person stepping in, how often work needed a person (decisions at a gate, resumes, tickets sent again, runs stopped for a person), the typical cost per delivered change and the typical time to finish a ticket, then the time each step of each workflow takes (typical, and slow: 9 in 10 runs took at most this) and the most expensive runs. A figure it cannot work out shows a dash and why, and a line says when the figures cover only part of the window. It is read when the page opens and on Refresh ([Monitor it](../software-factory/05-monitor.md#metrics-summary)). Below it, a Services box with Start, Stop, Restart and Show log for the gateway. Below it, "Send a ticket": pick a kind (Ticket, Defect, Alert, Change or Signal), a title and a description, and the console signs it and sends it to the gateway for you. Then a row of count tiles (Waiting, Running, Done, Failed, Needs a person). Click a tile to filter the list below it, and click it again to clear the filter. The table lists each job with its state, runs (how many times the queue started it; a restart counts again), age and detail, including its result: the pull request, the pushed branch, or why it was held. Finished jobs are folded away so live work comes first; press "Show finished (N)" to open them. Press **Delivered** to see only the finished tickets that left a pull request or a pushed branch ("no changes" does not count; the same rule as `GET /metrics/summary`). The line beside it says, for example, "2 of 3 finished tickets delivered". It counts the rows the page loaded (the newest 50), not the whole history. Under each job you also see its latest run: one chip per step (green passed, red failed, blue running, amber waiting for a person, dashed skipped), "Try 2 of 3 (verify)" for the step that retries, and, when it stopped, the fault code with one sentence of what to do next. With a review panel (`REVIEWER_ADAPTER=persona-agent` and `REVIEW_PANEL`), one tile per reviewer shows the latest try, green when it approved and red with its finding count when it rejected; a line per try says who approved or rejected it, for example "Try 1: rejected by verifier (2 findings)". If the queue is paused, a banner says who paused it. If scans are on, a Scans panel lists the latest scan runs. It refreshes every 10 seconds. It needs the job ledger on (`JOB_LEDGER_ENABLED`); otherwise it tells you so.
3. **Doctor.** Runs every start-up check and lists each as pass or fail, with detail. A failed check has an info button that opens a popup with the fix. Follow the fix, then press Re-run. The top line says "all required checks pass" or "problems found", and names the env file, the agent runner and the code host.
4. **Monitor.** Lists the runs the gateway has seen, newest first, with a live-stream status (live, reconnecting, off). Pick a run to see its steps as boxes joined by arrows, with each step's state, and the same steps again as a plain list. A Replay slider steps back through the run's events, and "Back to live" returns to the present. It needs the gateway running and the same `EVENTS_READ_TOKEN`.
5. **Pipeline.** Shows the steps every ticket goes through: Triage, Recall, Prepare, Baseline check, Implement, Verify and review, Change risk, Delivery check, Dispatch and Self-improvement. Steps that keep work safe are locked "Always on". Baseline check has an On/Off switch. Change risk and Self-improvement have a choice list. Prepare and Delivery check show whether they are on, with a link to edit them in Setup. A change is saved to your settings file and applies after the gateway restarts.
6. **Cost.** A chart of what runs cost, grouped by day, week or month, split into coding agents and the factory's own model calls. A line shows the total, how many runs were only estimated, and the agent cache hit share. If a spending limit is set, a line shows how much is used, and whether it was reached. If no costs are recorded, it says so. If the prices are the sample ones, a note says they are not real spend. It needs `COST_PRICING_PATH`, and the same `EVENTS_READ_TOKEN` as the gateway; if that token is unset, the screen shows the same message and fix as the Monitor.
7. **Docs.** Reads the project's documentation (the `docs` folder) inside the console, with no internet. Pick a page on the left, or type two or more letters in the search box to find a word in every page. Links between pages open in place. Links to other websites open in a new tab. Diagrams are drawn on the page.

### Help on every screen

- A question-mark button (or the `?` key) opens short help for the screen you are on.
- "Search commands" (or Ctrl K, Cmd K on a Mac) opens a command palette: type to filter, use the arrow keys, press Enter to run. Esc closes both.
- A sun or moon button switches between the dark and light theme. The choice is remembered.
- Wherever a problem has a fix, an info button opens a popup that says what went wrong and how to fix it, with a Copy button.
- The sidebar footer shows whether the gateway is running, its address, and the queue (waiting and running counts, or who paused it).

## Where you see the result

- In your browser, at the link `npm run factory -- ui` prints.
- The console never shows a secret. The Setup screen shows the shell line to add one instead.
- There is no screen for answering a human gate. See [human gates](human-gates.md) for the routes to use.

## How to turn it off

1. Press Ctrl C in the terminal where `npm run factory -- ui` is running.
2. Programs you started from the Dashboard's Services box are stopped with it. A gateway you started yourself outside the console keeps running.

## Settings

The console has no setting of its own to turn on. It reads and writes the same settings as the command line. These are the ones it reads itself. The shell variable GATEWAY_URL (default `http://127.0.0.1:3000`) is not a factory setting: it only tells the console where the gateway is.

| Setting | Default | What it does |
|---|---|---|
| `EVENTS_READ_TOKEN` | not set | Lets the Monitor, the Dashboard queue and the Cost screen read from the gateway. Must be the same in both shells. |
| `WEBHOOK_SECRET` | not set | Lets "Send a ticket" sign the ticket. Read from the env file or the shell, never typed in the page. |
| `JOB_LEDGER_ENABLED` | `true` | The Dashboard queue needs it on. |
| `COST_PRICING_PATH` | the shipped sample prices | The Cost screen needs a pricing file. `none` turns cost tracking off. |

Technical record: [ADR 0083](../decisions/0083-dashboard-job-queue-view.md), [ADR 0086](../decisions/0086-monitor-replay.md), [ADR 0090](../decisions/0090-fix-popup.md), [ADR 0092](../decisions/0092-docs-screen.md), [ADR 0096](../decisions/0096-pipeline-view.md), [ADR 0105](../decisions/0105-navy-ui-look.md), [ADR 0129](../decisions/0129-cost-route-read-token.md).
