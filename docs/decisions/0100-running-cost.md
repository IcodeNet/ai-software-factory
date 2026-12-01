# 0100. Running cost: always on vs scale to zero

- **Status:** accepted
- **Date:** 2026-10-26

## Context
The gateway container defaults to `minReplicas: 1`, so the Azure deployment never scales to zero. Priced
against the real Azure Retail Prices API (region `uksouth`, USD, checked 26 Oct 2026): one always-on
container (1 vCPU, 2 GiB) costs about **$101/month** after the monthly free grant, plus the container
registry at about **$5/month**. Total: **roughly $106/month**, before small items (Log Analytics ingestion,
Key Vault operations, file storage), which add at most a few dollars.

That number is driven entirely by one design choice: keeping a replica running at all times so a queued
ticket is never lost mid-run.

## Decision
Let the gateway scale to zero between tickets, using a durable Azure Storage Queue as the signal a host
uses to decide whether to keep a replica alive:

- `JobQueue` (the in-process ticket runner) optionally takes a `QueuePort`. It sends one message to that
  queue the instant a ticket is accepted, and deletes it only once that ticket is fully finished (done,
  failed, or quarantined).
- Azure Container Apps watches that same queue with a KEDA `azure-queue` scale rule
  (`queueLength: 1`, authenticated with the container's own managed identity, no secrets involved). As long
  as one message sits on the queue, Container Apps keeps a replica running. Once the queue is empty and
  stays empty, it scales down to `minReplicas` (0).
- This is additive and off by default: `scaleQueueName` (bicep) / `SCALE_QUEUE_ACCOUNT` (the gateway's own
  env var) are both empty by default, which keeps today's always-on behaviour unchanged for anyone who has
  not opted in.
- The queue is written to even without Azure: a plain `InMemoryQueue` adapter is used in tests and local
  development.

## Why this, and not something simpler
A plainer alternative — just set `minReplicas: 0` and let Container Apps' default HTTP-traffic scale rule
decide — was rejected. That default rule only watches incoming HTTP requests. A ticket can run for several
minutes in the background after the triggering HTTP request has already been answered; if the container
scaled down mid-run, Container Apps would send `SIGTERM`, wait 30 seconds, then kill it, cutting the job
off. Nothing on disk is lost either way (`JobQueue` already writes every job to the SQLite ledger before
it starts, and rebuilds its queue from that file on restart), but an interrupted run wastes one of the
ticket's three attempts for no reason. The queue-backed signal avoids that: Container Apps only ever scales
down once the queue confirms there is truly nothing left to do.

## Consequence
With `scaleQueueName` set, the running cost for an idle factory drops to close to $0/month (within the free
grant), rising only while tickets are actually being worked on. The one-time real-Azure test for this (see
the deployment notes in `.notes/ASKS.md`, ask 139) used a short-lived resource group that was deleted
immediately after, so it added no ongoing cost.

## Where to look if this needs an update
- Current prices: `https://prices.azure.com/api/retail/prices` (filter by `serviceName`, `armRegionName`).
- The queue wiring: `src/ports/queue.ts`, `src/adapters/queue/`, `JobQueue.scaleSignal` in
  `src/gateway/job-queue.ts`, `scaleSignalFor` in `src/gateway/index.ts`.
- The scale rule: `infra/main.bicep`, the `scale.rules` block on the `gateway` container app.
