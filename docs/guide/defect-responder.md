# The defect responder: a bug report in, a cited diagnosis out

The defect responder reads a bug report, searches your own docs and past lessons, and writes a diagnosis that cites what it found. It can also try a fix, but only after a person says yes.

## What it is for

A bug report (a "defect") tells you something is wrong. It rarely tells you where to look. The defect responder searches your runbooks (step-by-step fix guides), your docs and the factory's past lessons. It asks a model for a diagnosis. It accepts the diagnosis only if the diagnosis cites what it found. It then finds a likely owner and sends a notice. If the diagnosis is confident enough, it opens a [human gate](human-gates.md) and waits for a person before it tries any fix.

## How to turn it on

By default only a `ticket` runs code, and a `defect` is only logged. You switch the responder on with a routing rule (see [routing](routing.md)).

1. Write a rules file that sends defects to this workflow. The workflow is named `defect-responder`:

   ```json
   {
     "version": 1,
     "rules": [
       { "id": "defects", "match": { "kinds": ["defect"] }, "workflow": "defect-responder" },
       { "id": "tickets", "match": { "kinds": ["ticket"] }, "workflow": "ticket-to-pr" },
       { "id": "fallback", "match": {}, "workflow": "log-only", "default": true }
     ]
   }
   ```
2. Point the factory at the file: `npm run factory -- config set ROUTING_RULES_PATH=./routing.json`.
3. Give it something to search. Without `RETRIEVAL_DOCS_DIR`, only past lessons are searched. For real use, set it to a folder of runbooks and docs: `npm run factory -- config set RETRIEVAL_DOCS_DIR=./docs`. The files are indexed when the gateway starts.
4. Optional, so a fix can be tried: set a gate token as in [human gates](human-gates.md) (`GATE_APPROVE_TOKEN`) so a person can answer the gate.
5. Restart the gateway (`npm start`).
6. Send a defect. Defects arrive from the sources that label them: Sentry alerts, bug-type items from Jira or Azure DevOps Boards, or a generic JSON body with `"kind":"defect"`. You can also pick **Defect** in the "Send a ticket" form on the Dashboard.

To see the whole flow offline with invented data, run `npm run sample:defect`.

## What happens, step by step

1. **Triage.** The responder builds a search from the title and body (with secrets and emails masked). If there is nothing to search with, it stops there. The defect's severity defaults to `medium`.
2. **Retrieve.** It searches past lessons and the docs folder and keeps up to 8 hits. If nothing is found, it stops. It does not guess without evidence.
3. **Diagnose.** It asks the model for a diagnosis in a fixed shape: a summary, a list of claims, a proposed fix, the files it would touch, and a confidence from 0 to 1. It accepts the diagnosis only if:
   - every claim cites at least one hit, or is marked as a "hypothesis" (a guess it admits is a guess);
   - every cited number is a hit that was really retrieved;
   - at least one claim is cited.

   A diagnosis that fails these checks is a failed attempt. The step tries twice. If both fail, the run is held for a person.
