targetScope = 'resourceGroup'

@description('Azure region for every resource.')
param location string = resourceGroup().location

@description('Short prefix for resource names. Lowercase letters and digits only.')
@minLength(3)
@maxLength(12)
param namePrefix string = 'aifactory'

@description('Set false on the first run: it creates the Key Vault so you can add secrets before the app starts.')
param deployApp bool = true

@description('Image tag in the registry this template creates, for example gateway:1a2b3c.')
param gatewayImageTag string = 'gateway:latest'

@description('Minimum replicas. 0 lets it scale to zero between tickets once scaleQueueName is set, which keeps a replica alive via KEDA for as long as there is a message on that queue; the gateway itself puts a message there for every job it is working on (see docs/decisions/0100-running-cost.md). Leave at 1 if scaleQueueName is empty, since nothing would ever wake a replica back up.')
@minValue(0)
@maxValue(1)
param minReplicas int = 1

@description('Maximum replicas. SQLite on an SMB share supports one writer, so the ceiling is 1.')
@minValue(1)
@maxValue(1)
param maxReplicas int = 1

@description('Name of the queue used only as a scale-to-zero signal, created in the storage account this template deploys. Empty disables the queue and the KEDA scale rule, leaving minReplicas in full control.')
param scaleQueueName string = ''


@description('VCS dispatch. none pushes a branch with no PR; github and azure_devops need the matching VCS_CLI in the image.')
@allowed([
  'none'
  'github'
  'azure_devops'
])
param vcsProvider string = 'github'

@description('Agent runner adapter id the image was built with (RUNNER build arg).')
param agentRunner string = 'codex'

@description('Decision adapter id. keyword is free and offline.')
param decisionProvider string = 'keyword'

@description('Model adapter id and endpoint for each tier. Defaults expect an OpenAI-compatible endpoint you host, such as Ollama.')
param modelLowProvider string = 'ollama'
param modelLowUrl string = ''
param modelLowModel string = 'qwen2.5-coder:1.5b-instruct'
param modelHighProvider string = 'ollama'
param modelHighUrl string = ''
param modelHighModel string = 'qwen2.5-coder:7b-instruct'

@description('HTTPS clone URL of the target repository the factory works on.')
param targetRepoUrl string

@description('Base branch for worktrees and pull requests.')
param baseBranch string = 'main'

@description('VCS organisation URL. Required only when vcsProvider is azure_devops.')
param vcsOrgUrl string = ''

@description('VCS project. Required only when vcsProvider is azure_devops.')
param vcsProject string = ''

@description('VCS repository. Required only when vcsProvider is azure_devops.')
param vcsRepository string = ''

@description('Object ID of the CI principal (GitHub OIDC app). Gets AcrPush. Leave empty to skip.')
param ciPrincipalId string = ''

@description('Log retention in days.')
param logRetentionDays int = 30

var suffix = uniqueString(resourceGroup().id)
var acrName = take('${namePrefix}acr${suffix}', 50)
var kvName = take('${namePrefix}-kv-${suffix}', 24)
var storageName = take('${namePrefix}st${suffix}', 24)
var shareName = 'factory-data'
var envStorageName = 'factorydata'

var roleIds = {
  acrPull: '7f951dda-4ed3-4680-a7ca-43fe172d538d'
  acrPush: '8311e382-0749-4cb8-b61a-304f252e45ec'
  keyVaultSecretsUser: '4633458b-17de-408a-b874-0445c86b69e6'
  storageQueueDataContributor: '974c5e8b-45b9-4653-ba55-5f855dd0fb88'
}

/** Key Vault secret names. Values are set with az keyvault secret set, never in this template. */
var secretNames = {
  webhook: 'webhook-secret'
  decision: 'decision-api-key'
  modelLow: 'model-low-api-key'
  modelHigh: 'model-high-api-key'
  vcs: 'vcs-token'
}

resource logAnalytics 'Microsoft.OperationalInsights/workspaces@2023-09-01' = {
  name: '${namePrefix}-law-${suffix}'
  location: location
  properties: {
    sku: { name: 'PerGB2018' }
    retentionInDays: logRetentionDays
  }
}

resource identity 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' = {
  name: '${namePrefix}-id-${suffix}'
  location: location
}

resource acr 'Microsoft.ContainerRegistry/registries@2023-07-01' = {
  name: acrName
  location: location
  sku: { name: 'Basic' }
  properties: {
    adminUserEnabled: false
  }
}

resource acrPull 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(acr.id, identity.id, roleIds.acrPull)
  scope: acr
  properties: {
    principalId: identity.properties.principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roleIds.acrPull)
  }
}

