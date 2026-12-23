# Install the factory in your own company

This page is for a company that wants to run the AI Software Factory on its own repositories. It says what you get, what you need first, and the steps in order. It marks each step as **verified** (a named test or CI job proves it) or **not verified** (nobody has run it end to end yet). Where a step is not verified, the page says so plainly; do not skip that label.

Examples use the invented company `acme-co` and its invented repository `acme-orders-web`.

## 1. Who this is for and what you get

**Who it is for.** An engineering team that has a queue of small, routine tickets (a typo, a missing null check, a config tweak) and wants a person to review a ready-made change instead of typing it.

**What you get.** A small server called the gateway (the program that receives tickets). When a ticket arrives it:

1. checks who sent it (a signature, a keyed fingerprint made with a shared secret);
2. makes a private copy of your code on a new branch;
3. lets a coding agent (a program that edits code) make the change;
4. runs your own tests and build, repairs failures up to three attempts, and has the change reviewed;
5. pushes a branch, or pushes a branch and opens a pull request (a proposal to merge a branch, which a person reviews).

The factory never merges. Work it cannot finish stays on a `quarantine/<ticket>` branch with the reason, and nothing is deleted. Everything runs on your own machine or your own cloud account; the defaults are free.

The longer story is in [the software factory in six parts](software-factory/README.md).

## 2. What is verified and what is not

| Part | Status | Evidence |
| --- | --- | --- |
| Local install, build, tests, offline sample, golden replay | **Verified** | The `build-and-test` job in `.github/workflows/ci.yml` runs the secret scan over every tracked file, `npm ci`, the three typechecks, lint, build, tests, `docs:guide-check`, `sample:ticket` and the golden replay on every pull request and push to `main`. |
| Gateway starts, answers `/healthz` and `/readyz`, refuses a bad signature, accepts a signed ticket | **Verified locally** | Run by hand while writing this page (section 11). Unit tests also cover the signed doors, for example `src/adapters/source/github-issues.test.ts`. |
| Container image builds and `doctor` runs inside it | **Verified** | The `container` job in `ci.yml` builds `Dockerfile.gateway` (no push) and runs `npm run doctor` in it. |
| Bicep template compiles | **Verified (compile only)** | The `bicep` job in `ci.yml` runs `az bicep build` on `infra/main.bicep` and `az bicep build-params` on `infra/main.bicepparam`. It does not create anything in Azure. |
| A full ticket with a real coding agent, a real model host and a real pull request | **Not verified** | No live run is recorded. Offline samples use a scripted agent and a fake model. |
| Every Azure deploy step (section 8) | **Not verified; do not rely on it yet** | The `deploy` workflow has never run past its guard. See section 8. |

## 3. What you need first

| Need | Detail |
| --- | --- |
| Node 22 | `.nvmrc` holds `22`. `package.json` allows Node 22.12 or newer, but not Node 23. Check with `node -v`. |
| git | Needed always. |
| npm | Comes with Node. |
| A C++ toolchain | Only if no prebuilt SQLite binary fits your platform. The `better-sqlite3` package (the SQLite driver) then compiles from source and node-gyp (the build tool) downloads Node headers, so that machine needs outside network access. See section 10. |
| A coding agent program | The default is `codex` (`npm install -g @openai/codex`). Without it, `doctor` fails on `runner:codex`. Other ids: `claude-code`, `scion`, `hermes`, and `scripted` (a test-only runner that replays prepared edits). |
| A model host | A local Ollama server by default ([local-models.md](runbooks/local-models.md)), or an OpenAI-compatible host, a LiteLLM proxy or Anthropic. The default decision step is the `keyword` adapter: plain rules, no model, no key. |
| A GitHub account with rights on the target repository | Only for pull requests (section 6). Branch-only delivery needs just git access. |
| Docker | Optional, for the container path (section 7). |
| An Azure subscription | Optional, only for section 8. **Not verified.** |

Hardware, disk and model size are not stated anywhere in the repository, so this page does not state them.

## 4. Install and first run, locally (verified except steps 6 and 10)

Run these from the repository root. Each command is a script in `package.json` or a command of the `factory` tool.

1. Get the code and use Node 22.

   ```sh
   git clone https://github.com/IcodeNet/ai-software-factory.git
   cd ai-software-factory
   nvm use            # or put a Node 22 folder first on PATH
   ```

