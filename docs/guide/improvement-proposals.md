# Improvement proposals: the factory suggests changes to its own definition

When the same kind of failure keeps happening, the factory says so, shows you the runs, and can open a pull request that changes its definition file (`factory.json`).

## What it is for

Every failed or held run is stored with a fault code: a short name for why it stopped, such as AGENT_TIMED_OUT (the coding agent ran out of time). One failure says little. The same cause on three or more tickets says the factory's setup may be wrong. This command finds those repeats and proposes a fix you can review, with the runs that led to it as evidence. It never changes anything unless you ask, and it never merges.

## How to turn it on

1. Run the gateway with the job ledger on (it is on by default; the setting is `JOB_LEDGER_ENABLED`), so failed runs are stored.
2. Read the report. Nothing is changed:

   ```sh
   npm run factory -- improve propose
   ```

   Add `--days 7` to read only the last week (default 30 days, at most 365), or `--json` for one JSON object.
3. To compare against your own definition, set `FACTORY_DEFINITION` to it, or run the command in the folder that holds `factory.json`.
4. To open a pull request, the definition must be checked in to a git repository with an `origin` remote, and `VCS_PROVIDER` must name your code host. Then:

   ```sh
   npm run factory -- improve propose --open-pr
   ```

## Run it on a timer (optional)

The gateway can run the same report by itself. It is off until you set it:

1. Set `IMPROVE_PROPOSE_HOURS=24` (any whole number of hours from 1 to 168) and restart the gateway. The first report runs that many hours after the gateway starts.
2. Each run writes one line to the gateway log, `timed improvement report ran`, with how many failed runs it read and which causes repeated. With `personas` or `workflows` as targets, it also names each lesson's and each workflow rule's status, and names any branch that holds a lesson back: the lesson's own branch with no open pull request (declined: a person closed it, or opening the pull request failed after the push; check it, then delete it to allow the lesson again), the lesson's own branch when the factory could not check its pull request (no code host is set, or asking it failed), or another lesson's proposal branch for the same persona. In those last two cases nothing is said about deleting: the lesson waits until that branch is merged, closed or deleted.
3. When it finds a change, it sends a notice through your notify setting (`NOTIFY_ADAPTER`; by default a file under `NOTIFY_DIR`), on the channel `factory-improve`. The notice names the change and the commands to read the report and open the pull request. It is sent once per proposal, not on every run (after a gateway restart you may get it once more).
4. To have the gateway open the pull request itself, also set `IMPROVE_PROPOSE_OPEN_PR=true`. This needs `VCS_PROVIDER` set to your code host, or the gateway refuses to start. The same rules as `--open-pr` apply: one pull request per proposal, "already proposed" when it is open, and it never merges. It opens the pull request only when the factory is idle: no ticket waiting or running, no job still open in the job ledger, and no gap scan running. Otherwise it skips that run and writes `timed improvement report skipped: tickets or a scan are queued or running; trying again next tick` to the log with the counts, and tries again at the next run. If it cannot tell whether work is going on, it skips too (logged at warn). If your factory is never idle when the timer runs, open the proposal by hand with `npm run factory -- improve propose --open-pr`.
5. If a run cannot read the database or the definition, the log shows `timed improvement report found problems` with the reason, and nothing is sent.

Inside the gateway the report reads the database file the gateway already has open, so it makes no temporary copy.

## Let a model sort runs with no known cause (optional)

Some runs stop for a reason no fixed rule knows. The report lists them under the fault code `UNCLASSIFIED`, which tells you nothing about what went wrong. A model can suggest a known cause for them. It is off until you set it:

