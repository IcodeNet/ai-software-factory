import 'dotenv/config';
import { ConfigError, loadToolingConfig } from '../config/env';
import { runCommand } from '../lib/run-command';
import { loadTemplates } from '../templates/load';
import { checkDefectResponderPaths, realDefectResponderCheckDeps } from './defect-responder-checks';
import { checkPersonas, realPersonaCheckDeps } from './persona-checks';
import { checkRiskCapture, realRiskCheckDeps } from './risk-checks';
import { checkRoutingRules, realRoutingCheckDeps } from './routing-checks';
import { formatReport, hasFailure, probeSqliteFts5, realPathExists, runDoctor } from './checks';

/** Prints a plain report for operators and exits 1 when any required tool is missing. */
async function main(): Promise<void> {
  try {
    const config = loadToolingConfig(process.env);
    const results = await runDoctor(config, { runner: runCommand, sqliteProbe: probeSqliteFts5, pathExists: realPathExists, loadTemplates, cwd: process.cwd() });
    results.push(
      ...checkRoutingRules(process.env.ROUTING_RULES_PATH, realRoutingCheckDeps),
      ...checkPersonas({ PERSONAS_DIR: process.env.PERSONAS_DIR, PERSONAS_PROJECT_DIR: process.env.PERSONAS_PROJECT_DIR }, realPersonaCheckDeps),
      ...checkRiskCapture({ RISK_TAXONOMY_PATH: process.env.RISK_TAXONOMY_PATH, RISK_PROJECTS: process.env.RISK_PROJECTS, RISK_RETENTION_DAYS: process.env.RISK_RETENTION_DAYS }, realRiskCheckDeps),
      ...checkDefectResponderPaths({ RETRIEVAL_DOCS_DIR: process.env.RETRIEVAL_DOCS_DIR, OWNER_STATIC_MAP: process.env.OWNER_STATIC_MAP }, realDefectResponderCheckDeps),
    );
    process.stdout.write(`doctor: runner=${config.AGENT_RUNNER} vcs=${config.VCS_PROVIDER}\n${formatReport(results)}\n`);
    process.exitCode = hasFailure(results) ? 1 : 0;
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}

void main();
