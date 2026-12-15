# 0126. Factory as code: one versioned factory.json

- **Status:** accepted
- **Date:** 2026-12-03

## Context

Today the factory is set up through a flat list of environment settings in the shell or `.env` (ADR 0122). That list is good for one machine. It is poor for a team: there are more than 120 names, secrets sit beside ordinary choices, and nobody reviews a change to `.env`. Other software factory platforms keep one definition of what the factory runs (repositories, agents, review, automations, limits) in the repository and change it by pull request. We want the same: one reviewable, versioned file.

## Decision

1. **One file, `factory.json`.** JSON, not YAML, for the reasons in ADR 0022: no new parser, and no implicit typing. JSON has no comments, so `description` fields carry the explanation.
2. **`schemaVersion: 1` and a strict zod schema** (`factoryDefinitionSchema`). Unknown keys are refused, so a typo is an error and not a silent no-op. Ids reuse the lists the settings already use (runners, sources, reviewers, model providers, scan adapters), so the two cannot drift.
3. **Only what maps onto an existing setting.** Each field has exactly one setting it fills (see the table in [factory-definition.md](../architecture/factory-definition.md)). A field with no setting behind it is not added. `limits.protectedPaths` also turns on the `protected-paths` hook, because the paths do nothing without it.
4. **No secrets, ever.** There is no field for a key, token or webhook secret; model tiers take a provider, model and URL only. Any string the repo's redactor would mask (key shapes, `token=…`, bearer values, credentials in a URL, signed tokens, email addresses) is refused. Secrets stay in the shell or `.env`.
5. **Settings format.** `definitionToSettings` turns a definition into env-style strings in exactly the format `loadConfig` reads: lists joined with `,`, commands with `;`, booleans `true`/`false`. A command holding `;` or a list item holding `,` is refused so it cannot split.
6. **First change: the schema, an example, the mapping, a JSON Schema export and `factory definition validate|schema`.**
7. **Second change:** the gateway maps the definition onto the settings at startup. The shell and `.env` win on a clash, and `doctor` reports each clash, so a local override is always visible. `HOOKS_ENABLED` is the exception: the hooks from the definition and from `.env` are merged as a union, so a `.env` line can never silently drop the `protected-paths` hook that `limits.protectedPaths` turns on.

## Implementation notes (second change)

- **Off by default.** The setting `FACTORY_DEFINITION` names the file. A relative path is resolved from a folder that depends on the command. `npm start` and `npm run dev` use the factory's package folder (the one holding `package.json`), because `npm` moves there before it runs the script. `npm run factory -- …` (including `npm run factory -- ui`) uses the folder you typed the command in, which `npm` passes on as `INIT_CWD`. `npm run ui` runs `npm run factory -- ui` inside a second `npm run`, which sets `INIT_CWD` to the package folder again, so it also uses the package folder. When in doubt, give an absolute path. The console hands the gateway it starts the absolute path. Blank means no definition, and then the merged settings are the same object as before, so nothing changes (a test checks `loadConfig` output is identical).
- **Order:** shell, then `.env`, then `factory.json`, then code defaults. `mergeDefinitionSettings` in `src/definition/apply.ts` is the one pure merge; `layerDefinition` reads the file and calls it.
- **Blank means unset.** A blank shell or `.env` value does not count as set, the same as `optionalText` in `env.ts`, so the blank lines copied from `.env.example` let the definition fill them. `none` is a real value and wins (for `COST_PRICING_PATH` it turns cost tracking off).
- **Invalid file stops startup** with every problem listed as `FACTORY_DEFINITION (<absolute path>): <field path>: <reason>`, the same style as bad settings. The other settings are checked after the file is fixed. The Fix for a missing file unsets the setting; for an invalid file it is `definition validate --file <path>`.
- **One merge everywhere.** The gateway, `config show`, `config check`, `doctor` and the console all use `layerDefinition` (the CLI through `settingsLayers` in `src/cli/env-file.ts`; the console's gateway start through `gatewayEnv` in `src/ui/services.ts`, which checks the merged settings but passes the gateway only the shell and `.env` values plus the absolute `FACTORY_DEFINITION`, so the gateway layers the file once), so `config show` prints what the gateway uses (ADR 0122). `config show` marks such values `definition` in the FROM column (`file+definition` or `shell+definition` when the definition adds a hook to a local `HOOKS_ENABLED`).
- **Clashes are notes, not failures.** `config check` and `doctor` print a `NOTE` line for each key the shell or `.env` sets over the definition, with a Fix that removes the local value. The note names the definition file by its real name, since `FACTORY_DEFINITION` can name any file. An invalid definition is a `FAIL`.
- **Startup log** `factory definition loaded` carries the definition name and the counts of settings applied and overridden, never a value. `HOOKS_ENABLED` counts as applied only when the definition adds a hook.
- **Console:** Setup → All settings marks each value with where it comes from (shell, settings file, definition or default), by the same merge as `config show`. When `FACTORY_DEFINITION` is set, a read-only panel shows the definition's name, description, absolute path, whether it is valid (each problem with its `definition validate` Fix), the settings it names and which of them the shell or `.env` wins. Changing a value that came from the definition warns that saving writes the settings file (`.env`, or the file `FACTORY_ENV_FILE` names), which then wins over the definition file, except for `HOOKS_ENABLED`, whose two lists are combined; changing one the shell sets warns that saving has no effect while the shell sets it. A variable the shell exports empty counts too: it hides the settings file even though the value shown comes from the definition or the default, so `/api/settings` marks it `shellSet` (never its value) and `config show` adds a note. The panel shows no setting values; the definition's description is free text you write, so keep secrets out of it.

## Consequences

- A team can review what the factory runs in one diff, and CI can check it with `npm run factory -- definition validate`.
- Editors can complete and check the file from `npm run factory -- definition schema`.
- Two places can name the same setting once the gateway reads the file. The "shell and `.env` win, `doctor` reports it" rule must ship with that change.
- A new setting does not appear in the definition until someone adds a field and a row to the mapping. The test that every produced key is a known setting catches a renamed setting.
- A valid `factory.json` changes nothing at run time until `FACTORY_DEFINITION` names it.

## Where it lives in code

- `src/definition/schema.ts`: `factoryDefinitionSchema`.
- `src/definition/to-settings.ts`: `definitionToSettings`.
- `src/definition/load.ts`: reads one regular file of at most 64 KB.
- `src/definition/apply.ts`: `mergeDefinitionSettings` and `layerDefinition`; used by `src/gateway/index.ts` and `src/cli/env-file.ts`.
- `src/cli/commands/definition.ts`: `definition validate` and `definition schema`.
- `examples/factory/factory.example.json`: an invented Acme Widgets definition.
