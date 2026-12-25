# Factory definition (`factory.json`)

One versioned JSON file that says what the factory runs: the repository and its checks, intake, agents, review, models, automations and limits. A team keeps it in the repository and changes it by pull request. See [ADR 0126](../decisions/0126-factory-definition.md).

## Using it

Set `FACTORY_DEFINITION=factory.json` in the shell or `.env`. A relative path is resolved from a folder that depends on the command. `npm start` and `npm run dev` use the factory's package folder (the one holding `package.json`), because `npm` moves there before it runs the script. `npm run factory -- …` (including `npm run factory -- ui`) uses the folder you typed the command in, which `npm` passes on as `INIT_CWD`. `npm run ui` runs `npm run factory -- ui` inside a second `npm run`, which sets `INIT_CWD` to the package folder again, so it also uses the package folder. When in doubt, give an absolute path. The console hands the gateway it starts the absolute path. Blank, the default, means the gateway reads no definition. When it is set, the gateway reads the file at startup and fills the settings from it before checking them. An invalid file stops the gateway with every problem listed as `FACTORY_DEFINITION (/absolute/path/factory.json): <field path>: <reason>`. The other settings are checked only after the file is fixed, so their errors show on the next start. `config check` checks both at once.

| Order (first wins) | Source |
| --- | --- |
| 1 | the shell |
| 2 | `.env` (or `FACTORY_ENV_FILE`) |
| 3 | `factory.json` named by `FACTORY_DEFINITION` |
| 4 | the code defaults in `src/config/env.ts` |

- A blank value in the shell or `.env` counts as not set, so the definition fills it. `none` is a value and wins.
- `HOOKS_ENABLED` is the exception: the hooks from the definition and from the shell or `.env` are merged, so a local line cannot drop the `protected-paths` hook that `limits.protectedPaths` turns on.
- `npm run factory -- config show` prints `definition` in the FROM column for each value taken from the file. The console's Setup → All settings shows the same source under each setting, and a read-only Factory definition box (name, path, valid or not, the settings it fills and which ones the shell or `.env` overrides). `config check` and `doctor` print a `NOTE` for each setting the shell or `.env` sets over the file, with a Fix line; it is not a failure. A variable the shell sets to an empty value still hides the settings file (`.env`, or the file `FACTORY_ENV_FILE` names) even when the definition fills it, so `config show` adds a note for it and the console warns that saving has no effect.
- The startup log line `factory definition loaded` gives the definition name and how many settings it applied and how many the shell or `.env` overrode. Values are never logged.

## Rules

- `schemaVersion` must be `1`, and `name` a plain id (1 to 100 letters, digits, `.`, `-`, `_`). Everything else is optional.
- Unknown keys are refused.
- No secrets. There is no field for a key or token, and any value that looks like one (or like an email address, or a URL with a user and password) is refused. Secrets stay in the shell or `.env`. The check uses the shared masking rules ([ADR 0021](../decisions/0021-run-events-and-live-stream.md), item 7). **Upgrade note:** since those rules took in prefixed setting names and more token shapes, some values that passed before are now refused. Examples are `deploy_token: kept-in-vault`, a `TRACKER_PAT=` text, a long `sk-` value, and a run of exactly 52 lower-case letters and digits 2 to 7. Run `npm run factory -- definition validate` after upgrading, and reword any value it names.
- JSON has no comments, so use the `description` field.
- The file must be a regular file of at most 64 KB.

Start from [`examples/factory/factory.example.json`](../../examples/factory/factory.example.json).

## Commands

```sh
npm run factory -- definition validate                 # checks ./factory.json; exit 0 ok, 1 problems
npm run factory -- definition validate --file acme.json
npm run factory -- definition schema > factory.schema.json
```

`npm run factory -- improve propose` reads repeated failures and proposes changes to this file, checked by the same schema; with `--open-pr` it opens a pull request that changes only this file ([ADR 0135](../decisions/0135-improvement-proposals-against-the-definition.md)).

Each problem names the field path, such as `agents.runner`. `definition schema` prints the JSON Schema for editors and review tools; it carries the shape and the allowed ids, while the secret and separator checks run only in `validate`.

## Fields and the settings they fill