2. Install exactly what the lock file lists.

   ```sh
   npm ci
   ```

   Check: it ends without an error. If `better-sqlite3` fails to load, see [node-native-module-rebuild.md](runbooks/node-native-module-rebuild.md).

3. See the whole pipeline work offline. No keys, no network.

   ```sh
   npm run sample:ticket
   ```

   Check: exit code 0 and a line `outcome: {"status":"branch_pushed",...}`. The sample's first attempt fails on purpose, so you also see verify, repair, review, a stored lesson and a pushed branch in a throwaway folder. A warning line before the outcome is expected.

   `npm run factory -- demo` runs the same sample and then prints three commands that show the result.

4. Replay the five invented golden tickets.

   ```sh
   npm run replay:golden
   ```

   Check: the last line is `5/5 golden tickets match`. It exits 1 if any outcome changes.

5. Make a settings file. `.env.example` lists every setting, and `npm run factory -- config schema --json` lists them with types and defaults.

   ```sh
   cp .env.example .env
   chmod 600 .env     # it may hold secrets; `config check` warns if others can read it
   ```

   The one required secret is `WEBHOOK_SECRET` (at least 16 characters). Set it in your shell for this session:

   ```sh
   export WEBHOOK_SECRET="$(openssl rand -hex 32)"
   ```

   A value already in your shell wins over `.env`. The `factory` tool never writes a secret for you.

6. Point it at your repository. **Not verified:** these settings exist and are read at start, but no run of this guide or CI job has used a real `REPO_URL`; the sample ticket uses a throwaway repository. By default the factory works on its own checkout (ADR 0091). To work on your code, set `REPO_PATH` (a clone you already have) or `REPO_URL` (the gateway clones it at start):

   ```sh
   npm run factory -- config set REPO_URL=https://github.com/acme-co/acme-orders-web.git
   npm run factory -- config set BASE_BRANCH=main
   ```

   Set `VERIFY_COMMANDS` to your own checks, separated by `;`. The default is `npm run --if-present lint;npm test;npm run build`. If the new private copy needs an install first, set `PREPARE_COMMANDS`, for example `npm ci`.

7. Choose delivery. For a first run use a pushed branch only:

   ```sh
   npm run factory -- config set VCS_PROVIDER=none
   ```

   The default is `github`, which also opens a pull request (section 6).

8. Check the settings and the tools.

   ```sh
   npm run factory -- config check
   npm run factory -- doctor
   ```

   Check: `config check` ends with `ok: loadConfig accepted all N settings`. `doctor` prints `ok` on every line. A `FAIL` line is followed by a `Fix:` line; run the fix. On a machine without the `codex` program you see `FAIL runner:codex`, which is correct until you install a runner or choose another with `AGENT_RUNNER`.

9. Build and start the gateway.

   ```sh
   npm run build
   npm start
   ```

   Check: the log shows `gateway listening`. In another shell:

   ```sh
   curl localhost:3000/healthz     # {"status":"ok"}
   curl localhost:3000/readyz      # {"status":"ready"} once the repository is ready
   ```

   `/healthz` says the process is alive. `/readyz` says the gateway can take work.

10. Optional (**not verified:** no CI job starts it and it was not run for this page): the local console, a web page on your own computer (it listens on `127.0.0.1` only) for setup, the doctor, and watching runs.

    ```sh
    npm run ui
    ```

    It prints a private link ending in `#t=` and a code. That code is the page's password; do not share it. See [Start the factory](guide/start-the-factory.md).

For the same steps as a procedure a coding agent can follow, see [agent-setup.md](agent-setup.md).

## 5. Send your first ticket

A signed message reaches the gateway at `POST /sources/generic-json`. The signature is the HMAC-SHA256 (a keyed fingerprint) of the exact body, made with `WEBHOOK_SECRET`:

```sh
body='{"version":1,"id":"my-1","kind":"ticket","title":"Add a line to the README","body":"Add one line at the end of README.md: Hello."}'
sig=$(printf '%s' "$body" | openssl dgst -sha256 -hmac "$WEBHOOK_SECRET" -hex | sed 's/^.* //')
curl -s -X POST localhost:3000/sources/generic-json -H 'content-type: application/json' -H "x-factory-signature-256: sha256=$sig" -d "$body"
```