1. Set `IMPROVE_CLASSIFY_MAX_RUNS=10` (any whole number from 1 to 50). This is the most runs one report sends to the model, one call each, so it caps the cost. The report uses your low-tier model: the one `MODEL_LOW_PROVIDER` names, or, when `MODEL_CHAIN_LOW` lists several, those in turn. With a list, one call moves to the next model when one is unavailable, so a run's error text can reach more than one model and cost more than one attempt. With the free local default, the model runs on your own machine.
2. Run the report as usual. A new section shows how many unclassified runs were sent, and for each known cause the model chose: "the model suggests AGENT_TIMED_OUT on 2 tickets", what that code means, and the runs as evidence.
3. These are suggestions for you to check. By default they never change `factory.json`, never open a pull request and never send a notice, because the model read the run's own error text, which can quote a ticket and could try to steer it. To let some of them lead to a pull request, see the next section.
4. A run stays unclassified when the model fails, takes more than 30 seconds, or answers with anything other than a code on the factory's list. The whole step also stops after 2 minutes: a call still going is stopped, the rest are not sent, and the report says so. The report never fails because of the model.
5. The step runs after the pull request (with `--open-pr` or `IMPROVE_PROPOSE_OPEN_PR=true`) is opened, and on the timer after the notice is sent, so it never delays either. (With `IMPROVE_CLASSIFY_OPEN_PR=true` it runs first instead; see the next section.) A wrong value for `IMPROVE_CLASSIFY_MAX_RUNS` (such as 51) only skips the model step; the pull request still opens.
6. Where you see the result: when you type the command, in the report. On the gateway timer, in the gateway log, as one line `timed improvement report model suggestions` with how many runs were sent and, for each cause the model chose, how many runs and tickets. The line has no run text. For the job ids behind it, run `npm run factory -- improve propose` by hand. With no suggestion, nothing extra is logged.
7. The run's error text goes to the model marked as untrusted data, cut to 2000 characters. It is never printed in the report.
8. Cost: when the gateway timer runs the report and cost tracking is on (`COST_PRICING_PATH` names a price list), the step's model calls are stored as one run named `factory-improve` on the Cost screen and count towards the spending limit (`COST_LIMIT`). The Dashboard's "Most expensive runs" list shows only ticket runs, so this one is not listed there, but it is in the totals. If the spending limit is already reached, the timer skips the step and logs why. When you type the command yourself, its calls are not recorded; `IMPROVE_CLASSIFY_MAX_RUNS` is then the only limit.

Set `IMPROVE_CLASSIFY_MAX_RUNS=0` (the default) to turn it off.

## Let a model label lead to a pull request (optional)

By default the model's labels are only suggestions. You can let them count as evidence for a change, so that `--open-pr` or the timer opens a pull request for it. You still review it, and the factory never merges it. It is off until you set it:

1. Turn on the model step above (`IMPROVE_CLASSIFY_MAX_RUNS` above 0), then set `IMPROVE_CLASSIFY_OPEN_PR=true`. On its own, this setting does nothing.
2. A label counts only for a cause the factory already has a fix for. Today that is one cause: AGENT_TIMED_OUT (the coding agent ran out of time), whose fix doubles the agent time limit (`agents.timeoutMs` in `factory.json`), up to 4 hours. A label for any other cause, such as AGENT_FAILED (the agent stopped with an error), stays a suggestion in the report. The model can add evidence to a known fix; it can never choose a new one.
3. The cause still needs 3 different tickets, counting the rules' runs and the model's runs together. A ticket counts once, even when one of its runs was sorted by the rules and another by the model. For example, 2 tickets that timed out plus 1 ticket the model sorts as timed out make 3, and the change is proposed.
4. In the report and the pull request, every run the model sorted is marked "labelled by the model, not by the fixed rules", so you know which evidence to check first. The timer's notice lists no runs, so it says how many of them the model labelled. The pull request still holds only values the factory made (codes, job ids, ticket ids, times), never the run's own text or the model's reply.
5. With this setting on, the model step runs before the proposal is built, because its labels can change it. On the timer, the factory checks again that no ticket or scan is running after the model step and just before it opens the pull request. If one is, it opens nothing, sends no notice, logs `timed improvement report skipped: tickets or a scan are queued or running; trying again next tick`, and tries again at the next run. A gateway that is shutting down opens nothing either.
6. If the model step is skipped, throws, or stops at its 2-minute limit, none of its labels count. The report and the pull request then hold only what the fixed rules found.
7. Cost: on the timer, the gateway remembers each run's answer, so a run is sent to the model once, not on every run of the report; only new runs cost. A restart forgets the answers once. A call that failed is tried again. (With this setting off, the timer sends the runs again every time, up to `IMPROVE_CLASSIFY_MAX_RUNS`, even while the pull request is open.)
8. Because the model step can take a couple of minutes, the factory checks that your base branch's `factory.json` still has the value the proposal started from. If someone changed it meanwhile, it opens nothing and says "run the report again". This check applies to every proposal.

