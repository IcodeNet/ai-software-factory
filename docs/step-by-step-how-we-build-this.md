# Step by step: how we build this

This is the story of the project, one piece at a time, in the order we built it. It is written for a reader who does not write code.

One sample ticket travels through every chapter. We invented it:

> **ACME-101.** Acme Widgets: the checkout page shows a 500 error when the basket has a gift card.

(A 500 error is the code a website sends when something broke on its side.) Acme Widgets is not a real company.

Every output quoted below is real. It came from running the project's offline samples on 23 October 2026, in a throwaway folder. Where a sample uses its own invented ticket instead of ACME-101, the text says so. A few quotes come from a small throwaway script that ran the project's real code on ACME-101; those are marked "ACME-101 run".

## The idea

1. A ticket is a written request for work, such as "fix this bug".
2. Today a person reads it, changes the code, tests it and asks a colleague to check it.
3. AI coding tools can now do much of that. They are good, but they cost money for every word they read and write.
4. A lot of that money is wasted on tickets that need no code, on easy fixes, and on the same mistake made twice.
5. This project is a "factory" that sits between the ticket and the AI.
6. Cheap, simple checks run first. They decide if the ticket needs code at all, and how hard it is.
7. Only then does an AI coding agent (a program that edits code by itself) do the work, in a private copy of the code.
8. The factory runs the team's own tests. Work that fails is fixed, or parked for a person. It never goes out as finished.
9. When the factory learns from a mistake, it writes a short lesson and uses it next time.
10. People stay in charge. Nothing risky happens without a named person saying yes.

In one line: cheap checks first, the AI second, tests always, people last.

Where to look: [../README.md](../README.md), [architecture/overview.md](architecture/overview.md)

## 1. The problem and the goal

**The problem.** Big AI models are expensive. If every ticket goes straight to the best model, you pay top price for a typo fix, and you pay again when it repeats last week's mistake.

**The goal.** Ticket in, checked change out. The factory should:

- stop early, at no coding cost, when a ticket is not about code;
- send easy work to a small, cheap model and hard work to a bigger one;
- prove the change with the team's own tests before anyone sees it;
- park failed work on a separate branch (a named line of work in the code history) for a human, and never present it as done.

**ACME-101 at this point.** It is just a sentence in a ticket tracker (the tool where a team keeps its tickets). Nothing has happened yet.

In one line: spend the expensive model only on work that needs it, and prove every change.

Where to look: [architecture/overview.md](architecture/overview.md), [decisions/0001-typed-triage-before-llm.md](decisions/0001-typed-triage-before-llm.md)

## 2. The pieces, and why each is swappable

The factory talks to many outside things: the ticket tracker, the AI model, the coding agent, the code host. Each of these changes often. Vendors raise prices, close services, or a team prefers another tool.

So every outside thing sits behind a **port** (a small, fixed list of what the factory needs from it, such as "answer this yes/no question"). Each real tool plugs in through an **adapter** (a small piece of code that makes one tool fit one port). To change tool, you change one setting. The core of the factory does not change.

The main ports are:

- **decision**: answers small yes/no and pick-one questions, such as "does this need code?";
- **model**: an AI language model, in a cheap "low" tier and a stronger "high" tier;
- **agent runner**: the coding agent that edits files;
- **version control**: saves the change as a branch, and can open a pull request (a formal request for a colleague to review and accept a change);
- later: sources of work, ticket and notice outputs, search, owners and gates.

**ACME-101 at this point.** The factory does not care where ACME-101 comes from or which model fixes it. Those choices are settings.

In one line: every outside tool plugs in through a port, so any one can be swapped without touching the rest.

Where to look: [decisions/0015-provider-adapters-and-ports.md](decisions/0015-provider-adapters-and-ports.md), [architecture/components.md](architecture/components.md)

## 3. Free local defaults

A fresh copy of the project must run with no account, no key and no bill. Paid services stay possible, but only when someone turns them on.

The free defaults are:

- decisions: a **keyword** adapter (fixed word rules, no AI, works offline);
- models: a model server running on your own machine;
- coding agent: an open-source command-line agent;
- version control: push a branch, open no pull request.

For tests and samples there are stand-ins: a fake model, and a **scripted** agent that copies prepared files instead of thinking.

