import { loadRoutingRules, RoutingRulesError } from '../router/rules';
import type { CheckResult } from './checks';

export interface RoutingCheckDeps {
  loadRules: (file: string) => unknown;
}

export const realRoutingCheckDeps: RoutingCheckDeps = { loadRules: loadRoutingRules };

/** The gateway refuses to start on a bad rules file, so the doctor reports every problem first. Unset is valid. */
export function checkRoutingRules(file: string | undefined, deps: RoutingCheckDeps): CheckResult[] {
  if (file === undefined) return [];
  try {
    deps.loadRules(file);
    return [{ name: 'routing-rules', ok: true, required: true, detail: file }];
  } catch (error) {
    const detail = error instanceof RoutingRulesError ? `${file}: ${error.issues.join('; ')}` : `${file}: ${error instanceof Error ? error.message : 'unreadable'}`;
    return [{ name: 'routing-rules', ok: false, required: true, detail }];
  }
}
