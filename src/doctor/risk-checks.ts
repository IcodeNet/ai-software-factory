import { loadTaxonomy, TaxonomyLoadError } from '../risk/taxonomy';
import type { CheckResult } from './checks';

export interface RiskCheckSettings {
  RISK_TAXONOMY_PATH?: string;
  RISK_PROJECTS?: string;
  RISK_RETENTION_DAYS?: string;
}

export interface RiskCheckDeps {
  loadTaxonomy: (file: string) => unknown;
}

export const realRiskCheckDeps: RiskCheckDeps = { loadTaxonomy };

const PROJECT_PATTERN = /^[A-Za-z0-9._-]{1,100}$/;

function firstIssue(error: unknown): string {
  if (error instanceof TaxonomyLoadError) return error.issues[0] ?? 'invalid taxonomy';
  return error instanceof Error ? (error.message.split('\n')[0] ?? 'unreadable') : 'unreadable';
}

/** Silent while the workflow is off; once a taxonomy is set, the allow-list and retention must also make sense. */
export function checkRiskCapture(settings: RiskCheckSettings, deps: RiskCheckDeps): CheckResult[] {
  const file = settings.RISK_TAXONOMY_PATH?.trim();
  if (!file) return [];
  const results: CheckResult[] = [];
  try {
    deps.loadTaxonomy(file);
    results.push({ name: 'risk-taxonomy', ok: true, required: true, detail: file });
  } catch (error) {
    results.push({ name: 'risk-taxonomy', ok: false, required: true, detail: firstIssue(error) });
  }
  const projects = (settings.RISK_PROJECTS ?? '')
    .split(',')
    .map((project) => project.trim())
    .filter((project) => project.length > 0);
  const badProjects = projects.filter((project) => !PROJECT_PATTERN.test(project));
  if (badProjects.length > 0) results.push({ name: 'risk-projects', ok: false, required: true, detail: `${badProjects.length} name(s) are not plain project names` });
  else results.push({ name: 'risk-projects', ok: projects.length > 0, required: false, detail: projects.length > 0 ? projects.join(', ') : 'RISK_PROJECTS is empty, so every scan is refused' });
  const days = Number(settings.RISK_RETENTION_DAYS ?? '30');
  const retentionOk = Number.isInteger(days) && days > 0;
  results.push({ name: 'risk-retention', ok: retentionOk, required: true, detail: retentionOk ? `${days} day(s)` : 'RISK_RETENTION_DAYS must be a whole number of at least 1' });
  return results;
}