Check (verified locally): the answer is `202` with `{"status":"queued","accepted":1,"ignored":false}`. The log shows `triage complete`. A wrong signature gets `401 invalid or missing signature`.

A `202` means the gateway accepted the ticket, not that the work is done. The factory then edits, verifies and delivers on the branch `ai-factory/<ticket id>` in your repository. **This is a real run: it needs a coding agent and a model host that work, and it pushes a branch to your repository.** Use a test repository first. Doing the full run with a real agent and host is not verified (section 2).

Other ways in: the **Send a ticket** form in the console, and signed doors for Jira, Azure DevOps Boards, GitHub Issues, Sentry and incident.io. Open a door by listing its id in `SOURCE_ADAPTERS`. See [Send a ticket](guide/send-a-ticket.md) and [tickets.md](tickets.md).

## 6. The GitHub setup it needs

Skip this section for branch-only delivery (`VCS_PROVIDER=none`).

1. **Install the `gh` command** (GitHub's own command-line tool) where the gateway runs. The Docker image installs it when built with `VCS_CLI=github`. That is the default for a plain `docker build`, but `docker compose` defaults it to `none`, so with compose set `VCS_CLI=github` yourself or `doctor` reports that `gh` is missing.
2. **Make a token** that can push a branch and open a pull request on the target repository only. On a fine-grained personal access token (a GitHub token limited to chosen repositories) that means read and write on **Contents** and **Pull requests** for `acme-co/acme-orders-web`. These are GitHub's permission names; this exact set has not been checked by a live factory run.
3. **Give it to the gateway as a secret**, in the shell that starts it, never in a committed file:

   ```sh
   read -rs VCS_TOKEN && export VCS_TOKEN
   ```

   The factory sends it to git as an auth header and hands it to `gh` only while that command runs. Otherwise `gh auth login` on the same machine also works.
4. **Choose the settings:**

   ```sh
   npm run factory -- config set VCS_PROVIDER=github
   npm run factory -- config set BASE_BRANCH=main
   ```

   The pull request is opened by whichever account owns the token. The commits are authored as `COMMIT_AUTHOR_NAME` and `COMMIT_AUTHOR_EMAIL` (defaults `AI Software Factory` and `factory@users.noreply.local`).
5. **Optional, tickets from GitHub Issues.** In the repository's **Settings, Webhooks**, add a webhook that points to `https://<your gateway address>/sources/github-issues`, content type JSON, secret equal to your `WEBHOOK_SECRET`, event **Issues**. Add `github-issues` to `SOURCE_ADAPTERS`. The gateway must be reachable from GitHub over HTTPS, so a laptop needs a tunnel or a cloud host. The signature check is covered by `src/adapters/source/github-issues.test.ts`; a live delivery from GitHub is not verified.
6. **Protect your main branch** with GitHub branch protection or a ruleset so that a person must approve any pull request before it merges. The factory never merges, but your own rules are the safeguard.

More: [Pull requests](guide/pull-requests.md).

## 7. Run it in Docker (image build verified)

```sh
docker compose up --build -d                         # gateway only
docker compose --profile local-models up --build -d  # gateway and a local Ollama model server
docker compose run --rm gateway npm run doctor
docker compose ps                                    # health becomes "healthy"
```

- Verified: the image builds and `npm run doctor` runs inside it (`container` job in `ci.yml`).
- Not verified: `docker compose up` and a full ticket through the running container. The `ci.yml` job does not start the service.
- The image runs as a non-root user, behind `tini` (a tiny init program that forwards signals), and agents run as child processes inside it. No Docker socket is mounted ([ADR 0018](decisions/0018-container-runtime-topology.md)).
- Data lives in the `factory-data` volume at `/data`. The target repository is mounted from `TARGET_REPO_PATH` (default `./data/target-repo`).
- Build arguments: `RUNNER=codex|none` and `VCS_CLI=none|github|azure_devops|both`. `docker-compose.yml` defaults `VCS_CLI` to `none`; `Dockerfile.gateway` defaults it to `github`. Set it yourself and the two stop disagreeing.

## 8. The Azure deploy path (not verified; do not rely on it yet)

`infra/main.bicep` (Bicep is Azure's template language for creating resources) and `.github/workflows/deploy.yml` describe a deployment to Azure Container Apps (Azure's service for running containers). The step list is in [Deploy to Azure](runbooks/deploy-to-azure.md). **No step in it has been run against a real Azure subscription.**

What the evidence shows:

- The Bicep template **compiles**. The `bicep` job in `ci.yml` proves only that.
- The `deploy` workflow can only be started by hand (`workflow_dispatch`) on `main`, and only when the repository variable `AZURE_CLIENT_ID` is set. Every recorded run so far was a push to `main` that the guard skipped; none ran any step. So the Azure login, the image push, `az containerapp update` and the readiness wait have never run.
- Nothing proves that the resources create, that Key Vault secret references resolve, that the Azure Files share works with SQLite (`SQLITE_JOURNAL_MODE=DELETE` is set for it), that the agent runs inside the container, or that a ticket completes.

| Step in the runbook | Status |
| --- | --- |
| Template compiles (`az bicep build`) | Verified (`bicep` job) |
| Create resource group; `what-if`; `deployApp=false` first deploy | Not verified |
| Entra app and GitHub federated credential (OIDC, a login with no stored password) | Not verified |
| Add secrets to Key Vault | Not verified |
| `az acr build` first image | Not verified |
| Deploy the app; `/readyz` through the public address | Not verified |
| Set repository variables and run the `deploy` workflow | Not verified |
| Roll back with `az containerapp update` | Not verified |
| A ticket completes on Azure | Not verified, open |

If you still want to try it, treat it as an experiment in a throwaway resource group, follow the runbook, and expect to fix errors. It creates billable resources: a registry, a Key Vault, a storage account, a Log Analytics workspace and a Container App that keeps one replica running unless you set `scaleQueueName` ([ADR 0100](decisions/0100-running-cost.md)). It also needs a model endpoint that you run, because Container Apps does not host the model.

### Open item: what a verification run needs

A run that moves every row above to verified needs:

1. An Azure subscription the owner approves spending on, and a budget limit set before the first command.
2. A new, empty resource group that the owner can delete afterwards.
3. Rights to create an Entra app registration, a federated credential for `repo:<org>/<repo>:environment:production`, and role assignments (`Contributor` on the group).
4. A GitHub `production` environment, and the repository variables `AZURE_CLIENT_ID`, `AZURE_TENANT_ID`, `AZURE_SUBSCRIPTION_ID`, `AZURE_RESOURCE_GROUP`, `ACR_NAME` and `CONTAINER_APP_NAME`.
5. A reachable OpenAI-compatible model endpoint and its key.
6. A throwaway target repository and a token limited to it.
7. An agent runner built into the image, and a test ticket sent to the public address.
8. Recording the result: the `what-if` output, the `deploy` run link, the `/readyz` answer, the finished ticket, and the cost of the run. Then delete the resource group.

Until that run exists, treat sections 4 to 7 as the supported install path.

## 9. How to check it works

| Check | Command | Passes when |
| --- | --- | --- |
| Offline pipeline | `npm run sample:ticket` | exit 0 and `status":"branch_pushed"` |
| Outcomes unchanged | `npm run replay:golden` | `5/5 golden tickets match` |
| Settings valid | `npm run factory -- config check` | `ok: loadConfig accepted all N settings` |
| Tools present | `npm run factory -- doctor` | every line starts `ok` |
| Gateway alive | `curl localhost:3000/healthz` | `{"status":"ok"}` |
| Gateway ready | `curl localhost:3000/readyz` | `{"status":"ready"}` |
| Signature enforced | send a ticket with a wrong signature | `401 invalid or missing signature` |
| Ticket accepted | send a signed ticket (section 5) | `202` and `queued` |

Before you change the code or settings that decide what blocks a ticket, also run the developer checks:

```sh
npm run typecheck && npm run typecheck:scripts && npm run typecheck:ui && npm run lint && npm test && npm run sample:ticket && npm run replay:golden
```

## 10. Troubleshooting

| You see | What it means and what to do |
| --- | --- |
| `FAIL runner:codex  codex not found on PATH` | The coding agent is not installed. Install it (`npm install -g @openai/codex`), or run `npm run factory -- config set AGENT_RUNNER_BIN=/path/to/binary`, or choose another runner with `AGENT_RUNNER`. |
| `FAIL runner:scripted: AGENT_RUNNER_SCRIPT_DIR is unset or missing` | The test-only runner has no folder of prepared edits. Use a real runner, or set the folder. |
| `npm ci` fails inside `better-sqlite3` with `node-gyp` and a download error | No prebuilt SQLite binary fit and the build needs Node headers from the network. Allow the download, or install your platform's build tools and Node headers. See [node-native-module-rebuild.md](runbooks/node-native-module-rebuild.md). |
| The gateway exits at start and prints settings problems | Fix each one and start again. `npm run factory -- config check` lists them with a `Fix:` line. A missing or short `WEBHOOK_SECRET` is the usual cause. |
| `401 invalid or missing signature` | The sender and the gateway hold different secrets, or the body changed after signing. Sign the exact bytes you send. |
| `404 unknown source` | The door is not open. Add its id to `SOURCE_ADAPTERS` and restart. |
| `401 invalid or missing read token` in the console's Monitor tab | The gateway and the console have different `EVENTS_READ_TOKEN` values. Use the line the page shows in both shells. |
| A ticket ends held with `BASELINE_RED` | Your own checks already fail on the untouched branch, so no agent started. Fix the repository, or `VERIFY_COMMANDS`. |
| A branch named `quarantine/<ticket>` | The factory could not finish and kept its work. See [quarantined-branch-triage.md](runbooks/quarantined-branch-triage.md). |
| `readyz` stays not ready | The target repository is not available. Check `REPO_PATH` or `REPO_URL` and the `repository` line of `doctor`. |

## 11. What was run to write this page

On 20 December 2026, on Linux with Node 22, from a clean `npm ci`:

| Command | Result |
| --- | --- |
| `npm run typecheck`, `typecheck:scripts`, `typecheck:ui`, `lint`, `build`, `docs:guide-check` | all exit 0 |
| `npm test` | 3176 passed, 2 failed (the two root-user read-only-folder tests in section 10) |
| `npm run sample:ticket`, `npm run factory -- demo` | exit 0, `branch_pushed` |
| `npm run replay:golden` | `5/5 golden tickets match` |
| `npm run factory -- help`, `config schema --json`, `config init`, `config check` | exit 0 (`loadConfig accepted all 133 settings`) |
| `npm run factory -- doctor` | `FAIL runner:codex` only, because the agent is not installed there |
| `npm run build` then the gateway on a spare port | `/healthz` 200, `/readyz` 200, a signed ticket 202, a bad signature 401 |
| `.agents/hooks/secret-scan.sh`, `vendor-name-check.sh`, `docs-sync-check.sh` | all exit 0 |

Not run: the container build, `docker compose`, a full ticket with a real agent, any pull request on GitHub, and everything in section 8.

## 12. What is not supported yet

- **Azure deploy**: not verified (section 8).
- **A full real-agent ticket on any host**: not verified.
- **More than one gateway replica**: SQLite on a file share supports one writer, so the template caps replicas at 1.
- **Hosting the model**: the factory does not host a model. You run or rent an endpoint.
- **AEEP pull requests**: `AEEP_PR_GATEWAY_ENABLED` is `false` and stays off in this install. It must stay off until the required gateway check and the ruleset that limits `aeep/**` branches exist (they are not built yet). Turning it on also needs `AEEP_GATEWAY_AUTHOR_ID` (the gateway bot account's numeric id, left empty here), the pinned repository settings, three credentials, the authority checks and the store of orders, none of which this guide sets up or verifies; with the switch on and any of them missing, the gateway logs what is missing and registers nothing.
- **Merging**: the factory never merges. A person always does.
- **A docker socket or agents in separate containers**: agents run as child processes of the gateway.
- **Hardware and sizing guidance**: none is documented.
- **Other clouds**: no template exists for any cloud except the unverified Azure one.
- **Windows**: not stated anywhere in the repository; use Linux or macOS, or Docker.

## 13. Where to go next

- [Start the factory](guide/start-the-factory.md) and [Run the gateway locally](runbooks/local-setup.md): the same install in more detail.
- [Plain guide](guide/README.md): every feature, one page each.
- [Rotate secrets](runbooks/rotate-secrets.md) and [back up the database](runbooks/sqlite-backup-restore.md).
- Keep the safe defaults until you trust the factory on your repository: branch-only delivery, keyword triage and the baseline check on.