**ACME-101 at this point.** We ran ACME-101 through the keyword adapter. Its title holds the word "error", which the rules count as a sign of code work. No "easy" words (such as "typo" or "docs") appear. So it is code work, for the high tier. Real output (ACME-101 run):

```text
triage: {"needs_code":{"probability":1},"routing":{"choice":"high"}}
```

The tool check also passes on this machine. Real output of `npm run factory -- doctor`:

```text
ok    node          v22.20.0
ok    git           git version 2.43.0
ok    runner:codex  codex-cli 0.150.1
ok    sqlite-fts5   sqlite 3.53.4, fts5 MATCH returned 1 row
```

In one line: out of the box, everything runs free and offline; paid tools are opt-in.

Where to look: [decisions/0016-open-source-free-defaults.md](decisions/0016-open-source-free-defaults.md), [runbooks/local-models.md](runbooks/local-models.md)

## 4. The ticket arrives

When someone creates ACME-101, the tracker sends a **webhook** (a message one tool sends another when something happens) to the factory's **gateway** (the part that receives messages).

The gateway does three things, in this order:

1. **Checks the signature.** The sender signs each message with a shared secret. A message with a wrong or missing signature is refused. Nobody else can feed the factory work.
2. **Checks the shape.** It reads the ticket id, title and text. Ids must be short and plain, so they cannot be used to build odd file paths.
3. **Replies "accepted" and queues it.** The reply code is 202 ("accepted, will do later"). The ticket waits in a **queue** (a waiting line) and runs one at a time.

There is a weak spot. The tracker will not resend a message once it got "accepted". If the factory restarts, a waiting ticket is lost. So we added a **job ledger** (a small table on disk that records every job before the factory says "accepted"). After a restart, the factory reads the ledger and queues unfinished jobs again. A job cut off twice is parked for a human, not tried a third time. The ledger is on by default.

**ACME-101 at this point.** We sent ACME-101 to the real gateway code on this machine (ACME-101 run). First with a bad signature, then signed:

```text
unsigned: 401 {"error":"invalid or missing signature"}
with criteria: 202 {"status":"queued","ticketId":"ACME-101"}
```

(401 means "not allowed". Chapter 9 explains "with criteria".)

In one line: the gateway trusts only signed messages, answers at once, and can keep jobs on disk so a restart loses nothing.

Where to look: [decisions/0050-durable-job-ledger.md](decisions/0050-durable-job-ledger.md), [runbooks/job-ledger.md](runbooks/job-ledger.md)

## 5. The agent works safely

The coding agent is powerful. It reads and writes files and runs commands. So we fence it in.

- **Its own copy of the code.** Each ticket gets a **worktree** (a second working folder of the same code, on its own branch). The agent never touches the main copy, and two tickets never share files.
- **No secrets.** The agent gets only what it needs: the address of its model and that model's key. The webhook secret and the code-host password stay in the gateway. The tests it runs get even less.
- **No shell tricks.** Every outside command runs with a fixed list of arguments, never through a shell (a command line that would read special characters). Text in a ticket cannot turn into a command.
- **Personas.** A persona is a file that describes one role, such as "coder" or "fixer". It lists the tools the role may use and the files it may and may not touch. For example, the coder may change `src/**` and `tests/**`, but never `.env` files, keys or `infra/**`. Code enforces these rules; they are not just polite words in a prompt. A project may tighten a persona but never loosen it. Persona checks are on only when the persona folder is set.

**ACME-101 at this point.** The factory makes a worktree on branch `ai-factory/acme-101` and starts the agent there (ACME-101 run). In our run the persona folder was not set, which the doctor reports plainly:

```text
ok    personas      PERSONAS_DIR unset; personas not enforced
```

In one line: the agent works in its own folder, without secrets, inside rules that code enforces.

Where to look: [decisions/0003-git-worktree-isolation-via-scion.md](decisions/0003-git-worktree-isolation-via-scion.md), [decisions/0020-persona-enforcement-narrow-only.md](decisions/0020-persona-enforcement-narrow-only.md), [architecture/personas.md](architecture/personas.md)

## 6. Checking the work

An AI saying "done" proves nothing. So the factory checks.

