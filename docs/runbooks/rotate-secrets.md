# Rotate secrets

All runtime secrets live in Key Vault. The Container App reads them by reference, through the managed identity. Not tested on a live deployment: **unverified**.

| Key Vault secret | Env var in the app | Who also holds it |
| --- | --- | --- |
| `webhook-secret` | `WEBHOOK_SECRET` | Jira webhook config / ADO service hook header |
| `decision-api-key` | `DECISION_API_KEY` | The hosted decision adapter's account, if any |
| `model-low-api-key` | `MODEL_LOW_API_KEY` | The low-tier model host, if it needs a key |
| `model-high-api-key` | `MODEL_HIGH_API_KEY` | The high-tier model host, if it needs a key |
| `vcs-token` | `VCS_TOKEN` | GitHub / Azure DevOps (handed to `gh` or `az` only for the command being run) |

## Model or VCS keys

1. Create the new key at the provider. Keep the old one active.
2. `az keyvault secret set --vault-name <kv> -n <secret> --value '<new>'`
3. Make the app read it now. Container Apps refreshes Key Vault references on a schedule (Microsoft documents about 30 minutes: **unverified**). A new revision is faster:
   ```sh
   az containerapp revision copy -n aifactory-gateway -g <rg>
   ```
4. Check: `/readyz` is `200`, and the logs show no `HTTP 401` from any adapter.
5. Revoke the old key at the provider.

## Webhook secret

The sender and the gateway must change together, so there is a short gap.

1. Pick a quiet time.
2. Set the new value in Key Vault and copy the revision (step 3 above).
3. Update the secret in the Jira webhook, or the `X-Factory-Token` header in the ADO service hook.
4. Redeliver any event that got `401` during the gap.

## Local

Edit `.env` and restart. Never commit `.env`.
