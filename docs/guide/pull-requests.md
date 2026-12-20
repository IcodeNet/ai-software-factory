# Pull requests: how a finished change is delivered

Once a change passes the checks and the review, the factory commits it, checks it once more, pushes it and opens a pull request.

## What it is for

A pull request (a proposal to merge a branch into your main branch, which a person reviews) is where the factory hands its work to you. This page covers the last stretch of the pipeline: the delivery check, the guarantee that only the reviewed change is pushed, how the pull request is made and worded, who the commits are from, and how the factory reacts when a check or a reviewer comes back with a complaint. The factory never merges.

## How to turn it on

It is on by default. `VCS_PROVIDER` defaults to `github`, so a fresh install opens a pull request after a change passes.

1. Pick where pull requests go: `npm run factory -- config set VCS_PROVIDER=github`. The other values are `azure_devops` and `none`.
2. Give the factory a token that can push and open pull requests: set `VCS_TOKEN` in the shell that starts the gateway. Do not type it into a file you commit.
3. For `azure_devops`, also set `VCS_ORG_URL`, `VCS_PROJECT` and `VCS_REPOSITORY`. The gateway refuses to start without them.
4. Optional: add a delivery check with `npm run factory -- config set DELIVERY_CHECK_COMMANDS="npm run build"`.
5. Optional: use your own pull request wording (see "Pull request templates" below).
6. Restart the gateway.

## What happens, step by step

1. **Last look before committing.** If `CHANGE_RISK_MODE` is `hold` and the change measures as high risk, the factory stops here and keeps the work on a branch for a person. With `note`, the size and risk are written into the pull request instead. Any `beforePullRequest` hook (a rule that can refuse a change) also runs here.
2. **Commit.** All changed files are committed with the message `feat(<ticket id>): <ticket title>`. If nothing changed, the ticket ends as "no changes were needed" and nothing is pushed.
3. **Delivery check.** If `DELIVERY_CHECK_COMMANDS` is set, those commands run in the private folder after the commit and before the push. They use `;` between commands and run without a shell, like `VERIFY_COMMANDS`. If one fails, the ticket is held with the code **DELIVERY_CHECK_FAILED**, the output is kept in the reason, and nothing is pushed. Blank means no delivery check.
4. **Push only what was reviewed.** When the review approved the change, the factory saved a fingerprint (a sha256 hash) of that exact change. Just before pushing, it computes the fingerprint again. If a file changed in between, for example because a delivery check command or a hook edited something, it does not push. It holds the ticket with the code **REVIEWED_CHANGE_MOVED**, and a resume sends the change through review again.
5. **Push and read back.** The factory pushes the branch `ai-factory/<ticket id>`. Then it asks the remote where that branch ended up. If the remote is not at the commit that was pushed, the run fails with `push check failed` instead of reporting success.
6. **Open the pull request.** With GitHub, the factory runs `gh pr create` with the title `feat(<ticket id>): <ticket title>`, your `BASE_BRANCH` as the target, and the body described below. With Azure DevOps it runs `az repos pr create`. With `VCS_PROVIDER=none` it stops after the push and reports `branch pushed; no PR provider configured`.
7. **Write the body.** Unless you chose a template, the body lists the number of verification attempts, whether the ticket healed itself (a repair fixed a failure), and the review result. It adds extra notes when they apply:
   - a warning that only rule-based checks ran and a person must review in full, when the keyword review tool approved the change;
   - the change-risk note, when `CHANGE_RISK_MODE` is not `off`;
   - notes from hooks;
   - a one-line note from a second, blind agent's tests, when `INDEPENDENT_TESTS` is on (it never blocks or repairs);
   - the tail of the check output that passed, tied to the fingerprint of the exact change, so "the checks passed" is shown and not just claimed.
   - a **Provenance** section (see "The Provenance section" below).
8. **Hand over.** The pull request link is stored as the job's result. A person reviews and merges it.

### Pull request templates

A template swaps the built-in body for your company's own wording.

1. Make a folder of Markdown files, one per template. A sample is in `pr-templates/standard.md`. A file named `README.md` is not listed.
2. Point the factory at it: `npm run factory -- config set PR_TEMPLATES_DIR=./pr-templates`.
3. Pick one. On the Setup screen, the PR template picker lists the real files in that folder. It reads them from the gateway, so it needs the same `EVENTS_READ_TOKEN` in the shell that starts the gateway and the shell that starts the console; if it is missing, the picker shows the fix. Or run `npm run factory -- config set PR_TEMPLATE=standard`. Use the file name without `.md`.
4. In the file, write placeholders in double braces. They are filled in as plain text: `{{ticketId}}`, `{{title}}`, `{{attempts}}`, `{{healed}}`, `{{reviewProvider}}`, `{{reviewFeedback}}`, `{{reviewNote}}`, `{{riskNote}}`, `{{hookNotes}}` and `{{blindTestNote}}`.
5. You do not have to use every placeholder. The "checks that passed" evidence and the Provenance section are always added at the end, after your template text, which is left as written. This holds for the built-in body, for your own templates and for the shipped `pr-templates/standard.md`.

### The Provenance section

Every pull request the factory opens ends with a short section that says which run made it. It is plain text: a readable list, then the same fields as `key: value` lines inside an HTML comment, so a later check can read them.

```
## Provenance

- Agent: sample-agent
- Model: model-small-1
- Run id: ticket-to-pr:PROJ-1:1a2b3c4d
- Ticket: PROJ-1
- Base commit: <40-character commit id>
- Head commit: <40-character commit id>
- Configuration version: acme-widgets
- Started (UTC): 2026-01-05T09:00:00.000Z
- Ended (UTC): 2026-01-05T09:12:30.000Z

<!-- factory-provenance v1
agent: sample-agent
...
-->
```