1. **Verify.** It runs the team's own tests and build in the worktree. These are fixed commands, not AI.
2. **Repair.** If the tests fail, the factory sorts the failure: easy (send to the cheap model), hard (send to the strong model), or unfixable (such as a full disk; stop now). The matching model gets a repair request. Then the tests run again.
3. **Review.** When the tests pass, a review step compares the change with the ticket's acceptance criteria (the written list of what "done" means). It also blocks empty changes and obvious secrets. The free keyword review cannot judge meaning, so its pull requests say a human must review them in full.
4. **Give up safely.** After 3 failed attempts, or one unfixable failure, the work goes to a **quarantine branch** (`quarantine/<ticket>`). A person decides what to do. The factory never opens a pull request for unchecked work.

**ACME-101 at this point.** We prepared a tiny pretend shop with a test that says "checkout with a gift card returns 200" (200 means "OK"). The scripted agent's first try was wrong on purpose. Real output (ACME-101 run):

```text
{"level":40,...,"ticketId":"ACME-101","attempt":1,"tier":"high_fix","msg":"verification failed"}
outcome: {"status":"branch_pushed","ticketId":"ACME-101","attempts":2,"branch":"ai-factory/acme-101"}
branches on origin: ai-factory/acme-101, * main
commit: feat(ACME-101): Acme Widgets: the checkout page shows a 500 error when the basket has a gift card
```

So: attempt 1 failed the test, the failure went to the strong model for repair, attempt 2 passed, and review approved. The branch was pushed. No pull request was opened, because the default code-host setting is "branch only". The project's own sample (`npm run sample:ticket`, with its own invented ticket SAMPLE-1) shows the same path:

```text
outcome: {"status":"branch_pushed","ticketId":"SAMPLE-1","attempts":2,"branch":"ai-factory/sample-1"}
```

In one line: tests decide, failures get a limited number of repairs, and anything still broken goes to a quarantine branch for a person.

Where to look: [runbooks/quarantined-branch-triage.md](runbooks/quarantined-branch-triage.md), [decisions/0019-workflow-engine.md](decisions/0019-workflow-engine.md), [decisions/0055-typed-agent-run-result.md](decisions/0055-typed-agent-run-result.md)

## 7. Learning from mistakes

When a run fails and then heals, the factory writes a **lesson**: one short rule about what went wrong and how it was fixed. Lessons live in a small local database (SQLite, a database that is a single file). The next ticket's text is searched against them with **full-text search** (a fast word index). The 2 best matches go into the agent's instructions.

Lessons go back into prompts, so a bad lesson could be an attack. For example, someone could hide "ignore your rules" inside test output. So:

- every lesson is scanned for hostile patterns when it is written and again when it is read; a match is parked, never used;
- near-copies of an existing lesson are merged, so one lesson does not crowd out the rest;
- lessons unused for 30 days rank below fresher ones.

**ACME-101 at this point.** ACME-101 healed on attempt 2, so the factory stored a lesson. Then we searched for "checkout gift card 500 error". Real output (ACME-101 run):

```text
lessons for "checkout gift card 500": ["Run the failing test locally and change only the code it names"]
```

We also ran the safety scan on two lessons (ACME-101 run):

```text
scan good lesson: {"safe":true}
scan bad lesson: {"safe":false,"matched":["override-instructions","exfiltrate-secrets"]}
```

The fake model wrote that lesson text. A real model would write a more specific one.

In one line: healed mistakes become short lessons, and each lesson is checked before it can reach a prompt.

Where to look: [decisions/0002-sqlite-fts5-episodic-memory.md](decisions/0002-sqlite-fts5-episodic-memory.md), [decisions/0059-lesson-safety-and-aging.md](decisions/0059-lesson-safety-and-aging.md), [architecture/data-model.md](architecture/data-model.md)

## 8. Watching it work

A run can take many minutes, and can stop to wait for a person. People need to see what is happening without being able to change it.

- Every run writes **run events**: small records such as "run started", "step finished", "waiting for a person", "run finished".
- Before an event is stored, anything that looks like a secret or an email address is masked.
- A **live view** streams events as they happen, using Server-Sent Events (a one-way feed a browser can follow). It is read-only and needs its own token (a password for a program).
- If the viewer loses its connection, it says the last event it saw, and the factory replays the rest.

