# Documentation

Living docs for the AI Software Factory. Each page states only what the code does today. Anything not checked against a real run is marked **unverified**.

## Index

### Start here

- [install-for-another-company.md](install-for-another-company.md): **install it in your own company:** who it is for, prerequisites, local install and first run, the GitHub setup, Docker, and the Azure deploy with each step marked verified or not verified.
- [software-factory/README.md](software-factory/README.md): **the software factory in six parts:** what a software factory is, how this one is built, what it offers, how to install and monitor it, and the benefits for CTOs, leads, developers, ops, security and finance.
- [guide/README.md](guide/README.md): **the plain guide.** Every feature in plain English, step by step, one page each.
- [what-this-repo-is.md](what-this-repo-is.md): what the factory is, what the gateway does, the SingleActionEndpoints, the journey of one ticket, the building blocks, and how to work with the repo, in plain English.
- [tickets.md](tickets.md): send the factory a ticket from the UI or with curl, what each answer means, and how to follow it.
- [build-this.md](build-this.md): every step to build the project from an empty folder to a deployed service, in order.
- [step-by-step-how-we-build-this.md](step-by-step-how-we-build-this.md): the same build told as a plain-English story, one step at a time.
- [glossary.md](glossary.md): plain definitions of every term these docs use, grouped by topic.
- [faq.md](faq.md): short answers to what a first-time reader asks, each tied to the file that proves it.
- [agent-setup.md](agent-setup.md): the steps a coding agent follows to set up and check the project with the `factory` command.
- [references/README.md](references/README.md): outside articles we keep for reference, and the ideas we took from each.

### Architecture

- [architecture/overview.md](architecture/overview.md): the whole system and the ticket path, with diagrams.
- [architecture/components.md](architecture/components.md): one section per source module and what it owns.
- [architecture/data-model.md](architecture/data-model.md): the SQLite `episodes` table, the FTS5 index and its triggers.
- [architecture/workflows.md](architecture/workflows.md): the workflow engine and the `ticket-to-pr`, `defect-responder` and `risk-capture` workflows.
- [architecture/personas.md](architecture/personas.md): role files, the ten default personas and how code enforces them.
- [architecture/hooks.md](architecture/hooks.md): pipeline hooks inside the gateway, and agent-side hooks for this repo.
- [architecture/generic-json-format.md](architecture/generic-json-format.md): the neutral input format for the `generic-json` and `file` sources.
- [architecture/pluggable-edges.md](architecture/pluggable-edges.md): sources, routing, chaining and the ticket and notice outputs.
- [architecture/human-gates.md](architecture/human-gates.md): gate states, the audit log, the review API and resume.
- [architecture/chaos-testing.md](architecture/chaos-testing.md): how each link is broken on purpose, what was found, and what is not tested.
- [architecture/standins.md](architecture/standins.md): the local model server, git sandbox, ticket sender and UI launcher used to test without a paid service. Start with `npm run standins`.
- [architecture/risk-capture.md](architecture/risk-capture.md): the two-gate risk workflow, its taxonomy and privacy controls.
- [architecture/aeep-pr-gateway.md](architecture/aeep-pr-gateway.md): the offline core of the AEEP pull-request gateway: fence, order of operations, grant intake, revocation, the inbound route for both, the 10-minute window. The route is mounted only behind the switch and production passes no host, so it is mounted nowhere; creation stays off.
- [architecture/aeep-pr-gateway.md#reassignment-hold-settlement-and-operator-recovery](architecture/aeep-pr-gateway.md#reassignment-hold-settlement-and-operator-recovery): settling a reassignment hold after a revoked attempt, from the observer's read of the whole head (which the repair job's closing record also uses), and the operator command `aeep clear-hold`. The recovery route is not mounted yet.
- [architecture/aeep-pr-repair-job.md](architecture/aeep-pr-repair-job.md): the offline decision core of the AEEP detect-and-repair job for stray pull requests: its 15-minute interval, what it closes, flags or leaves, and its fail-safe rules.
- [architecture/mcp-spec-audit.md](architecture/mcp-spec-audit.md): the factory MCP server checked rule by rule against the latest MCP specification revision (2026-07-28): what it meets, what it does not, and the follow-ups.
- [architecture/factory-definition.md](architecture/factory-definition.md): `factory.json`, one versioned definition of what the factory runs, its fields and the settings each fills. Checked by `definition validate`; the gateway reads it when `FACTORY_DEFINITION` names it.

### Decisions

- [decisions/](decisions/): architecture decision records (ADRs, short notes of one decision and why), one per decision already made in code. Start from [0000-template.md](decisions/0000-template.md).

### Runbooks

Step-by-step tasks for operators, in [runbooks/](runbooks/):

- [local-setup.md](runbooks/local-setup.md): run the gateway on your machine.
- [local-models.md](runbooks/local-models.md): run a free local model server and pick model tags.
- [deploy-to-azure.md](runbooks/deploy-to-azure.md): first deploy and later updates.
- [rotate-secrets.md](runbooks/rotate-secrets.md): change a key without downtime.
- [quarantined-branch-triage.md](runbooks/quarantined-branch-triage.md): what to do with a `quarantine/<ticket>` branch.
- [sqlite-backup-restore.md](runbooks/sqlite-backup-restore.md): back up and restore the lesson store.
- [node-native-module-rebuild.md](runbooks/node-native-module-rebuild.md): fix `better-sqlite3` load errors and crashes.
- [job-ledger.md](runbooks/job-ledger.md): turn on the job ledger, then recover, inspect and clear jobs.
- [ticket-templates.md](runbooks/ticket-templates.md): write and test the ticket templates that intake checks.
- [human-gates.md](runbooks/human-gates.md): review, approve and export the gate audit log.
- [risk-capture.md](runbooks/risk-capture.md): run the sample, review both gates, purge signals, privacy notes.
- [cost-tracking.md](runbooks/cost-tracking.md): record tokens and cost per run from a price list, and read the report.
- [golden-replay.md](runbooks/golden-replay.md): replay the five golden tickets offline before you change the ticket path.
- [review-catch-rate.md](runbooks/review-catch-rate.md): measure how many planted defects the review gate catches.

### Experiments

- [experiments/](experiments/README.md): what an experiment note is, the rules, and a template to copy.
  - [0001-offline-sample-baseline.md](experiments/0001-offline-sample-baseline.md): the offline sample, golden replay and unit-test baseline.

## Keeping docs current

- Change a doc in the same commit as the code it describes.
- New decision: copy `decisions/0000-template.md` and take the next number. Never rewrite an accepted ADR; supersede it with a new one.
- New environment variable: add it to `src/config/env.ts`, `.env.example`, and the table in the root `README.md`.
- New operator task: add a runbook and list it here.
- New experiment: copy the template in `experiments/README.md` and list the note there.
- New term: add it to `glossary.md` under the right heading.
- If you cannot check a claim, write **unverified** next to it.
- Keep sentences short. Explain a term in brackets the first time you use it, or link the glossary.
