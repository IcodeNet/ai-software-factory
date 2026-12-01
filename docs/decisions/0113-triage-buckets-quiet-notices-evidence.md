# 0113. Triage buckets, quiet notices, and evidence in every pull request

- **Status:** accepted
- **Date:** 2026-10-28

## Context

Three small gaps, each from the AI SRE ideas list:

1. Routing rules sent an event to a workflow or to `log-only`, but a log line did not say why. A person could not tell "noise" from "not routed yet".
2. The defect responder posted a notice for every diagnosis, however unsure. People stop reading a channel that speaks too often.
3. A pull request said that verification passed, but did not show it.

## Decision

1. A routing rule may name a `bucket`: `now`, `later` or `noise`. `route()` returns the bucket and the rule's `description` as the reason, and the dispatcher puts both in its trail and its log line. A rule without a bucket behaves as before.
2. `NOTIFY_QUIET` (default `false`): when on, the defect responder sends its notice only when the diagnosis confidence reaches `DEFECT_FIX_CONFIDENCE`, the same bar a fix must clear. The ticket comment is always written, and the run output records that the notice was held back.
3. The pull request body ends with "Checks that passed on this exact change (diff sha256 <first 12>)" and the last 15 lines of the check output that passed for the approved diff, masked with the same rules as event payloads. The hash is the one the push step checks (ADR 0108).

## Proved by running it

- `rules.test.ts`: bucket and reason returned, noise to `log-only` with its reason, an unknown bucket refused. `dispatcher.test.ts`: the trail carries the bucket and reason.
- `defect-responder.test.ts`: quiet and unsure sends nothing; quiet and sure still sends. Mutation check: forcing the notice on fails a test.
- `ticket-to-pr.test.ts`: the body holds the check output and hash, and a `token=` value in the output is masked.
- A copy of `scripts/sample-ticket.ts` through the real `wire()` with a stand-in PR opener: the body ended with the diff hash and `$ node check.js` / `check passed`.

## Also fixed

The Services panel's Start button passed the gateway the settings file the page uses, but the gateway then also loaded `factory.env` from its own folder. A stray `factory.env` in the repo (one line, `SCAN_ENABLED=true`) made the started gateway refuse to start. The page now sets `FACTORY_ENV_FILE` to the file it chose (`gatewayEnv` in `src/ui/services.ts`), so the gateway reads only that one. Proved: a unit test, and `npm run ui:check` passing 32 of 32 with the stray file still in place.