4. **Several diagnoses.** `DEFECT_HYPOTHESES` (default `1`, up to `5`) sets how many diagnoses to ask for at once. The first uses a low temperature (the model's randomness setting). Later ones use higher values so they are not copies. Each is checked on its own. The accepted one with the highest confidence wins. A tie goes to the one that cites more sources, then to the earlier one. Each diagnosis costs one model call.
5. **A model that is down is a failed attempt.** If the model call throws an error, that try counts as a failed one, with the reason "model call failed: ..." (masked). It does not crash the run. After two failed attempts the run is held (`quarantined`) for a person, and no notice is sent while the model is down. In the Dashboard the job shows as "Needs a person".
6. **Assign an owner.** It tries each owner lookup in `OWNER_RESOLVERS` in order (`codeowners` reads your CODEOWNERS file, `git-blame` looks at recent authors of the named files, `static` reads the JSON map in `OWNER_STATIC_MAP`). The first one that finds someone wins. If none does, the owner is "unknown" and says which lookups were tried.
7. **Suggest.** It writes the diagnosis as plain text: summary, findings (marked "(hypothesis)" where they are guesses), the proposed fix, the files, the owner and a numbered list of sources. It sends this as a notice through `NOTIFY_ADAPTER`. See "Quiet notices" below.
8. **Gate.** If a fix runner is wired and the confidence is at or above `DEFECT_FIX_CONFIDENCE` (default `0.8`), the responder opens a gate holding the proposal and sends an "action needed" notice with the gate id. The run pauses. Below that confidence, there is no gate and no fix. The run ends with the suggestion only.
9. **Fix.** After a person confirms the gate, the run resumes. If the reviewer edited the proposal, the edited version is used. The fix reuses the ticket pipeline (worktree, agent, verify, review, branch), so everything in [the ticket pipeline](ticket-pipeline.md) applies. A rejected proposal is not tried. A proposal whose confidence is under the bar is not tried either.

### Quiet notices

By default the responder sends a notice for every diagnosis, however unsure. Set `NOTIFY_QUIET=true` and it sends the "diagnosis" notice only when the confidence reaches `DEFECT_FIX_CONFIDENCE`. A held-back notice is recorded in the run output as "held back: confidence below the fix threshold (NOTIFY_QUIET)". The "action needed" notice for a gate is always sent.

### Evidence

Every claim in the diagnosis carries numbers that point to the "Sources" list at the bottom. Each source is a file and line range, like `runbooks/price-cache.md:1-9`, or a past lesson, like `lesson:ep-7`. A reader can open the source and check the claim. Everything the model sees and everything that leaves the gateway is masked first.

### Triage buckets

The "triage buckets" `now`, `later` and `noise` belong to routing rules, not to this workflow's own triage step. A rule can tag the events it catches with a bucket, so the log says why an event went where it went. See [routing](routing.md).

## Where you see the result

- Notices: `NOTIFY_ADAPTER=file` (the default) writes one markdown file per notice under `NOTIFY_DIR/defects/` (default `./data/notices/defects/`). `stdout` prints one JSON line per notice instead.
- The Monitor screen: the run `defect-responder:<id>:<code>` with its steps. A run waiting on the gate shows "waiting for gate".
- The Dashboard: the job's state. A held run shows "Needs a person", with the reason.
- The gateway log: `diagnosis rejected` (with the reason), `diagnosis chosen from several`, `fix proposal waiting at a human gate`, `fix attempt finished`, and `defect-responder stopped for human review`.
- The gates: `GET /gates`, as in [human gates](human-gates.md).

The gateway does not post a comment on a tracker ticket for defects. The code can do this, but nothing in the gateway wiring tells it which ticket to comment on.

## How to turn it off

1. Remove the rule that sends defects to `defect-responder` from your rules file. Or unset the file: `npm run factory -- config unset ROUTING_RULES_PATH`.
2. Restart the gateway. Defects are logged again and nothing else happens.

To keep the responder but stop it trying fixes, leave `GATE_APPROVE_TOKEN` unset. A gate then opens, but nobody can answer it.

## Settings

| Setting | Default | What it does |
|---|---|---|
| `ROUTING_RULES_PATH` | not set | The rules file that sends defects to this workflow. |
| `RETRIEVAL_DOCS_DIR` | not set | Folder of docs and runbooks the responder may cite. Blank means past lessons only. |
| `DEFECT_HYPOTHESES` | `1` | How many diagnoses to ask for per defect (1 to 5). Each costs one model call. |
| `DEFECT_FIX_CONFIDENCE` | `0.8` | A fix is tried only at or above this confidence (0 to 1). Also the bar for a quiet notice. |
| `NOTIFY_QUIET` | `false` | Send the diagnosis notice only when the confidence reaches `DEFECT_FIX_CONFIDENCE`. |
| `NOTIFY_ADAPTER` | `file` | Where notices go: `file` or `stdout`. |
| `NOTIFY_DIR` | `./data/notices` | Where the `file` adapter writes. |
| `OWNER_RESOLVERS` | `codeowners,git-blame` | Owner lookups, tried in order. Also `static`. |
| `OWNER_STATIC_MAP` | not set | JSON map for the `static` lookup. |
| `GATE_APPROVE_TOKEN` | not set | Lets a person answer the fix gate. |
| `GATE_EXPIRY_HOURS` | `72` | How long the fix gate waits. |

Technical record: [ADR 0035](../decisions/0035-defect-responder-workflow.md), [ADR 0113](../decisions/0113-triage-buckets-quiet-notices-evidence.md), [ADR 0114](../decisions/0114-several-diagnoses-per-defect.md), [ADR 0118](../decisions/0118-model-down-is-a-failed-attempt.md).
