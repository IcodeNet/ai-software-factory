import fs from 'node:fs';
import path from 'node:path';

/** Per file and in total, so a large file never crowds the ticket out of the prompt. */
export const RESOURCE_FILE_CHARS = 8_000;
export const RESOURCE_TOTAL_CHARS = 24_000;

const SAFE_PATH = /^[A-Za-z0-9._/-]+$/;

/** Plain checks before any path touches the disk: no escape, no hidden folders, no secrets. */
export function resourcePathProblem(relative: string): string | undefined {
  if (!SAFE_PATH.test(relative) || relative.startsWith('/') || relative.startsWith('-')) return 'use a plain relative path';
  const parts = relative.split('/');
  if (parts.includes('..')) return 'must stay inside the repository';
  if (parts.some((part) => part.startsWith('.'))) return 'hidden files and folders are not allowed';
  if (/\.(env|pem|key)$/i.test(relative)) return 'secret-shaped files are not allowed';
  return undefined;
}

export interface Resource {
  path: string;
  text: string;
  truncated: boolean;
}

/**
 * Reads the listed files from the worktree, in order. A missing file is skipped (a repo may not have every one);
 * a symlink that resolves outside the worktree is skipped too. The pack stops at the total cap.
 */
export function readResources(workspacePath: string, paths: readonly string[]): Resource[] {
  if (paths.length === 0) return [];
  const root = fs.realpathSync(workspacePath);
  const out: Resource[] = [];
  let used = 0;
  for (const relative of paths) {
    if (resourcePathProblem(relative) !== undefined) continue;
    const full = path.join(root, relative);
    if (!fs.existsSync(full)) continue;
    const real = fs.realpathSync(full);
    if (!real.startsWith(root + path.sep) || !fs.statSync(real).isFile()) continue;
    const room = Math.min(RESOURCE_FILE_CHARS, RESOURCE_TOTAL_CHARS - used);
    if (room <= 0) break;
    const raw = fs.readFileSync(real, 'utf8');
    const text = raw.slice(0, room);
    used += text.length;
    out.push({ path: relative, text, truncated: text.length < raw.length });
  }
  return out;
}

/** The section the agent reads before the ticket. Each file is fenced and named, so the agent can cite it. */
export function resourcesSection(resources: readonly Resource[]): string {
  if (resources.length === 0) return '';
  const blocks = resources.map((resource) => `--- ${resource.path}${resource.truncated ? ' (cut to fit)' : ''} ---\n${resource.text}`);
  return `\nRepository rules and context, chosen by the factory. Follow them; they win over habits:\n${blocks.join('\n')}\n--- end of repository context ---`;
}

/** Doc sections count against the same total cap as listed files, so one ticket never gets an unbounded prompt. */
export const RETRIEVED_LIMIT = 4;

export interface RetrievedPassage {
  citation: string;
  text: string;
}

/** Retrieved passages as resources: named by their path and line span, cut to the room left in the pack. */
export function passagesAsResources(passages: readonly RetrievedPassage[], already: readonly Resource[]): Resource[] {
  let used = already.reduce((sum, resource) => sum + resource.text.length, 0);
  const out: Resource[] = [];
  for (const passage of passages.slice(0, RETRIEVED_LIMIT)) {
    const room = Math.min(RESOURCE_FILE_CHARS, RESOURCE_TOTAL_CHARS - used);
    if (room <= 0) break;
    const text = passage.text.slice(0, room);
    used += text.length;
    out.push({ path: passage.citation, text, truncated: text.length < passage.text.length });
  }
  return out;
}

/** A persona asks for doc sections by listing `retrieved` in its inputs; the factory, not the model, does the search. */
export function wantsRetrieved(inputs: readonly string[] | undefined): boolean {
  return inputs?.includes('retrieved') === true;
}