- Every value comes from data the run already holds: the coding agent's own usage report (agent and model), the run id, the ticket id, the commit ids read from git, the factory definition name when one is loaded (`FACTORY_DEFINITION`), and the run's start and end times. A value the run does not have prints as `not recorded`. Nothing is guessed.
- Each field has a strict allow-list. Ids (run id, ticket, configuration version) may hold only letters, digits and `. _ : / -`. Agent and model names may also hold spaces, `+`, `,` and round brackets. A commit id must be a full id and a time must be a valid ISO 8601 date. Anything else, including `@` mentions, Markdown links and images, `..` path steps, links, hidden or control characters and line or paragraph separators, a value that looks like a secret, and a local or home path, prints as `not recorded`.
- A value longer than 200 characters is cut first, and the checks then run on the cut text, so a cut cannot split a secret in half.
- `parseProvenanceBlock` reads the last block in the body, because the factory always appends the real one at the end. A look-alike block earlier in the body, such as in review feedback, is ignored.
- `parseProvenanceBlock` in `src/pr-templates/provenance.ts` reads the comment back.
- This is plain text and can be edited by anyone who can edit the pull request. It is not a signed attestation. Signed attestations are a separate, later step.

If `PR_TEMPLATE` names a file that does not exist, the gateway fails at start with `PR template <name> not found`. A template file over 16 KB is refused. `PR_TEMPLATE` needs `PR_TEMPLATES_DIR`.

### Who the commits are from

Every commit the factory makes carries one author and one committer identity, set by `COMMIT_AUTHOR_NAME` (default `AI Software Factory`) and `COMMIT_AUTHOR_EMAIL` (default `factory@users.noreply.local`). This holds even when the machine has its own git identity. The pull request itself belongs to whichever account `VCS_TOKEN` belongs to, not to the commit author. The name may not contain `<`, `>` or control characters, and the email must look like `name@example.com`.

### When a check or a reviewer complains

After the pull request is open, two commands help. Both work only with `VCS_PROVIDER=github` and need `gh` signed in.

1. **Look.** `npm run factory -- pr status --pr 42` reads the pull request and says in plain words what is wrong: how many checks failed or are still running, and whether a reviewer asked for changes or a review is still needed. It changes nothing. `--pr` takes a number or a `https://host/owner/repo/pull/N` link.
2. **Fix.** `npm run factory -- pr fix --ticket ./ticket.json --pr 42` reads the same status. It does nothing unless the pull request is open and either a check failed or a reviewer asked for changes. If so, it resumes the ticket from its branch `ai-factory/<ticket id>`, gives the agent that summary as one repair task, runs the usual verify, review and delivery checks with a fresh count of attempts, and pushes to the same branch. The same pull request updates, and no second one is opened.
3. A merged or closed pull request is never touched.

The factory does not poll your pull requests by itself. You run `pr status` and `pr fix` when you want them.

## Where you see the result

- The pull request on GitHub or Azure DevOps. Its title starts `feat(<ticket id>):`, and its commits are by the factory's author.
- The Monitor screen: the job's result line reads `pull request <link>`. If it was not delivered, it reads `held (<fault code>): <reason>; kept on <branch>`.
- The gateway log: `pull request opened`, `branch pushed; no PR provider configured`, `branch pushed to update the open pull request`.
- `npm run factory -- pr status --pr N` for the state of checks and reviews.

## How to turn it off

1. No pull request, only a pushed branch: `npm run factory -- config set VCS_PROVIDER=none`.
2. No delivery check: clear `DELIVERY_CHECK_COMMANDS`.
3. Built-in body instead of a template: clear `PR_TEMPLATE`.
4. Restart the gateway.

The check that only the reviewed change is pushed has no switch. It is always on.

## Settings

| Setting | Default | What it does |
|---|---|---|
| `VCS_PROVIDER` | `github` | Where pull requests go: `github`, `azure_devops` or `none` (push only). |
| `VCS_TOKEN` | not set | The token used to push and open pull requests. |
| `VCS_ORG_URL` | not set | Azure DevOps organisation URL. Needed for `azure_devops`. |
| `VCS_PROJECT` | not set | Azure DevOps project. Needed for `azure_devops`. |
| `VCS_REPOSITORY` | not set | Azure DevOps repository. Needed for `azure_devops`. |
| `BASE_BRANCH` | `main` | The branch pull requests target. |
| `DELIVERY_CHECK_COMMANDS` | empty | Commands run after the commit and before the push. |
| `DELIVERY_CHECK_TIMEOUT_MS` | `300000` (5 minutes) | Time limit for each delivery check command. |
| `PR_TEMPLATES_DIR` | not set | Folder of `.md` pull request templates. |
| `PR_TEMPLATE` | not set | Name of the active template, without `.md`. Needs `PR_TEMPLATES_DIR`. |
| `COMMIT_AUTHOR_NAME` | `AI Software Factory` | Name on every commit the factory makes. |
| `COMMIT_AUTHOR_EMAIL` | `factory@users.noreply.local` | Email on every commit the factory makes. |
| `CHANGE_RISK_MODE` | `off` | `note` adds size and risk to the body; `hold` keeps high-risk changes for a person. |
| `INDEPENDENT_TESTS` | `false` | Adds a one-line note from a second, blind agent's tests. |

Technical record: [ADR 0085](../decisions/0085-delivery-check-before-push.md), [ADR 0089](../decisions/0089-pull-request-feedback.md), [ADR 0099](../decisions/0099-github-default-vcs.md), [ADR 0102](../decisions/0102-commit-author-identity.md), [ADR 0108](../decisions/0108-push-what-was-reviewed.md), [ADR 0140](../decisions/0140-run-provenance-in-pull-requests.md).
