import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { OWNER_RESOLVER_IDS } from '../config/env';
import type { CommandRunner } from '../lib/run-command';
import type { OwnerPort, OwnerSuggestion } from '../ports/owner';
import type { RedactedWorkEvent } from '../ports/work-event';
import { CODEOWNERS_LOCATIONS, ownersFor, parseCodeowners, patternToRegex, type ParsedCodeowners } from './codeowners';

export { OWNER_RESOLVER_IDS };
export type OwnerResolverId = (typeof OWNER_RESOLVER_IDS)[number];

/** Repo-relative, no `..`, no absolute paths, no option-looking names: file names come from model output. */
export function safeRepoPath(file: string): string | undefined {
  const normalised = path.posix.normalize(file.replace(/\\/g, '/').replace(/^\.\//, ''));
  if (normalised.length === 0 || normalised === '.' || normalised.startsWith('..') || path.posix.isAbsolute(normalised) || normalised.startsWith('-')) return undefined;
  return normalised;
}

function rank(byOwner: Map<string, OwnerSuggestion>): OwnerSuggestion[] {
  return [...byOwner.values()].sort((left, right) => right.confidence - left.confidence || left.owner.localeCompare(right.owner));
}

/** Adds evidence to an owner already suggested instead of listing them twice. */
function addSuggestion(byOwner: Map<string, OwnerSuggestion>, suggestion: OwnerSuggestion): void {
  const existing = byOwner.get(suggestion.owner);
  if (!existing) {
    byOwner.set(suggestion.owner, { ...suggestion, evidence: [...suggestion.evidence] });
    return;
  }
  existing.confidence = Math.max(existing.confidence, suggestion.confidence);
  existing.evidence.push(...suggestion.evidence);
}

export interface CodeownersResolverOptions {
  repoPath: string;
  /** Read once at build time, so a later edit to the file needs a restart; tests pass text directly. */
  text?: string;
}

export function createCodeownersResolver(options: CodeownersResolverOptions): OwnerPort & { source: string | undefined; parsed: ParsedCodeowners } {
  const found = options.text === undefined ? CODEOWNERS_LOCATIONS.find((location) => fs.existsSync(path.join(options.repoPath, location))) : 'inline';
  const text = options.text ?? (found ? fs.readFileSync(path.join(options.repoPath, found), 'utf8') : '');
  const parsed = parseCodeowners(text);
  return {
    id: 'codeowners',
    source: found,
    parsed,
    async suggest(files) {
      const byOwner = new Map<string, OwnerSuggestion>();
      for (const file of files) {
        const safe = safeRepoPath(file);
        const rule = safe === undefined ? undefined : ownersFor(parsed, safe);
        if (!rule) continue;
        for (const owner of rule.owners) addSuggestion(byOwner, { owner, confidence: 0.9, evidence: [{ kind: 'codeowners', detail: `${found ?? 'CODEOWNERS'} line ${rule.line} (${rule.pattern}) matches ${safe}` }] });
      }
      return rank(byOwner);
    },
  };
}

export interface GitBlameResolverOptions {
  repoPath: string;
  runner: CommandRunner;
  /** Commits looked at per file. */
  depth?: number;
  timeoutMs?: number;
}

/**
 * Recent authors of each file, through `git log` with an argument array (no shell). Confidence grows with the
 * author's share of those commits, capped below a CODEOWNERS answer because recency is not ownership.
 */
export function createGitBlameResolver(options: GitBlameResolverOptions): OwnerPort {
  const depth = options.depth ?? 20;
  return {
    id: 'git-blame',
    async suggest(files) {
      const byOwner = new Map<string, OwnerSuggestion>();
      for (const file of files) {
        const safe = safeRepoPath(file);
        if (safe === undefined) continue;
        const result = await options.runner('git', ['log', `-n${depth}`, '--no-merges', '--format=%h %al', '--', safe], { cwd: options.repoPath, timeoutMs: options.timeoutMs ?? 15_000 });
        if (result.exitCode !== 0) continue;
        const commits = result.stdout
          .split('\n')
          .map((line) => line.trim().split(' '))
          .filter((parts): parts is [string, string] => parts.length === 2 && parts[1] !== '');
        if (commits.length === 0) continue;
        const counts = new Map<string, string[]>();
        for (const [hash, author] of commits) counts.set(author, [...(counts.get(author) ?? []), hash]);
        for (const [author, hashes] of counts) {
          const share = hashes.length / commits.length;
          addSuggestion(byOwner, { owner: author, confidence: Math.round(Math.min(0.7, 0.3 + 0.4 * share) * 100) / 100, evidence: [{ kind: 'recent_commits', detail: `${hashes.length} of the last ${commits.length} commits to ${safe} (latest ${hashes[0]})` }] });
        }
      }
      return rank(byOwner);
    },
  };
}

/** Pattern -> owners, or service name -> owners. Patterns use the CODEOWNERS rules; the last match wins here too. */
export const staticOwnerMapSchema = z.object({
  paths: z.record(z.string().min(1), z.array(z.string().min(1)).min(1)).default({}),
  services: z.record(z.string().min(1), z.array(z.string().min(1)).min(1)).default({}),
});

export type StaticOwnerMap = z.infer<typeof staticOwnerMapSchema>;

export function loadStaticOwnerMap(file: string): StaticOwnerMap {
  return staticOwnerMapSchema.parse(JSON.parse(fs.readFileSync(file, 'utf8')));
}

export function createStaticResolver(map: StaticOwnerMap): OwnerPort {
  const rules = Object.entries(map.paths).map(([pattern, owners]) => ({ pattern, owners, regex: patternToRegex(pattern) }));
  return {
    id: 'static',
    async suggest(files, event: RedactedWorkEvent) {
      const byOwner = new Map<string, OwnerSuggestion>();
      const serviceOwners = event.service === undefined ? undefined : map.services[event.service];
      for (const owner of serviceOwners ?? []) addSuggestion(byOwner, { owner, confidence: 0.8, evidence: [{ kind: 'service_catalogue', detail: `static map lists ${owner} for service ${event.service}` }] });
      for (const file of files) {
        const safe = safeRepoPath(file);
        if (safe === undefined) continue;
        const winner = rules.filter((rule) => rule.regex.test(safe)).pop();
        for (const owner of winner?.owners ?? []) addSuggestion(byOwner, { owner, confidence: 0.85, evidence: [{ kind: 'rule', detail: `static map pattern ${winner?.pattern} matches ${safe}` }] });
      }
      return rank(byOwner);
    },
  };
}

export type OwnerResolution =
  | { status: 'found'; resolver: string; suggestions: OwnerSuggestion[]; tried: string[] }
  | { status: 'unknown'; reason: string; tried: string[] };

/** First answer wins: the first resolver that returns any suggestion decides. A resolver that throws is skipped. */
export async function resolveOwner(chain: readonly OwnerPort[], files: string[], event: RedactedWorkEvent, onError?: (resolver: string, reason: string) => void): Promise<OwnerResolution> {
  const tried: string[] = [];
  for (const resolver of chain) {
    tried.push(resolver.id);
    try {
      const suggestions = await resolver.suggest(files, event);
      if (suggestions.length > 0) return { status: 'found', resolver: resolver.id, suggestions, tried };
    } catch (error) {
      onError?.(resolver.id, error instanceof Error ? error.message : 'unknown');
    }
  }
  const reason = chain.length === 0 ? 'no owner resolvers are configured' : `no resolver found an owner for ${files.length} file(s)`;
  return { status: 'unknown', reason, tried };
}

/** The chain as one port; an unknown owner is an empty list, as the port says. */
export function ownerChain(chain: readonly OwnerPort[]): OwnerPort {
  return {
    id: chain.map((resolver) => resolver.id).join('>'),
    async suggest(files, event) {
      const resolution = await resolveOwner(chain, files, event);
      return resolution.status === 'found' ? resolution.suggestions : [];
    },
  };
}

export interface OwnerChainConfig {
  ids: readonly OwnerResolverId[];
  repoPath: string;
  runner: CommandRunner;
  staticMap?: StaticOwnerMap;
}

/** `static` with no map is dropped rather than failing, so OWNER_RESOLVERS can list it before the file exists. */
export function buildOwnerChain(config: OwnerChainConfig): OwnerPort[] {
  return config.ids.flatMap((id): OwnerPort[] => {
    if (id === 'codeowners') return [createCodeownersResolver({ repoPath: config.repoPath })];
    if (id === 'git-blame') return [createGitBlameResolver({ repoPath: config.repoPath, runner: config.runner })];
    return config.staticMap ? [createStaticResolver(config.staticMap)] : [];
  });
}