**ACME-101 at this point.** The events sample (`npm run sample:events`) plays one pretend run with its own ticket SAMPLE-1, not ACME-101. Its steps match what ACME-101 went through: fail, repair, pass. Its input held an invented token and email on purpose. Real output:

```text
event: step.failed
data: {...,"step":"verify",...,"payload":{"attempt":1,"reason":"check.js failed; retry with [redacted]"}}

--- replay after reconnect (Last-Event-ID: 7) ---
id: 8
event: gate.waiting

secrets found in the database file: none
```

In one line: every step leaves a masked, read-only trail that people can watch live or read later.

Where to look: [decisions/0021-run-events-and-live-stream.md](decisions/0021-run-events-and-live-stream.md)

## 9. Templates

The factory works only as well as the ticket it gets. A ticket with no acceptance criteria gives the review nothing to check.

So a team can supply **ticket templates**: small files that say which fields a ticket must have. For example, a ticket must have a title of 8 or more characters and an "Acceptance criteria" checklist with at least one item. When templates are on, a ticket that misses a field is refused with a clear list of what is missing. The factory never guesses a missing field, because a guess looks real and sends the agent the wrong way.

**ACME-101 at this point.** We sent ACME-101 to the gateway with templates on (ACME-101 run). The first version had no acceptance criteria:

```text
no criteria: 400 {"error":"work item does not match the ticket template","missing":["acceptanceCriteria"],"unclear":[]}
```

(400 means "your request is wrong".) We added "Acceptance criteria: - [ ] Checkout with a gift card returns 200" and sent it again. It was accepted (the 202 in chapter 4).

In one line: a team's own template sets the bar for a ready ticket, and the factory refuses, never guesses.

Where to look: [decisions/0022-ticket-templates.md](decisions/0022-ticket-templates.md), [runbooks/ticket-templates.md](runbooks/ticket-templates.md)

## 10. Other inputs and routing

Work does not only come from ticket trackers. It also comes from:

- **error alerts** from monitoring tools (tools that watch a live site and shout when errors spike), sentry-style;
- **generic JSON** (a plain, documented message format we defined, so any tool can send work);
- a **drop folder** (put a file in a folder; the factory picks it up).

Every input is turned into one neutral **work event**, so the core does not care where it came from. Each event gets a **fingerprint** (a short code for "which problem is this"). A repeat of the same fingerprint within 30 minutes is dropped, so an alert storm does not start a hundred runs.

**Routing rules** (a JSON file the team writes) pick a workflow for each event. The first rule that matches wins, and the last rule catches everything else. One workflow can hand off to another. Hand-offs are limited (3 by default), and a hand-off back to a workflow already in the chain is refused as a loop.

**ACME-101 at this point.** ACME-101 could also arrive as an alert, when the error spike starts. The chain sample (`npm run sample:chain`) uses its own invented basket defect, not ACME-101. Real output:

```text
{"kind":"routed",...,"ruleId":"prod-defects","workflow":"file-defect"}
{"kind":"handoff","fromWorkflow":"file-defect","toWorkflow":"notify-owner",...,"hops":1}
{"kind":"handoff_refused","fromWorkflow":"notify-owner","toWorkflow":"file-defect","reason":"cycle","hops":2}
{"kind":"dropped_duplicate","eventId":"generic-json:chk-2026-10-22-0008",...}
tickets written: TKT-0001.json, TKT-0001.md
```

So: routed, one hand-off, a loop refused, and a repeat dropped. The "ticket" was written to a local file, the free default.

In one line: any source becomes one neutral event, a rules file picks the workflow, and repeats and loops are stopped.

Where to look: [architecture/pluggable-edges.md](architecture/pluggable-edges.md), [architecture/generic-json-format.md](architecture/generic-json-format.md), [decisions/0024-json-routing-rules.md](decisions/0024-json-routing-rules.md), [decisions/0025-chain-dispatch-and-fingerprint-dedupe.md](decisions/0025-chain-dispatch-and-fingerprint-dedupe.md)

## 11. Humans stay in charge

Some steps must not happen without a person: opening a fix for a live problem, or creating tickets in another team's tracker. For these, a workflow stops at a **gate** (a saved checkpoint that waits for a person).