Set `IMPROVE_CLASSIFY_OPEN_PR=false` (the default) to turn it off. The report is then exactly as it was before.

## Lessons for the agents' instructions (optional)

Set `IMPROVE_PROPOSE_TARGETS=personas` and the report can also propose one fixed lesson line for an agent's written instructions (a persona file in `personas/`) when one cause keeps repeating. Every line was written and reviewed in advance, in `src/improve/persona-lessons.ts`; no text from a failed run is ever copied in. Empty (the default) keeps the report exactly as it was. An unknown name, such as `gates`, stops the gateway at start. `factory.json` cannot set the setting, so a file the report may change can never widen what the report may change.

1. **Dry run by default.** The report gains a section, "Lessons for the agents' instructions". It lists each lesson the factory would add and why, or why not: for example a cool-down of 14 days after the persona file last changed, a proposal already on the remote, or too few tickets since the file took effect. It writes nothing.
2. **One pull request with `--open-pr`.** With `--open-pr` (typed) or `IMPROVE_PROPOSE_OPEN_PR=true` (the timer), it opens one pull request for the first lesson it would propose whose wording the owner approved, adding that one line to the persona file. The factory never merges it.
3. **Unapproved wording gets no pull request.** Such a lesson is marked "draft wording, awaiting approval", and the report says why no pull request was opened.
4. **Checks before the push.** The file on the base branch must be the one the report read; the lesson must not have been taken out there before; the persona folders must still load; and the golden tickets (`npm run replay:golden`) must give the same outcomes before and after the line, run in place. That last check only proves the folders load; it does not show the line helps. On the timer, the push is also skipped when a ticket or scan has started, or the gateway is stopping; the next run tries again.
5. **Notices.** The timer sends one notice when such a pull request opens, and tries again at the next run if the notice could not be sent.

To count only failures after a change took effect, the gateway notes at each start which persona files and which `factory.json` it loaded (a hash and the lesson ids, never the text, in the `instruction_loads` table), whenever `IMPROVE_PROPOSE_TARGETS` names a target.

## Workflow changes (optional)

Set `IMPROVE_PROPOSE_TARGETS=workflows` (or `personas,workflows`) and the report can also propose a change to the `workflows` section of `factory.json`. Only fixed rules can make one, and only a change that adds care: a person gets longer to answer, or a check is switched on. A change that would switch a stage off, shorten a time, or touch any other field is refused before anything is committed.

