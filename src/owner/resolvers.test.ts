import { describe, expect, it, vi } from 'vitest';
import type { CommandRunner } from '../lib/run-command';
import type { OwnerPort } from '../ports/owner';
import type { RedactedWorkEvent } from '../ports/work-event';
import { createCodeownersResolver, createGitBlameResolver, createStaticResolver, resolveOwner, safeRepoPath } from './resolvers';

const EVENT: RedactedWorkEvent = { id: 'DEF-1', kind: 'defect', source: 'generic-json', receivedAt: '2026-10-22T09:00:00.000Z', title: 'Stale prices', body: 'details', service: 'pricing', links: [], fingerprint: 'f', correlationId: 'DEF-1', hops: 0, revision: 0, redacted: true };

const EMPTY: OwnerPort = { id: 'empty', suggest: async () => [] };

describe('safeRepoPath', () => {
  it('should refuse a path when it climbs out of the repo', () => {
    expect(safeRepoPath('../etc/passwd')).toBeUndefined();
  });

  it('should refuse a path when it looks like a command option', () => {
    expect(safeRepoPath('--output=x')).toBeUndefined();
  });
});

describe('createCodeownersResolver', () => {
  it('should cite the matching line as evidence when a file has an owner', async () => {
    const resolver = createCodeownersResolver({ repoPath: '/repo', text: '* @everyone\nsrc/cache/ @example-org/pricing' });

    expect(await resolver.suggest(['src/cache/key.ts'], EVENT)).toEqual([{ owner: '@example-org/pricing', confidence: 0.9, evidence: [{ kind: 'codeowners', detail: 'inline line 2 (src/cache/) matches src/cache/key.ts' }] }]);
  });
});

describe('createGitBlameResolver', () => {
  it('should call git log with an argument array and rank authors by share when commits exist', async () => {
    const runner = vi.fn<CommandRunner>(async () => ({ exitCode: 0, stdout: 'a1 sam\nb2 sam\nc3 alex\n', stderr: '' }));
    const resolver = createGitBlameResolver({ repoPath: '/repo', runner });

    const suggestions = await resolver.suggest(['src/cache/key.ts'], EVENT);

    expect(runner).toHaveBeenCalledWith('git', ['log', '-n20', '--no-merges', '--format=%h %al', '--', 'src/cache/key.ts'], { cwd: '/repo', timeoutMs: 15_000 });
    expect(suggestions.map((suggestion) => `${suggestion.owner}:${suggestion.confidence}`)).toEqual(['sam:0.57', 'alex:0.43']);
  });

  it('should return no suggestions when git fails', async () => {
    const resolver = createGitBlameResolver({ repoPath: '/repo', runner: async () => ({ exitCode: 128, stdout: '', stderr: 'not a git repository' }) });

    expect(await resolver.suggest(['src/a.ts'], EVENT)).toEqual([]);
  });
});

describe('createStaticResolver', () => {
  it('should suggest the service owner when the event names a mapped service', async () => {
    const resolver = createStaticResolver({ paths: {}, services: { pricing: ['@example-org/pricing'] } });

    expect((await resolver.suggest([], EVENT))[0]?.owner).toBe('@example-org/pricing');
  });
});

describe('resolveOwner', () => {
  it('should take the first resolver that answers when earlier ones find nothing', async () => {
    const answering: OwnerPort = { id: 'static', suggest: async () => [{ owner: '@team', confidence: 0.8, evidence: [] }] };

    expect(await resolveOwner([EMPTY, answering], ['a.ts'], EVENT)).toEqual({ status: 'found', resolver: 'static', suggestions: [{ owner: '@team', confidence: 0.8, evidence: [] }], tried: ['empty', 'static'] });
  });

  it('should skip a resolver that throws and report it when the next one answers', async () => {
    const broken: OwnerPort = { id: 'broken', suggest: async () => Promise.reject(new Error('boom')) };
    const onError = vi.fn();

    await resolveOwner([broken, EMPTY], ['a.ts'], EVENT, onError);

    expect(onError).toHaveBeenCalledWith('broken', 'boom');
  });

  it('should return an unknown owner with the resolvers tried when none answers', async () => {
    expect(await resolveOwner([EMPTY], ['a.ts'], EVENT)).toEqual({ status: 'unknown', reason: 'no resolver found an owner for 1 file(s)', tried: ['empty'] });
  });
});