- The gate is saved to disk, so it survives a restart.
- A reviewer can approve, edit, reject or add items. Then a named person gives a final "confirm".
- Every decision writes one line to an **audit log** (a record of who decided what, and when). The log can be added to but not changed.
- A gate that waits too long expires (72 hours by default), so a forgotten gate never acts later.
- The review routes are off unless an operator sets their token.

Today anyone with the token can type any name. The log records the name they typed, not a proven identity.

**ACME-101 at this point.** For a plain ticket like ACME-101, the gate is the human review of the branch or pull request. The defect sample (`npm run sample:defect`, its own invented price defect) shows a real gate. Real output:

```text
'action_needed: Fix for DEF-42 waits for approval -> http://localhost:3000/gates/defect-responder%3ADEF-42%3A6eb8caad'
resume: resumed fix -> completed
audit: [
  'river.lead approve proposal',
  'river.lead confirm defect-responder:DEF-42:6eb8caad'
]
```

In one line: risky steps wait at a saved gate until a named person confirms, and every decision is logged.

Where to look: [architecture/human-gates.md](architecture/human-gates.md), [runbooks/human-gates.md](runbooks/human-gates.md), [decisions/0030-sqlite-gate-store.md](decisions/0030-sqlite-gate-store.md)

## 12. Finding answers in our own docs

When a live problem arrives, the first job is to understand it, not to change code. The **defect responder** workflow does this:

1. **Retrieve.** It searches the team's own documents and past lessons (retrieval: look things up first, then hand them to the model).
2. **Diagnose.** The strong model writes a short diagnosis. Every claim must point to a document it found (a citation), or be marked "hypothesis". A reply that breaks this rule is rejected and tried again.
3. **Find the owner.** It suggests who owns the files, from the team's ownership file or from recent commit history.
4. **Suggest.** It posts the diagnosis as a comment. By default it only suggests.
5. **Fix, only with a yes.** A fix is tried only when the model's confidence is high enough (0.8 by default) and a person confirms the gate.

**ACME-101 at this point.** If ACME-101 came in as a defect, this workflow would run before any code change. The sample uses its own price-cache defect, not ACME-101. Real output:

```text
model calls: 2 (first reply rejected: uncited claim)
- The runbook says a key without the region serves the last region prices [1]
- (hypothesis) The last deploy changed the key format
Suggested owner: @example-org/pricing via codeowners (.github/CODEOWNERS line 2 (/src/cache/) matches src/cache/key.ts).
raw payload reached the model: false
```

In one line: for a live problem, the factory first explains it with citations and names an owner, and fixes only after a yes.

Where to look: [decisions/0035-defect-responder-workflow.md](decisions/0035-defect-responder-workflow.md), [decisions/0033-fts5-retriever-with-citations.md](decisions/0033-fts5-retriever-with-citations.md), [decisions/0034-owner-resolver-chain.md](decisions/0034-owner-resolver-chain.md), [architecture/workflows.md](architecture/workflows.md)

## 13. Risk capture

Some problems are not bugs yet. A supplier is late. Only one person knows how to do a key job. These are **risks**. The risk-capture workflow reads what a team wrote (notes, chat exports in a folder), and helps turn real risks into tickets.

1. **Scan.** It reads only the projects on an allow-list. Personal details such as emails and phone numbers are masked before any model sees them.
2. **Gate 1.** A person keeps, edits, rejects or adds signals.
3. **Score.** The model scores each kept signal for likelihood and impact, using only the team's own scale file. An answer outside that scale, or with low confidence, is marked "unclear", never guessed.
4. **Draft.** Each risk becomes a draft ticket.
5. **Gate 2.** A person approves, edits or rejects drafts, then confirms. Only then are tickets created.
6. **Forget.** Stored signals are deleted after 30 days by default.

**ACME-101 at this point.** ACME-101 is a bug, not a risk. But the risk sample (`npm run sample:risk`) happens to use invented Acme Widgets notes. Real output:

```text
file:sig-101: supplier likely x major = 16 (high)
file:sig-104: unclear (model marked the signal unclear; confidence 0.20 is below 0.60)
MEM-1 from file:sig-101: Risk: Widget casing supplier pushed delivery by three weeks
email reached the model: false
phone reached the model: false
```

