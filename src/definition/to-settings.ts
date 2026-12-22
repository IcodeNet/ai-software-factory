import type { FactoryDefinition } from './schema';

type Entry = [key: string, value: string | number | boolean | readonly string[] | undefined, separator?: ';'];

/** Strings in the exact format loadConfig reads: lists joined with `,`, commands with `;`, booleans `true`/`false`. */
function format(value: Exclude<Entry[1], undefined>, separator: ',' | ';'): string {
  if (Array.isArray(value)) return value.join(separator);
  return String(value);
}

/** Maps a checked definition onto env-style settings. Fields left out of the definition produce no key. */
export function definitionToSettings(def: FactoryDefinition): Record<string, string> {
  const { repository, intake, agents, review, models, automations, limits, scorers } = def;
  const protectedPaths = limits?.protectedPaths;
  const entries: Entry[] = [
    ['REPO_PATH', repository?.path],
    ['VERIFY_COMMANDS', repository?.verify, ';'],
    ['PREPARE_COMMANDS', repository?.prepare, ';'],
    ['DELIVERY_CHECK_COMMANDS', repository?.deliveryChecks, ';'],
    ['BASELINE_CHECK', repository?.baselineCheck],
    ['VCS_PROVIDER', repository?.codeHost],
    ['SOURCE_ADAPTERS', intake?.sources],
    ['TICKET_TEMPLATE_DIR', intake?.ticketTemplateDir],
    ['ROUTING_RULES_PATH', intake?.routingRulesPath],
    ['DEDUPE_WINDOW_MINUTES', intake?.dedupeWindowMinutes],
    ['AGENT_RUNNER', agents?.runner],
    ['AGENT_RUNNER_IMPLEMENT', agents?.implementRunner],
    ['AGENT_RUNNER_REPAIR', agents?.repairRunner],
    ['AGENT_RUNNER_REVIEW', agents?.reviewRunner],
    ['PERSONAS_DIR', agents?.personasDir],
    ['AGENT_RESOURCES', agents?.resources],
    ['AGENT_TIMEOUT_MS', agents?.timeoutMs],
    ['REVIEWER_ADAPTER', review?.adapter],
    ['REVIEW_PANEL', review?.panel],
    ['MODEL_LOW_PROVIDER', models?.low?.provider],
    ['MODEL_LOW_MODEL', models?.low?.model],
    ['MODEL_LOW_URL', models?.low?.url],
    ['MODEL_HIGH_PROVIDER', models?.high?.provider],
    ['MODEL_HIGH_MODEL', models?.high?.model],
    ['MODEL_HIGH_URL', models?.high?.url],
    ['SCAN_ENABLED', automations?.scans?.enabled],
    ['SCAN_ADAPTERS', automations?.scans?.adapters],
    ['SCAN_SCHEDULE', automations?.scans?.schedule],
    ['SCAN_DRY_RUN', automations?.scans?.dryRun],
    ['SCAN_MAX_TICKETS_PER_RUN', automations?.scans?.maxTicketsPerRun],
    ['SELF_IMPROVE_MODE', automations?.selfImprove],
    ['COST_LIMIT', limits?.cost?.limit],
    ['COST_LIMIT_PERIOD', limits?.cost?.period],
    ['COST_PRICING_PATH', limits?.cost?.pricingPath],
    ['CHANGE_RISK_MODE', limits?.changeRisk],
    ['HOOK_PROTECTED_PATHS', protectedPaths],
    // The paths only take effect with the hook on, so listing them turns it on.
    ['HOOKS_ENABLED', protectedPaths !== undefined && protectedPaths.length > 0 ? ['protected-paths'] : undefined],
    ['GATE_EXPIRY_HOURS', limits?.gateExpiryHours],
    ['SCORERS_ENABLED', scorers?.enabled],
    ['SCORERS_SAMPLE_RATE', scorers?.sampleRate],
    ['SCORERS_THRESHOLD', scorers?.threshold],
  ];
  const settings: Record<string, string> = {};
  for (const [key, value, separator] of entries) {
    if (value !== undefined) settings[key] = format(value, separator ?? ',');
  }
  return settings;
}