resource ciAcrPush 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (!empty(ciPrincipalId)) {
  name: guid(acr.id, ciPrincipalId, roleIds.acrPush)
  scope: acr
  properties: {
    principalId: ciPrincipalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roleIds.acrPush)
  }
}

resource keyVault 'Microsoft.KeyVault/vaults@2023-07-01' = {
  name: kvName
  location: location
  properties: {
    tenantId: subscription().tenantId
    sku: { family: 'A', name: 'standard' }
    enableRbacAuthorization: true
    enableSoftDelete: true
    softDeleteRetentionInDays: 90
    enablePurgeProtection: true
    publicNetworkAccess: 'Enabled'
  }
}

resource kvSecretsUser 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(keyVault.id, identity.id, roleIds.keyVaultSecretsUser)
  scope: keyVault
  properties: {
    principalId: identity.properties.principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roleIds.keyVaultSecretsUser)
  }
}

resource storage 'Microsoft.Storage/storageAccounts@2023-05-01' = {
  name: storageName
  location: location
  sku: { name: 'Standard_LRS' }
  kind: 'StorageV2'
  properties: {
    minimumTlsVersion: 'TLS1_2'
    supportsHttpsTrafficOnly: true
    allowBlobPublicAccess: false
  }
}

resource fileService 'Microsoft.Storage/storageAccounts/fileServices@2023-05-01' = {
  parent: storage
  name: 'default'
}

resource queueService 'Microsoft.Storage/storageAccounts/queueServices@2023-05-01' = if (!empty(scaleQueueName)) {
  parent: storage
  name: 'default'
}

resource scaleQueue 'Microsoft.Storage/storageAccounts/queueServices/queues@2023-05-01' = if (!empty(scaleQueueName)) {
  parent: queueService
  name: scaleQueueName
}

resource storageQueueDataContributor 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (!empty(scaleQueueName)) {
  name: guid(storage.id, identity.id, roleIds.storageQueueDataContributor)
  scope: storage
  properties: {
    principalId: identity.properties.principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roleIds.storageQueueDataContributor)
  }
}

resource share 'Microsoft.Storage/storageAccounts/fileServices/shares@2023-05-01' = {
  parent: fileService
  name: shareName
  properties: {
    shareQuota: 5
    enabledProtocols: 'SMB'
  }
}

resource environment 'Microsoft.App/managedEnvironments@2024-03-01' = {
  name: '${namePrefix}-env-${suffix}'
  location: location
  properties: {
    appLogsConfiguration: {
      destination: 'log-analytics'
      logAnalyticsConfiguration: {
        customerId: logAnalytics.properties.customerId
        sharedKey: logAnalytics.listKeys().primarySharedKey
      }
    }
  }
}

/** Azure Files over SMB needs the account key; Container Apps does not support identity-based SMB mounts here. */
resource environmentStorage 'Microsoft.App/managedEnvironments/storages@2024-03-01' = {
  parent: environment
  name: envStorageName
  properties: {
    azureFile: {
      accountName: storage.name
      accountKey: storage.listKeys().keys[0].value
      shareName: share.name
      accessMode: 'ReadWrite'
    }
  }
}

var kvSecret = {
  webhook: { name: secretNames.webhook, keyVaultUrl: '${keyVault.properties.vaultUri}secrets/${secretNames.webhook}', identity: identity.id }
  decision: { name: secretNames.decision, keyVaultUrl: '${keyVault.properties.vaultUri}secrets/${secretNames.decision}', identity: identity.id }
  modelLow: { name: secretNames.modelLow, keyVaultUrl: '${keyVault.properties.vaultUri}secrets/${secretNames.modelLow}', identity: identity.id }
  modelHigh: { name: secretNames.modelHigh, keyVaultUrl: '${keyVault.properties.vaultUri}secrets/${secretNames.modelHigh}', identity: identity.id }
  vcs: { name: secretNames.vcs, keyVaultUrl: '${keyVault.properties.vaultUri}secrets/${secretNames.vcs}', identity: identity.id }
}

var adoEnv = vcsProvider == 'azure_devops'
  ? [
      { name: 'VCS_ORG_URL', value: vcsOrgUrl }
      { name: 'VCS_PROJECT', value: vcsProject }
      { name: 'VCS_REPOSITORY', value: vcsRepository }
    ]
  : []