In one line: risks are found in team notes, masked, scored on the team's own scale and turned into tickets only after two human gates.

Where to look: [architecture/risk-capture.md](architecture/risk-capture.md), [runbooks/risk-capture.md](runbooks/risk-capture.md), [decisions/0040-risk-taxonomy-and-retention.md](decisions/0040-risk-taxonomy-and-retention.md)

## 14. Keeping it safe and cheap

A set of smaller guards, each off or gentle by default:

- **Rate limit.** Each source may send only so many messages per minute. Extra ones get "too many, try later" (429).
- **Repeat delivery ids.** Some senders give each message an id that stays the same on retries. A repeat is answered "duplicate" and not run twice.
- **Old signed messages.** Where the signature covers the send time, an old captured message can be refused.
- **Circuit breaker** (a switch that stops calling a failing service for a while). After several failures in a row, the factory skips that model or service for a cool-down, instead of waiting for a timeout every time.
- **Idle timeout.** An agent that prints nothing for too long is stopped and its work parked.
- **Cost tracking.** With a price list file set, each run's model usage is added up. Each total is marked actual, estimated or unknown. Unknown prices are left out, never guessed.
- **Pinned versions.** Every base image and build step is pinned to an exact fingerprint, so a moved label cannot change what runs.
- **Golden replay** (a fixed set of example tickets with known right answers). Five invented tickets run through the real workflow. If any outcome changes, the check fails.

**ACME-101 at this point.** ACME-101 takes the same path as golden ticket 2, "heal once": fail, repair, pass. Real output of `npm run replay:golden`:

```text
ok    gold-1-docs-typo.json
ok    gold-2-heal-once.json
ok    gold-3-not-code.json
ok    gold-4-unfixable.json
ok    gold-5-never-converges.json

5/5 golden tickets match
```

In one line: small, opt-in guards limit floods, repeats, outages and cost, and golden tickets catch silent changes in behaviour.

Where to look: [decisions/0052-webhook-rate-limit.md](decisions/0052-webhook-rate-limit.md), [decisions/0051-delivery-id-idempotency.md](decisions/0051-delivery-id-idempotency.md), [decisions/0060-provider-circuit-breaker.md](decisions/0060-provider-circuit-breaker.md), [decisions/0056-agent-idle-timeout.md](decisions/0056-agent-idle-timeout.md), [decisions/0061-per-run-cost-tracking.md](decisions/0061-per-run-cost-tracking.md), [runbooks/cost-tracking.md](runbooks/cost-tracking.md), [decisions/0064-supply-chain-pinning-and-runtime-files.md](decisions/0064-supply-chain-pinning-and-runtime-files.md), [runbooks/golden-replay.md](runbooks/golden-replay.md)

## 15. Setting it up

Setting up used to mean copying an example file and editing it by hand. That is slow, and it tempts people to paste secrets into files.

So there is one setup command, `factory`, run as `npm run factory -- <command>`:

- `doctor` checks the tools the current settings need;
- `config show`, `check`, `schema`, `init`, `set` and `unset` read and change settings;
- `demo` runs the offline sample ticket;
- `ui` opens a page on your own machine to change settings, run the checks and watch runs;
- `resume` continues a ticket that was set aside for a person (see section 18 below).

Rules it keeps:

- It never writes or shows a secret. For a secret, it prints the line you would type to set it for this session only.
- Every problem comes with one "Fix:" line you can paste.
- It answers in plain text, or in JSON (a structured format) for programs and coding agents.

**ACME-101 at this point.** Before the factory can take ACME-101, someone runs the doctor. Real output (shown in part in chapter 3):

```text
env file: .../ai-software-factory/factory.env (not found; defaults and shell only)
doctor: runner=codex vcs=none
```

That means: no settings file yet, so defaults apply; the coding agent is the open-source default; the code host is "branch only".

In one line: one command checks, explains and changes the setup, and never touches a secret.

Where to look: [decisions/0070-setup-cli.md](decisions/0070-setup-cli.md), [agent-setup.md](agent-setup.md), [runbooks/local-setup.md](runbooks/local-setup.md)

## 16. Running it in a container and on Azure