1. **Rule W2, built.** When the plan gate expired (fault code GATE_EXPIRED: no one answered the plan gate in time) on 3 or more different tickets, it doubles `workflows.ticketToPr.plan.gate.expiryHours`, never above 168 hours (a week). The value it starts from is the section's own, else `GATE_EXPIRY_HOURS` from the shell or `.env`, else `limits.gateExpiryHours` in `factory.json`, else 72. Nothing is proposed when the plan stage is off. A typed `improve propose` reads its own shell's and `.env`'s settings, which may not be the gateway's, so with `--open-pr` it opens a W2 pull request only when the plan section of `factory.json` sets the expiry; otherwise the report says why, and the gateway's own timer (`IMPROVE_PROPOSE_OPEN_PR=true`) can open it.
2. **Rule W1, built.** When reviews were rejected (fault code REVIEW_REJECTED) or the same failure came back after a repair (NO_PROGRESS) on 3 or more different tickets, it switches the plan stage on: before any code is written, a person approves each ticket's plan. Every new ticket sent to the gateway's ticket webhook (the `/webhooks/jira-or-ado` route) then waits for a person; tickets from chat intake and other routed sources, scan tickets, defect fixes, pull-request feedback runs and resumed runs do not plan. It is the step after the lesson: it is proposed only when the matching lesson is already in the persona file, the gateway has run with it, and the failure kept repeating after that. A typed run never opens it, because the plan stage needs the gate approval token and the job ledger where the gateway runs, which only the gateway's own timer can check; the report says so.
3. **The same rules as lessons.** It is a dry run by default (a section "Workflow changes in factory.json"), and `--open-pr` or `IMPROVE_PROPOSE_OPEN_PR=true` opens one pull request, never merged. Runs count only after `factory.json` as it is now took effect, there is a cool-down of 14 days after `factory.json` last changed, only one `factory.json` proposal is open at a time (it is checked again just before the push), and the push is skipped when a ticket or scan has started. If the pull request opens but its temporary folder cannot be removed, the report keeps the pull request and prints a warning. The timer sends one notice when such a pull request opens.

## Did an earlier change help? (optional)

With any target in `IMPROVE_PROPOSE_TARGETS`, the report also has a section "Earlier changes in effect". It lists each fixed lesson in a persona file, the plan stage switched on, and the plan gate expiry in effect, whoever set them, that the gateway is using now. For each it shows when it took effect, what each of its causes means, and how many different tickets those causes hit in the 30 days before and in the time since (at most 30 days). Each span is read on its own; when a read reaches its limit of 2000 runs, or a span starts more than a year ago, the report says the count is not known exactly instead of showing a number that could be too low, and a span wholly more than a year ago is shown as not read. An expiry entry says "(the plan stage is off)" when the plan stage is not switched on, because the expiry then does nothing. Small counts prove little, and other changes land too, so a drop is not proof that the change helped; it is there for a person to read.

## What happens, step by step

1. The command opens the gateway's database file (`SQLITE_DB_PATH`) read-only and reads the failed and held runs from the window, and the lessons whose runs were held more often than they helped. When the gateway is stopped and the database is in WAL mode (SQLite's write-ahead log, the gateway's default), it reads a temporary copy, so the only files SQLite may add next to the database (`-wal` and `-shm`) are ones the running gateway has anyway.
2. It puts each run under its fault code and counts different tickets, so a ticket that failed twice counts once.
3. A cause on 3 or more tickets is "repeated". For each one the report shows what the code means and every run behind it: the job id, the ticket, when, and the branch where the work was kept.
4. Where the definition has one safe change for the cause, the report proposes it. Today there is one: when agents keep running out of time, the agent time limit (`agents.timeoutMs` in `factory.json`) is doubled, up to 4 hours. If your shell or `.env` sets `AGENT_TIMEOUT_MS`, that value wins over `factory.json`, so the report shows it and tells you to change it there instead. Every other cause, such as failing checks or the spending limit, gets advice only, because a person must decide.
5. Without `--open-pr`, you apply a change you agree with by editing `factory.json` through a pull request, and check it with `npm run factory -- definition validate`.
6. With `--open-pr`, the factory first asks your code host whether this same change already has an open pull request. If it has, the report says "Already proposed" with the link, and nothing is pushed.
7. Otherwise it makes a branch named `factory-improve/` plus a short code, starting from the base branch. It changes only the definition file, checks it against the definition schema, refuses if any other file changed, and opens one pull request that lists the changes and the runs as evidence. A person reviews and merges it, or closes it. The factory never merges it and never force-pushes. If an old `factory-improve/` branch for the same change is still on the code host with no open pull request, the command stops and asks you to delete that branch first, because someone may have added commits to it. Its Fix line is the exact `git push origin --delete factory-improve/…` command for that branch.
8. The definition file must really be inside the repository. If `FACTORY_DEFINITION` reaches it through a link into another folder, the command stops.

