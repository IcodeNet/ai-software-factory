# 0024. Routing rules as a JSON file

- **Status:** accepted
- **Date:** 2026-10-22

## Context

ADR 0011 chose ordered rules with first-match-wins and a closing default. Users must supply the rules, so a typo must fail loudly, not route events to nowhere.

## Decision

1. Rules live in one JSON file named by `ROUTING_RULES_PATH`. JSON, not YAML, for the reasons in ADR 0022: no new parser, no implicit typing. `description` fields stand in for comments.
2. zod checks the file: `version: 1`, 1 to 200 rules, strict keys, unique ids, and a last rule with `default: true` and an empty `match`. Workflow names are checked against the workflow catalog when the gateway starts.
3. Match keys: `kinds`, `sources`, `minSeverity`, `environment`, `service`, `labels`. All listed keys must match. `labels` needs every listed label.
4. `log-only` is a reserved workflow name: log the event and stop.
5. With no file set, built-in rules send tickets to `ticket-to-pr` and log the rest. That is today's behaviour.
6. A bad file throws `RoutingRulesError` with one line per problem. The gateway refuses to start; the doctor shows the same lines.

## Consequences

- Rule order is behaviour, so a rules change needs review like code.
- Only regular files up to 64 KB are read; a link is refused.
- A rule can never match on vendor fields, only on the neutral event and its labels.

## Where it lives in code

- `src/router/rules.ts`, `src/doctor/routing-checks.ts`
