### What this repo is
This repo is the AI Software Factory. A ticket, a bug report or an alert goes in. A checked pull request (a proposed code change for people to review) comes out. Or a reviewed action comes out.

People stay in charge. The AI does the routine work. Your tests and a review gate must pass first. Failed work is kept on a 'quarantine' branch (a side branch kept for a human to read). Nothing is deleted.

It is a Node 22 / TypeScript program called the gateway (the main server). It uses SQLite (a small file database). It is free and runs on your own machine by default.

### What the gateway is
The gateway is the one program that runs all the time. It is the front door and the manager of the factory.

It does four jobs:
1. It listens for news. A webhook (a message another tool sends to a web address when something happens, such as a new Jira ticket) arrives at the gateway. It checks the message is real by checking its signature (a secret stamp).
2. It queues the work. Each ticket becomes a job in a queue (a waiting line). Jobs are saved in SQLite, so a restart loses nothing.
3. It runs the steps. It decides what the ticket needs, starts an AI coding agent (a tool like Codex or Claude Code) in a fenced copy of your code, runs your tests, and asks a reviewer.
4. It delivers or quarantines. If all checks pass, it opens a pull request. If not, it keeps the work on a quarantine branch.

The agent never gets the gateway's secrets. The gateway keeps those.

The code lives in src/gateway. The file index.ts starts it. The file app.ts holds its SingleActionEndpoints.

### The SingleActionEndpoints
A SingleActionEndpoint is an address on the gateway that does one job when something calls it. It is like a door with a label. Main endpoints (checked in src/gateway/app.ts and src/gateway/edges.ts):

1. GET /healthz asks, 'Is the program alive?' It answers yes or no.
2. GET /readyz asks, 'Is it ready for work?' It checks the database is open and the code repo is ready. It says no while the gateway is shutting down.
3. POST /webhooks/jira-or-ado is the main door. Jira or Azure DevOps (ticket tools) send a new ticket here. The gateway checks the signature and queues the job.
4. POST /sources/:id is a generic door for other input sources. The :id part is a name, so each source gets its own address.
5. POST /risk/scans starts a risk scan on request. It is only switched on when the optional risk feature is set up.
6. GET /jobs lists the jobs the gateway accepted, with a count for each state. It needs the read token and is only useful when the job ledger is on. The Dashboard page shows it.

GET means 'read something'. POST means 'send something in'.

### Step 2: the journey of one ticket
These are the stages, in order:

1. Intake. A ticket arrives at the webhook address. The gateway checks the signature, the size and the format. It answers '202' (meaning 'got it, queued'). It does not make the sender wait.
2. Queue. The ticket becomes a job in a waiting line. Jobs run one at a time. A duplicate ticket is dropped. If the saved-job option is on, the job is written to SQLite first, so a restart does not lose it.
3. Triage (sorting). A cheap rule or a small model answers two questions: 'Does this need code?' and 'How hard is it?' Hard means a 'high' tier (a stronger, costlier model). Easy means 'low'. 'Skip' ends the run and spends no tokens.
4. Recall. The factory looks up to 2 past lessons from earlier tickets that look similar. They are stored in SQLite.
5. Implement. The factory makes a git worktree (a separate working copy of your code, so the real copy is untouched). The AI agent edits the files there. A persona (a rules file) limits which files the agent may change.
6. Verify. The factory runs your own tests and build.
7. Heal. If checks fail, a repair agent tries again. The limit is 3 attempts.
8. Review. A review gate (a checker that approves or rejects the diff, meaning the list of changed lines) decides.
9. Deliver. If it is approved, the factory makes a branch or a pull request. After 3 failures, or if a hook (a custom check script) blocks it, the work goes to a quarantine/<ticket> branch.
10. Learn. After a fix that needed repairs, the factory saves a short lesson for next time.

### Step 3: the building blocks
The code is split into small parts, each with one job.

1. Ports and adapters. A port (a small interface, meaning a plug socket) describes what the factory needs, such as 'a model', 'a ticket tool' or 'an agent runner'. An adapter (one plug for one vendor or tool) fills the socket. You can swap the plug without changing the factory. Ports are in src/ports. Adapters are in src/adapters. The defaults are free and local.
2. Workflows. A workflow (a named, ordered list of steps) is what the factory runs. There are three: ticket-to-pr (ticket in, pull request out), defect-responder (reacts to a defect or alert) and risk-capture (reviews a risk signal). The engine that runs them is src/workflows/engine.ts.
3. Personas. A persona (a role file) says what one kind of agent may do and which files it may touch. They are the .md files in personas/: coder, fixer, reviewer, tester, planner, triager and others.
4. Human gates. A human gate (a saved pause point) stops a workflow until a named person confirms. The code is in src/gate.
5. Memory. src/memory stores lessons in SQLite and finds them again by search. src/ledger stores the job list and the audit trail.
6. Safety. Secrets and personal data are masked before anything is saved. Agents never get gateway secrets. A change outside an agent's allowed paths is refused and never pushed.
7. Tools for people. The 'factory' command (src/cli) sets up and checks the project. A local web page (src/ui and ui/) shows settings, checks and a live graph of a run.

### Step 4: how to work with the repo
These come from AGENTS.md.

1. Use Node 22. The file .nvmrc says so.
2. Try it with no keys: run 'npm run sample:ticket'. It does a full offline run. 'npm run replay:golden' replays 5 invented tickets and fails if any outcome changes.
3. Set up and check: run 'npm run factory -- doctor'.
4. Before you commit, run all four: npm run typecheck, npm run typecheck:scripts, npm run lint, npm test.
5. Key rules: no vendor names outside src/adapters. Free by default. Never write a secret in code, tests or docs. Mask personal data before storing it. Run commands with an argument list, never a shell string. New safety settings default to off. Use only invented sample data, like 'Acme Widgets'.
6. Git rules: work on main. There are no pull requests. The repo keeps exactly one commit; change it with amend and a force push.
7. Where to read next: docs/README.md (the index) and docs/architecture/components.md.