## Where you see the result

- In the terminal: the report, and the pull request link when one was opened.
- On your code host: the pull request, titled `Factory improvement: …`, for example `Factory improvement: agent time limit 15 minutes to 30 minutes`. Its body follows the same rule as the evidence lines below.
- In the report, evidence lines hold only values the factory made itself (fault codes, job ids, ticket ids in branch-safe form, branch names), never the run's own reason text, which can quote a ticket. A branch-safe ticket id is lower case with odd characters replaced: `ACME-42` shows as `acme-42`, and `jira:SHOP-1` as `jira-shop-1-14f1682a`, where the last part is a short code that keeps two similar ids apart.
- A job id matches a row on the console's Dashboard.

## How to turn it off

1. It runs when you type the command, or on the timer when `IMPROVE_PROPOSE_HOURS` is above 0. Set it to `0` (the default) to stop the timer. Leave out `--open-pr` (and `IMPROVE_PROPOSE_OPEN_PR`) and nothing is changed.
2. To undo a proposal, close its pull request without merging.

## Settings

| Setting | Default | What it does |
|---|---|---|
| `FACTORY_DEFINITION` | (blank) | The definition file to compare against; without it, `./factory.json` is used when it exists. |
| `VCS_PROVIDER` | `none` | Must name a code host for `--open-pr`. |
| `AGENT_TIMEOUT_MS` | `900000` (15 minutes) | The agent time limit. When the shell or `.env` sets it, the report advises changing it there. |
| `SQLITE_DB_PATH` | `./data/factory-memory.db` | Where the runs and lessons are read from. |
| `IMPROVE_PROPOSE_HOURS` | `0` (off) | Hours between runs of the report inside the gateway, up to 168 (a week). |
| `IMPROVE_PROPOSE_OPEN_PR` | `false` | With the timer on, open the pull request instead of only sending a notice. Needs `VCS_PROVIDER`. |
| `IMPROVE_CLASSIFY_MAX_RUNS` | `0` (off) | The most runs with no known cause (`UNCLASSIFIED`) one report sends to the low-tier model to sort, up to 50. Its labels are suggestions unless `IMPROVE_CLASSIFY_OPEN_PR` is on. |
| `IMPROVE_CLASSIFY_OPEN_PR` | `false` | Let the model's labels count towards a change, only for a cause with a fix (today AGENT_TIMED_OUT) on 3 or more tickets, so a pull request may open. Marked lines show which runs the model sorted. |
| `IMPROVE_PROPOSE_TARGETS` | (blank, off) | Extra things the report may propose changes to: `personas`, `workflows`, or both, comma-separated. With a target set, the gateway records which instruction files each start loaded (`instruction_loads`). With `personas`, the report lists the lessons it would add, and `--open-pr` or `IMPROVE_PROPOSE_OPEN_PR` opens one pull request for an approved lesson (never merged). With `workflows`, it lists the fixed changes that only add care: W2 doubles the plan gate's expiry after repeated expired gates (up to a week), and a typed `--open-pr` opens it only when the plan section of `factory.json` sets the expiry; W1 switches the plan stage on after repeated rejected reviews, or repeated failed repairs, that an active lesson did not stop, and only the gateway timer with `IMPROVE_PROPOSE_OPEN_PR=true` opens it. With a target set, the report also lists the earlier changes in effect, with their causes before and after (ADR 0147). |
| `NOTIFY_ADAPTER` | `file` | Where the timer's notice goes: `file` (under `NOTIFY_DIR`) or `stdout`. |

Technical record: ADR 0135, linked as [`../decisions/0135-improvement-proposals-against-the-definition.md`](../decisions/0135-improvement-proposals-against-the-definition.md). The persona and workflow proposals (accepted): ADR 0147, linked as [`../decisions/0147-improvement-proposals-for-personas-and-workflows.md`](../decisions/0147-improvement-proposals-for-personas-and-workflows.md).