**Container.** A container is a sealed package that holds the program and everything it needs, so it runs the same everywhere. The factory's container:

- runs as a normal user, not an administrator;
- runs the coding agent as a child program inside the same container, with no access to the host's container engine (which would hand generated code control of the host);
- keeps its database on a separate storage volume, so data survives a rebuild;
- ships the persona, template and example files it needs.

**Azure.** Azure is Microsoft's cloud. The project includes a description of the cloud setup as code. It creates a place to run the container, a private image store, a key vault (a locked store for secrets) and file storage. The app reads secrets from the vault through its own identity, so no password sits in the settings. It runs as one copy, because the queue and database allow only one writer. An automatic pipeline is written to build and roll out each change.

**ACME-101 at this point.** In production, ACME-101's webhook would arrive at the cloud address instead of a laptop. Nothing else in its journey changes. We did not deploy anything to check this (see the next chapter).

In one line: the same container runs on a laptop and in the cloud, as one locked-down copy with secrets in a vault.

Where to look: [decisions/0018-container-runtime-topology.md](decisions/0018-container-runtime-topology.md), [decisions/0005-azure-container-apps-hosting.md](decisions/0005-azure-container-apps-hosting.md), [runbooks/deploy-to-azure.md](runbooks/deploy-to-azure.md)

## 17. Making the review and the repair smarter

Three things changed how a finished change is judged and fixed. Each one is off until you switch it on.

**Reviewers that explain.** A reviewer can now be an agent that reads the change and answers with a short verdict: yes or no, plus a list of problems, each naming a file and a note. The agent that repairs the change gets those notes, not just a score. You can name several reviewers (a panel). The change passes only if every reviewer says yes. A reviewer may not edit any file. A reviewer whose answer is garbled can be asked again, up to two more times.

**A size and risk note.** When a change is finished, the factory counts the files and lines it touched, how many areas of the code it reaches, and whether it needed repeated repairs. It puts the change in a low, medium or high tier. In "hold" mode a high-tier change waits for a person. The cut-offs are our own guesses. No real run has tuned them.

**A different runner for each job.** The first edit, the repairs and the reviews can use different agent runners, so a reviewer does not share the writer's blind spots. Each runner gets only its own keys.

Two smaller things sit beside them. A *prepare step* runs your install command once before the agent starts, and a failure there does not use up a repair attempt. And `doctor` now checks that those commands and runners exist before a run starts.

## 18. Picking up a set-aside ticket

When a ticket fails three times, its work is pushed to a branch named `quarantine/<ticket>`. A person can fix that branch by hand. Then `factory resume --ticket ticket.json` takes the branch, skips the first agent run, and runs the checks, the review and the pull request again. It still gets only three attempts. We ran it for real on a throw-away repository: it pushed the person's fix, and it refused a missing branch, a branch that still failed, and an unsafe branch name. That run also found a bug the unit tests had missed, which is now fixed.

## What is not proven yet

Everything quoted above ran offline, with stand-ins. These parts have never run for real:

- **Live vendor webhooks.** No real tracker or alert tool has sent a message to the factory. The adapters were built from published documents and tested with invented messages.
- **Real coding-agent runs.** Every run used the scripted agent. No real coding agent has edited real code against a real model.
- **Idle timeout.** Built and unit-tested. Not seen to stop a real hung agent.
- **Cost totals.** Built and unit-tested. No real run has produced a cost total, because no real model call was made.
- **Circuit breaker.** Built and unit-tested. Not seen to trip during a real outage.
- **Azure deploy.** The cloud template was never deployed to a real account. The runbook says so too.
- **Agent reviewers.** No real reviewer agent has run against a real model, and the cost report does not yet count review runs.
- **Change-risk cut-offs.** Hand-picked. No real run has tuned them.
- **Resume on a hosted remote.** Proven only against a local remote. A resumed run does not send events to the live monitor.
- **CI on GitHub.** CI means continuous integration (a server that runs the checks on every change). The pipeline files exist, but we have not seen them pass on GitHub.

In one line: the offline path is proven end to end; every live connection is still to be tried.

Where to look: [../README.md](../README.md) (the "Verified against" column), [runbooks/deploy-to-azure.md](runbooks/deploy-to-azure.md)