resource gateway 'Microsoft.App/containerApps@2024-03-01' = if (deployApp) {
  name: '${namePrefix}-gateway'
  location: location
  identity: {
    type: 'UserAssigned'
    userAssignedIdentities: { '${identity.id}': {} }
  }
  dependsOn: [
    acrPull
    kvSecretsUser
    storageQueueDataContributor
  ]
  properties: {
    managedEnvironmentId: environment.id
    configuration: {
      activeRevisionsMode: 'Single'
      ingress: {
        external: true
        targetPort: 3000
        transport: 'http'
        allowInsecure: false
      }
      registries: [
        {
          server: acr.properties.loginServer
          identity: identity.id
        }
      ]
      secrets: [
        kvSecret.webhook
        kvSecret.decision
        kvSecret.modelLow
        kvSecret.modelHigh
        kvSecret.vcs
      ]
    }
    template: {
      terminationGracePeriodSeconds: 30
      containers: [
        {
          name: 'gateway'
          image: '${acr.properties.loginServer}/${gatewayImageTag}'
          resources: { cpu: json('1.0'), memory: '2Gi' }
          env: concat(
            [
              { name: 'NODE_ENV', value: 'production' }
              { name: 'PORT', value: '3000' }
              { name: 'LOG_LEVEL', value: 'info' }
              { name: 'SQLITE_DB_PATH', value: '/data/factory-memory.db' }
              { name: 'SQLITE_JOURNAL_MODE', value: 'DELETE' }
              { name: 'REPO_PATH', value: '/repos/target' }
              { name: 'REPO_URL', value: targetRepoUrl }
              { name: 'BASE_BRANCH', value: baseBranch }
              { name: 'VCS_PROVIDER', value: vcsProvider }
              { name: 'AGENT_RUNNER', value: agentRunner }
              { name: 'DECISION_PROVIDER', value: decisionProvider }
              { name: 'MODEL_LOW_PROVIDER', value: modelLowProvider }
              { name: 'MODEL_LOW_URL', value: modelLowUrl }
              { name: 'MODEL_LOW_MODEL', value: modelLowModel }
              { name: 'MODEL_HIGH_PROVIDER', value: modelHighProvider }
              { name: 'MODEL_HIGH_URL', value: modelHighUrl }
              { name: 'MODEL_HIGH_MODEL', value: modelHighModel }
              { name: 'AZURE_CLIENT_ID', value: identity.properties.clientId }
              { name: 'WEBHOOK_SECRET', secretRef: secretNames.webhook }
              { name: 'DECISION_API_KEY', secretRef: secretNames.decision }
              { name: 'MODEL_LOW_API_KEY', secretRef: secretNames.modelLow }
              { name: 'MODEL_HIGH_API_KEY', secretRef: secretNames.modelHigh }
              { name: 'VCS_TOKEN', secretRef: secretNames.vcs }
            ],
            empty(scaleQueueName) ? [] : [{ name: 'SCALE_QUEUE_ACCOUNT', value: storage.name }, { name: 'SCALE_QUEUE_NAME', value: scaleQueueName }],
            adoEnv
          )
          volumeMounts: [
            { volumeName: 'data', mountPath: '/data' }
            { volumeName: 'repos', mountPath: '/repos' }
          ]
          probes: [
            {
              type: 'Startup'
              httpGet: { path: '/healthz', port: 3000 }
              periodSeconds: 5
              failureThreshold: 30
            }
            {
              type: 'Liveness'
              httpGet: { path: '/healthz', port: 3000 }
              periodSeconds: 30
              failureThreshold: 3
            }
            {
              type: 'Readiness'
              httpGet: { path: '/readyz', port: 3000 }
              periodSeconds: 10
              failureThreshold: 3
            }
          ]
        }
      ]
      volumes: [
        {
          name: 'data'
          storageType: 'AzureFile'
          storageName: environmentStorage.name
          mountOptions: 'uid=1000,gid=1000,dir_mode=0750,file_mode=0640,nobrl'
        }
        {
          name: 'repos'
          storageType: 'EmptyDir'
        }
      ]
      scale: {
        minReplicas: minReplicas
        maxReplicas: maxReplicas
        rules: empty(scaleQueueName)
          ? []
          : [
              {
                name: 'scale-signal'
                /**
                 * Microsoft's own docs (azure/container-apps/managed-identity#use-managed-identity-for-scale-rules) use exactly
                 * these properties on azureQueue; the bicep type definitions for this API version have not caught up (BCP037
                 * warning, not an error).
                 */
                #disable-next-line BCP037
                azureQueue: {
                  accountName: storage.name
                  queueName: scaleQueueName
                  queueLength: 1
                  identity: identity.id
                }
              }
            ]
      }
    }
  }
}

output acrLoginServer string = acr.properties.loginServer
output acrName string = acr.name
output keyVaultName string = keyVault.name
output containerAppName string = '${namePrefix}-gateway'
output gatewayUrl string = deployApp ? 'https://${gateway!.properties.configuration.ingress.fqdn}' : ''
output managedIdentityClientId string = identity.properties.clientId
