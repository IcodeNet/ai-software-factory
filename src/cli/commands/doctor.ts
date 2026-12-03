import { ConfigError, loadToolingConfig } from '../../config/env';
import { formatReport, hasFailure, probeSqliteFts5, realPathExists, runDoctor, type CheckResult, type DoctorDeps } from '../../doctor/checks';
import { checkDefectResponderPaths, realDefectResponderCheckDeps, type DefectResponderCheckDeps } from '../../doctor/defect-responder-checks';
import { checkPipelineCommands } from '../../doctor/pipeline-checks';
import { checkPersonas, realPersonaCheckDeps, type PersonaCheckDeps } from '../../doctor/persona-checks';
import { checkScans, realScanCheckDeps, type ScanCheckDeps } from '../../doctor/scan-checks';
import { checkRiskCapture, realRiskCheckDeps, type RiskCheckDeps } from '../../doctor/risk-checks';
import { checkRoutingRules, realRoutingCheckDeps, type RoutingCheckDeps } from '../../doctor/routing-checks';
import { runCommand } from '../../lib/run-command';
import { loadTemplates } from '../../templates/load';
import { definitionFindings } from '../definition-findings';
import { readEnvFile, settingsLayers } from '../env-file';
import { placeProblems } from './config-check';
import { setFix, unsetFix } from '../fixes';
import type { CliContext, CommandResult, Problem } from '../types';

export interface DoctorCommandDeps {
  tools: Omit<DoctorDeps, 'cwd'>;
  routing: RoutingCheckDeps;
  personas: PersonaCheckDeps;
  risk: RiskCheckDeps;
  scan: ScanCheckDeps;
  defect: DefectResponderCheckDeps;
}

export const realDoctorCommandDeps: DoctorCommandDeps = {
  tools: { runner: runCommand, sqliteProbe: probeSqliteFts5, pathExists: realPathExists, loadTemplates },
  routing: realRoutingCheckDeps,
  personas: realPersonaCheckDeps,
  risk: realRiskCheckDeps,
  scan: realScanCheckDeps,
  defect: realDefectResponderCheckDeps,
};

export interface DoctorData {
  envFile: { path: string; exists: boolean };
  runner?: string;
  vcs?: string;
  checks: CheckResult[];
  report: string;
}

/** One pasteable next step per check name; a tool check points at the setting that picks another binary. */
const FIXES: Record<string, string> = {
  git: 'install git, then run: git --version',
  'sqlite-fts5': 'npm rebuild better-sqlite3   # see docs/runbooks/node-native-module-rebuild.md',
  'runner:scripted': setFix('AGENT_RUNNER_SCRIPT_DIR', './path/to/attempts'),
  'ticket-templates': unsetFix('TICKET_TEMPLATE_DIR'),
  'routing-rules': unsetFix('ROUTING_RULES_PATH'),
  personas: setFix('PERSONAS_DIR', './personas'),
  'risk-taxonomy': setFix('RISK_TAXONOMY_PATH', './examples/risk/taxonomy.json'),
  'risk-projects': setFix('RISK_PROJECTS', 'default'),
  'risk-retention': setFix('RISK_RETENTION_DAYS', '30'),
  'scan-schedule': setFix('SCAN_SCHEDULE', 'testing=weekly'),
  'scan-adapters': setFix('SCAN_ADAPTERS', 'command'),
  'scan-command': setFix('SCAN_COMMAND', 'node scripts/my-scan.js'),
  'scan-ticket-project': setFix('SCAN_TICKET_PROJECT', 'MY-PROJECT'),
  'scan-ticket-adapter': setFix('TICKET_ADAPTER', 'github-issues'),
  'prepare-commands': setFix('PREPARE_COMMANDS', 'npm ci'),
  'delivery-check': setFix('DELIVERY_CHECK_COMMANDS', 'npm audit'),
  'verify-commands': setFix('VERIFY_COMMANDS', 'npm test'),
  'review-panel': setFix('PERSONAS_DIR', './personas'),
  repository: `${setFix('REPO_PATH', '/full/path/to/your/clone')}   # or let the factory clone it: ${setFix('REPO_URL', 'https://github.com/you/your-repo.git')}`,
  'retrieval-docs': unsetFix('RETRIEVAL_DOCS_DIR'),
  'owner-static-map': unsetFix('OWNER_STATIC_MAP'),
};

