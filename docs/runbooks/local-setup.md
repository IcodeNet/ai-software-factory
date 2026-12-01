# Run the gateway locally

## You need

- Node 22 (`.nvmrc`). Check with `node -v`; it should print `v22.x`.
- git.
- For a full ticket run: the agent runner (default `codex`: `npm install -g @openai/codex`), a local model server ([local-models.md](local-models.md)), and a clone of the target repository.
- Only if `VCS_PROVIDER` is `github` or `azure_devops`: `gh`, or `az` with the `azure-devops` extension. The default `none` needs only git.

## Steps

1. Install dependencies.
   ```sh
   nvm use        # or put a Node 22 bin folder first on PATH
   npm ci
   ```
   Check: `node -e "require('better-sqlite3')"` exits 0. If not, see [node-native-module-rebuild.md](node-native-module-rebuild.md).
2. Try one ticket offline.
   ```sh
   npm run sample:ticket
   ```
   Check: it prints `outcome: {"status":"branch_pushed",...}` and exits 0.
3. Create `.env`.
   ```sh
   cp .env.example .env
   sed -i "s/^WEBHOOK_SECRET=.*/WEBHOOK_SECRET=$(openssl rand -hex 32)/" .env
   ```
   By default the factory works on its own checkout, so it can improve itself (ADR 0091). To work on another project, set `REPO_PATH` to your target clone, or set `REPO_URL` to have it cloned.
4. Build, check tools, test and start.
   ```sh
   npm run build && npm run doctor && npm test && npm start
   ```
   Check: `npm run doctor` prints `ok` on every line and exits 0. `curl localhost:3000/healthz` returns `{"status":"ok"}`. `curl localhost:3000/readyz` returns `200` once the repo is ready.
5. Send a signed webhook.
   ```sh
   set -a; . ./.env; set +a
   BODY='{"issue":{"key":"DEMO-1","fields":{"summary":"Fix typo in README"}}}'
   SIG=$(printf %s "$BODY" | openssl dgst -sha256 -hmac "$WEBHOOK_SECRET" | awk '{print $2}')
   curl -X POST localhost:3000/webhooks/jira-or-ado -H 'Content-Type: application/json' -H "X-Hub-Signature: sha256=$SIG" -d "$BODY"
   ```
   Check: the response is `202` with `{"status":"queued","ticketId":"DEMO-1"}`. Logs show `triage complete`.

## Without the tools

The default decision adapter is `keyword`, so triage needs no key. If `git` or the agent runner is missing, `npm run doctor` exits 1 and names it, and a ticket fails with `spawn … ENOENT` in the logs. The gateway itself keeps running.

## With Docker instead

```sh
docker compose --profile local-models up --build -d && docker compose ps
docker compose run --rm gateway npm run doctor
```

Check: the `gateway` service shows `healthy`, and the doctor exits 0.
