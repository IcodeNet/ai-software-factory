# 0126. Factory as code: one versioned factory.json

- **Status:** proposed
- **Date:** 2026-12-03

## Context

Today the factory is set up through a flat list of environment settings in the shell or `.env` (ADR 0122). That list is good for one machine. It is poor for a team: there are more than 120 names, secrets sit beside ordinary choices, and nobody reviews a change to `.env`. Other software factory platforms keep one definition of what the factory runs (repositories, agents, review, automations, limits) in the repository and change it by pull request. We want the same: one reviewable, versioned file.

## Decision

1. **One file, `factory.json`.** JSON, not YAML, for the reasons in ADR 0022: no new parser, and no implicit typing. JSON has no comments, so `description` fields carry the explanation.
2. **`schemaVersion: 1` and a strict zod schema** (`factoryDefinitionSchema`). Unknown keys are refused, so a typo is an error and not a silent no-op. Ids reuse the lists the settings already use (runners, sources, reviewers, model providers, scan adapters), so the two cannot drift.
3. **Only what maps onto an existing setting.** Each field has exactly one setting it fills (see the table in [factory-definition.md](../architecture/factory-definition.md)). A field with no setting behind it is not added. `limits.protectedPaths` also turns on the `protected-paths` hook, because the paths do nothing without it.
4. **No secrets, ever.** There is no field for a key, token or webhook secret; model tiers take a provider, model and URL only. Any string the repo's redactor would mask (key shapes, `token=…`, bearer values, credentials in a URL, signed tokens, email addresses) is refused. Secrets stay in the shell or `.env`.
5. **Settings format.** `definitionToSettings` turns a definition into env-style strings in exactly the format `loadConfig` reads: lists joined with `,`, commands with `;`, booleans `true`/`false`. A command holding `;` or a list item holding `,` is refused so it cannot split.
6. **This change adds the schema, an example, the mapping, a JSON Schema export and `factory definition validate|schema` only.** The gateway does not read `factory.json` yet.
7. **Next, in a later change:** the gateway maps the definition onto the settings at startup. The shell and `.env` win on a clash, and `doctor` reports each clash, so a local override is always visible. `HOOKS_ENABLED` is the exception: the hooks from the definition and from `.env` are merged as a union, so a `.env` line can never silently drop the `protected-paths` hook that `limits.protectedPaths` turns on.

## Consequences

- A team can review what the factory runs in one diff, and CI can check it with `npm run factory -- definition validate`.
- Editors can complete and check the file from `npm run factory -- definition schema`.
- Two places can name the same setting once the gateway reads the file. The "shell and `.env` win, `doctor` reports it" rule must ship with that change.
- A new setting does not appear in the definition until someone adds a field and a row to the mapping. The test that every produced key is a known setting catches a renamed setting.
- Until the gateway reads it, a valid `factory.json` changes nothing at run time. The command and the docs say so.

## Where it lives in code

- `src/definition/schema.ts`: `factoryDefinitionSchema`.
- `src/definition/to-settings.ts`: `definitionToSettings`.
- `src/definition/load.ts`: reads one regular file of at most 64 KB.
- `src/cli/commands/definition.ts`: `definition validate` and `definition schema`.
- `examples/factory/factory.example.json`: an invented Acme Widgets definition.
