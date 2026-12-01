using './main.bicep'

param namePrefix = 'aifactory'
param deployApp = true
param gatewayImageTag = 'gateway:replace-with-git-sha'
param minReplicas = 1
param maxReplicas = 1
param vcsProvider = 'github'
param agentRunner = 'codex'
param decisionProvider = 'keyword'
param modelLowUrl = 'https://replace-with-your-openai-compatible-endpoint/v1'
param modelHighUrl = 'https://replace-with-your-openai-compatible-endpoint/v1'
param targetRepoUrl = 'https://github.com/your-org/your-repo.git'
param baseBranch = 'main'
param ciPrincipalId = ''