function fixFor(name: string): string {
  const known = FIXES[name];
  if (known !== undefined) return known;
  if (name.startsWith('runner:implement:') || name.startsWith('runner:repair:') || name.startsWith('runner:review:')) return `install that runner, or ${setFix(`AGENT_RUNNER_${name.split(':')[1]?.toUpperCase()}`, 'codex')}`;
  if (name.startsWith('runner:')) return `install the runner, or ${setFix('AGENT_RUNNER_BIN', '/path/to/binary')}, or ${setFix('AGENT_RUNNER', 'scripted')}`;
  if (name.startsWith('vcs:')) return `install the VCS CLI, or ${setFix('VCS_PROVIDER', 'none')}`;
  return 'npm run factory -- config check';
}

export async function doctorCommand(context: CliContext, deps: DoctorCommandDeps = realDoctorCommandDeps): Promise<CommandResult<DoctorData>> {
  const file = readEnvFile(context.envFile);
  const layer = settingsLayers(context.envFile, context.env, context.cwd);
  const env = layer.env;
  const definition = definitionFindings(layer, context.env);
  const envFile = { path: file.path, exists: file.exists };
  let config;
  try {
    config = loadToolingConfig(env);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    const problems = error.issues.map((issue): Problem => ({ message: issue, fix: 'npm run factory -- config check' }));
    return { command: 'doctor', exitCode: 1, data: { envFile, checks: [], report: '' }, problems: [...definition.problems, ...problems], notes: definition.notes };
  }
  const checks = await runDoctor(config, { ...deps.tools, cwd: context.cwd });
  checks.push(
    ...checkRoutingRules(env.ROUTING_RULES_PATH, deps.routing),
    ...checkPersonas({ PERSONAS_DIR: env.PERSONAS_DIR, PERSONAS_PROJECT_DIR: env.PERSONAS_PROJECT_DIR }, deps.personas),
    ...checkRiskCapture({ RISK_TAXONOMY_PATH: env.RISK_TAXONOMY_PATH, RISK_PROJECTS: env.RISK_PROJECTS, RISK_RETENTION_DAYS: env.RISK_RETENTION_DAYS }, deps.risk),
    ...(await checkPipelineCommands({ PREPARE_COMMANDS: env.PREPARE_COMMANDS, DELIVERY_CHECK_COMMANDS: env.DELIVERY_CHECK_COMMANDS, VERIFY_COMMANDS: env.VERIFY_COMMANDS ?? 'npm test;npm run build', REVIEWER_ADAPTER: env.REVIEWER_ADAPTER, PERSONAS_DIR: env.PERSONAS_DIR }, { runner: deps.tools.runner, cwd: context.cwd })),
    ...checkScans({ SCAN_ENABLED: env.SCAN_ENABLED, SCAN_ADAPTERS: env.SCAN_ADAPTERS, SCAN_COMMAND: env.SCAN_COMMAND, SCAN_SCHEDULE: env.SCAN_SCHEDULE, SCAN_DRY_RUN: env.SCAN_DRY_RUN, SCAN_TICKET_PROJECT: env.SCAN_TICKET_PROJECT, TICKET_ADAPTER: env.TICKET_ADAPTER, PATH: env.PATH }, deps.scan),
    ...checkDefectResponderPaths({ RETRIEVAL_DOCS_DIR: env.RETRIEVAL_DOCS_DIR, OWNER_STATIC_MAP: env.OWNER_STATIC_MAP }, deps.defect),
  );
  const problems = [...definition.problems, ...placeProblems(file.path, context.cwd), ...checks.filter((check) => check.required && !check.ok).map((check): Problem => ({ message: `${check.name}: ${check.detail}`, fix: fixFor(check.name) }))];
  return {
    command: 'doctor',
    exitCode: hasFailure(checks) || definition.problems.length > 0 ? 1 : 0,
    data: { envFile, runner: config.AGENT_RUNNER, vcs: config.VCS_PROVIDER, checks, report: formatReport(checks) },
    problems,
    notes: definition.notes,
  };
}