| Field | Setting | Format |
| --- | --- | --- |
| `repository.path` | `REPO_PATH` | text |
| `repository.verify` | `VERIFY_COMMANDS` | list of commands, joined with `;` |
| `repository.prepare` | `PREPARE_COMMANDS` | list of commands, joined with `;` |
| `repository.deliveryChecks` | `DELIVERY_CHECK_COMMANDS` | list of commands, joined with `;` |
| `repository.baselineCheck` | `BASELINE_CHECK` | `true` / `false` |
| `repository.codeHost` | `VCS_PROVIDER` | `none`, `github`, `azure_devops` |
| `intake.sources` | `SOURCE_ADAPTERS` | list of source ids, joined with `,` |
| `intake.ticketTemplateDir` | `TICKET_TEMPLATE_DIR` | path |
| `intake.routingRulesPath` | `ROUTING_RULES_PATH` | path |
| `intake.dedupeWindowMinutes` | `DEDUPE_WINDOW_MINUTES` | whole number |
| `agents.runner` | `AGENT_RUNNER` | runner id |
| `agents.implementRunner` | `AGENT_RUNNER_IMPLEMENT` | runner id |
| `agents.repairRunner` | `AGENT_RUNNER_REPAIR` | runner id |
| `agents.reviewRunner` | `AGENT_RUNNER_REVIEW` | runner id |
| `agents.personasDir` | `PERSONAS_DIR` | path |
| `agents.resources` | `AGENT_RESOURCES` | list of repo paths, joined with `,` |
| `agents.timeoutMs` | `AGENT_TIMEOUT_MS` | whole number |
| `review.adapter` | `REVIEWER_ADAPTER` | reviewer id |
| `review.panel` | `REVIEW_PANEL` | list of reviewer personas, joined with `,` |
| `models.low.provider`, `.model`, `.url` | `MODEL_LOW_PROVIDER`, `MODEL_LOW_MODEL`, `MODEL_LOW_URL` | id, text, URL |
| `models.high.provider`, `.model`, `.url` | `MODEL_HIGH_PROVIDER`, `MODEL_HIGH_MODEL`, `MODEL_HIGH_URL` | id, text, URL |
| `automations.scans.enabled` | `SCAN_ENABLED` | `true` / `false` |
| `automations.scans.adapters` | `SCAN_ADAPTERS` | list of scanner ids, joined with `,` |
| `automations.scans.schedule` | `SCAN_SCHEDULE` | `testing=weekly,security=daily` |
| `automations.scans.dryRun` | `SCAN_DRY_RUN` | `true` / `false` |
| `automations.scans.maxTicketsPerRun` | `SCAN_MAX_TICKETS_PER_RUN` | 1 to 50 |
| `automations.selfImprove` | `SELF_IMPROVE_MODE` | `draft`, `auto` |
| `limits.cost.limit` | `COST_LIMIT` | 0.01 or more, at most two decimals |
| `limits.cost.period` | `COST_LIMIT_PERIOD` | `day`, `week`, `month` |
| `limits.cost.pricingPath` | `COST_PRICING_PATH` | path, or `none` |
| `limits.changeRisk` | `CHANGE_RISK_MODE` | `off`, `note`, `hold` |
| `limits.protectedPaths` | `HOOK_PROTECTED_PATHS`, and `HOOKS_ENABLED=protected-paths` when the list is not empty | list of `dir/**` or plain paths |
| `limits.gateExpiryHours` | `GATE_EXPIRY_HOURS` | whole number |
| `scorers.enabled` | `SCORERS_ENABLED` | list of `verify-first-try`, `review-rejections`, `attempts-used`, `change-size`; no repeats ([ADR 0138](../decisions/0138-run-level-scorers.md)) |
| `scorers.sampleRate` | `SCORERS_SAMPLE_RATE` | 0 to 1: the share of finished runs graded |
| `scorers.threshold` | `SCORERS_THRESHOLD` | 0 to 1: a run passes a check at or above it |

Model keys, webhook secrets and tokens have no field on purpose.

### `workflows`: the plan stage of ticket-to-pr

This section fills no setting. The gateway reads it into the ticket-to-pr runtime ([ADR 0130](../decisions/0130-stages-as-data.md)). It switches on one optional stage, `plan`: before any code is written, a planner agent writes a work plan (a list of steps, each with the files it touches, and the risks), and the run waits at a human gate until a person approves it.

| Field | Range | Default | Meaning |
| --- | --- | --- | --- |
| `workflows.ticketToPr.plan.enabled` | boolean | `false` | Runs the plan stage for new webhook tickets. |
| `workflows.ticketToPr.plan.maxAttempts` | 1 to 3 | 1 | Planner runs per round. An answer that is not a valid work plan, or a failed agent run, uses one. |
| `workflows.ticketToPr.plan.maxRevisions` | 0 to 2 | 1 | How many times a person may reject a plan with a reason and get a new one. Each costs a planner run. `maxAttempts × (maxRevisions + 1)` must be 6 or less. |
| `workflows.ticketToPr.plan.gate.expiryHours` | 1 to 168 (one week) | `GATE_EXPIRY_HOURS` | Hours until the plan gate expires. |

The whole section, with every key; unknown keys are refused, and so is a section where `maxAttempts × (maxRevisions + 1)` is more than 6:

```json
{
  "workflows": {
    "ticketToPr": {
      "plan": {
        "enabled": true,
        "maxAttempts": 1,
        "maxRevisions": 1,
        "gate": { "expiryHours": 48 }
      }
    }
  }
}
```

A walkthrough for switching it on is in [Plan review](../guide/plan-review.md).

Only webhook tickets plan. Scan tickets, defect fixes, resumed runs and catalogue-routed events never do. With the stage on, the gateway refuses to start unless `GATE_APPROVE_TOKEN` is set (or no one could approve a plan) and the job ledger is on (`JOB_LEDGER_ENABLED=true`, or a confirmed plan could be lost in a restart). Each refusal ends with a Fix line. A reject with a reason asks for a new plan while change requests are left; after that, a reject ends the run and a person takes the ticket on. An unanswered gate expires (checked every 15 minutes) and ends the run.

With it on, a person approves the plan, or edits it and confirms, through the gate routes ([human gates](human-gates.md)). The confirm queues a resume job (ledger key `plan-resume:<gate id>`) that carries the ticket on from the coding step to a pull request. While a ticket's plan waits or its resume job has not finished, the same ticket sent again is answered `already_queued` and dropped.

## In code

- `src/definition/schema.ts`: `factoryDefinitionSchema`. Ids come from the same lists the settings use.
- `src/definition/to-settings.ts`: `definitionToSettings`, the mapping above. A test feeds the example's output through `loadConfig`.
- `src/definition/load.ts`: `loadDefinition` and `parseDefinition`.
- `src/definition/apply.ts`: `mergeDefinitionSettings`, the one merge the gateway, the CLI and the console use, and `layerDefinition`, which reads `FACTORY_DEFINITION`.
- `src/definition/plan-section.ts`: `planStageFrom`, which reads the `workflows` section, and `planStageStartupProblems`, the two startup checks above.
- `src/cli/commands/definition.ts`: the two commands.
