# 4. Install it

Four paths, from a five-minute look to a deployed service. Each one links to the full steps. For one page that covers install, GitHub setup and what is verified, read [Install the factory in your own company](../install-for-another-company.md).

## A. See it work, offline (about 5 minutes)

You need Node 22 (`.nvmrc`) and git. No keys, no network after install.

```sh
nvm use
npm ci
npm run sample:ticket   # one ticket through the whole pipeline in a throwaway repo
npm run replay:golden   # five invented tickets; exits 1 if an outcome changes
```

The sample's first attempt fails on purpose, so you see verify, repair, review, a stored lesson and a pushed branch.

## B. Run it on your own repository

1. Set up: `cp .env.example .env`, then put a `WEBHOOK_SECRET` (at least 16 characters) in your shell or in `.env`.
2. Point it at your repository and checks: `REPO_PATH`, `VERIFY_COMMANDS`, and `PREPARE_COMMANDS` if the worktree needs an install first. A team can keep these in a reviewed `factory.json` instead and set `FACTORY_DEFINITION=factory.json` ([factory definition](../architecture/factory-definition.md)).
3. Choose a model host (a local server by default, see [local models](../runbooks/local-models.md)) and install the coding agent runner you chose.
4. Choose delivery: a pushed branch only (the default), or a pull request through your code host's CLI.
5. Check and start:
   ```sh
   npm run factory -- doctor   # every check, each failure with its fix
   npm run build && npm start
   curl localhost:3000/healthz
   ```
6. Open the console for guided setup: `npm run ui`.

Full steps: [Start the factory](../guide/start-the-factory.md), [Run the gateway locally](../runbooks/local-setup.md), [Agent setup](../agent-setup.md). Send your first ticket with [Send a ticket](../guide/send-a-ticket.md).

## C. Docker

```sh
docker compose up --build -d                        # gateway only
docker compose --profile local-models up --build -d # gateway and a local model server
docker compose run --rm gateway npm run doctor
```

The image runs as a non-root user; agents run as child processes inside the container; data lives on a volume. See the Docker section of the [README](../../README.md#docker).

## D. In the cloud

`infra/main.bicep` creates a container app with logs, a registry, a managed identity, a key vault for secrets and a file share for data. It can scale to zero between tickets (off by default: one replica, always on; set `scaleQueueName`). The model endpoint is one you run. Steps: [Deploy to Azure](../runbooks/deploy-to-azure.md) (marked unverified until run on a real subscription). Running cost: [ADR 0100](../decisions/0100-running-cost.md).

## After installing

- Turn on what you need, one feature at a time: ticket templates, routing rules, human gates, a review panel, scans, a spending limit. Each guide page has a "How to turn it on" section.
- Keep the safe defaults until you trust the factory on your repository: branch-only delivery, keyword triage, baseline check on.
- Rotate secrets and back up the database with the [runbooks](../runbooks/).
