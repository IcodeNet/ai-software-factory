import fs from 'node:fs';
import { loadStaticOwnerMap } from '../owner/resolvers';
import type { CheckResult, DoctorDeps } from './checks';

export interface DefectResponderPaths {
  RETRIEVAL_DOCS_DIR?: string;
  OWNER_STATIC_MAP?: string;
}

export interface DefectResponderCheckDeps extends Pick<DoctorDeps, 'pathExists'> {
  loadStaticMap: (file: string) => unknown;
}

export const realDefectResponderCheckDeps: DefectResponderCheckDeps = { pathExists: (target) => fs.existsSync(target), loadStaticMap: loadStaticOwnerMap };

/** Only settings that are set are checked; an unset folder or map is a valid choice, not a failure. */
export function checkDefectResponderPaths(config: DefectResponderPaths, deps: DefectResponderCheckDeps): CheckResult[] {
  const results: CheckResult[] = [];
  const docs = config.RETRIEVAL_DOCS_DIR;
  if (docs !== undefined) {
    const ok = deps.pathExists(docs);
    results.push({ name: 'retrieval-docs', ok, required: true, detail: ok ? docs : `${docs} does not exist` });
  }
  const map = config.OWNER_STATIC_MAP;
  if (map !== undefined) {
    try {
      deps.loadStaticMap(map);
      results.push({ name: 'owner-static-map', ok: true, required: true, detail: map });
    } catch (error) {
      results.push({ name: 'owner-static-map', ok: false, required: true, detail: `${map}: ${error instanceof Error ? error.message.split('\n')[0] : 'unreadable'}` });
    }
  }
  return results;
}
