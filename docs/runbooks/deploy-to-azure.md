# Deploy to Azure

None of these steps have been run against a real subscription: **not verified; do not rely on it yet**. The template compiles with `az bicep build` (the `bicep` job in `ci.yml`), and that is all that is proven. The `deploy` workflow has never run past its guard. For what a verification run needs, see [Install the factory in your own company](../install-for-another-company.md#8-the-azure-deploy-path-not-verified-do-not-rely-on-it-yet).

## One-time setup

1. Pick names.
   ```sh
   RG=rg-aifactory; LOC=uksouth
   az group create -n $RG -l $LOC
   ```
2. Edit `infra/main.bicepparam`. Set `targetRepoUrl`, `modelLowUrl` and `modelHighUrl` (an OpenAI-compatible endpoint you run), `vcsProvider` (`none`, `github` or `azure_devops`) and, for Azure DevOps, `vcsOrgUrl`, `vcsProject` and `vcsRepository`.
3. Create a GitHub OIDC app for CI.
   - Create an Entra app registration and a service principal.
   - Add a federated credential for `repo:<org>/<repo>:environment:production`.
   - Give it `Contributor` on the resource group (needed for `az containerapp update`).
   - Put its object id in `ciPrincipalId`, so the template grants it `AcrPush`.
4. Deploy the base resources without the app. The app needs secrets that do not exist yet.
   ```sh
   az deployment group what-if -g $RG -f infra/main.bicep -p infra/main.bicepparam -p deployApp=false
   az deployment group create  -g $RG -f infra/main.bicep -p infra/main.bicepparam -p deployApp=false
   KV=$(az deployment group show -g $RG -n main --query properties.outputs.keyVaultName.value -o tsv)
   ACR=$(az deployment group show -g $RG -n main --query properties.outputs.acrName.value -o tsv)
   ```
5. Add the secrets. Your user needs the `Key Vault Secrets Officer` role on the vault. Use `none` for keys you do not have yet; the app treats `none` as "not set".
   ```sh
   az keyvault secret set --vault-name $KV -n webhook-secret    --value "$(openssl rand -hex 32)"
   az keyvault secret set --vault-name $KV -n decision-api-key   --value none
   az keyvault secret set --vault-name $KV -n model-low-api-key  --value none
   az keyvault secret set --vault-name $KV -n model-high-api-key --value none
   az keyvault secret set --vault-name $KV -n vcs-token          --value none
   ```
6. Push the first image.
   ```sh
   az acr build -r $ACR -t gateway:v1 -f Dockerfile.gateway .
   ```
   The image built from `Dockerfile.gateway` defaults to `VCS_CLI=github` and `RUNNER=codex`. For Azure DevOps pull requests add `--build-arg VCS_CLI=azure_devops`; for branch-only delivery add `--build-arg VCS_CLI=none` and set `vcsProvider` to `none`.
7. Deploy the app.
   ```sh
   az deployment group what-if -g $RG -f infra/main.bicep -p infra/main.bicepparam -p gatewayImageTag=gateway:v1
   az deployment group create  -g $RG -f infra/main.bicep -p infra/main.bicepparam -p gatewayImageTag=gateway:v1
   ```
   Check: `curl https://<gatewayUrl>/readyz` returns `{"status":"ready"}`.
8. Set these GitHub repository variables (not secrets): `AZURE_CLIENT_ID`, `AZURE_TENANT_ID`, `AZURE_SUBSCRIPTION_ID`, `AZURE_RESOURCE_GROUP`, `ACR_NAME`, `CONTAINER_APP_NAME`, and optionally `VCS_CLI` and `RUNNER`.
9. Point the Jira webhook (HMAC secret = `webhook-secret`) or the ADO service hook (header `X-Factory-Token: <webhook-secret>`) at `https://<gatewayUrl>/webhooks/jira-or-ado`.

## Every later release

After CI, independent review and any required release approval, select the `deploy` workflow in GitHub Actions and explicitly run it on `main`. Merging or pushing to `main` does not trigger a deployment. `deploy.yml` then:

- tests the code,
- builds and pushes `gateway:<sha>`,
- runs `az containerapp update --image …`,
- polls `/readyz` until it passes.

## Roll back

```sh
az containerapp update -n aifactory-gateway -g $RG --image $ACR.azurecr.io/gateway:<previous-sha>
```

## Known gap

Agents run as child processes inside the gateway container (ADR 0018), so no Docker daemon is needed. Container Apps does not host the model, so the model URLs must point at an endpoint you run. A full ticket on Azure has not been run: **unverified, open**.
