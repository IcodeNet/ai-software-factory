import { describe, expect, it } from 'vitest';
import { checkFilePolicy, effectivePolicy, narrowingViolations, normaliseRepoPath } from './policy';
import type { Persona } from '../ports/persona';

const POLICY = { allow: ['src/**'], deny: ['**/.env', 'src/secret/**'] };

const BASE: Persona = {
  id: 'coder',
  job: 'Code.',
  tone: 'Calm.',
  tier: 'high',
  allowedTools: ['read-file', 'write-file'],
  filePolicy: { allow: ['src/**', 'docs/**'], deny: ['**/.env'] },
  inputs: ['event'],
  outputSchemaRef: 'change-summary',
  prompt: 'Code.',
};

describe('checkFilePolicy', () => {
  it('should allow a path when an allow glob matches and no deny glob does', () => {
    expect(checkFilePolicy(POLICY, 'src/a/b.ts')).toEqual({ allowed: true });
  });

  it('should refuse a path when a deny glob matches as well as an allow glob', () => {
    expect(checkFilePolicy(POLICY, 'src/secret/key.ts')).toEqual({ allowed: false, reason: 'path src/secret/key.ts matches deny glob src/secret/**' });
  });

  it('should refuse a path when it climbs out of the worktree', () => {
    expect(checkFilePolicy(POLICY, 'src/../../etc/passwd')).toEqual({ allowed: false, reason: 'path src/../../etc/passwd is outside the worktree' });
  });

  it('should refuse a path when it is absolute', () => {
    expect(checkFilePolicy(POLICY, '/etc/passwd')).toEqual({ allowed: false, reason: 'path /etc/passwd is outside the worktree' });
  });

  it('should judge the cleaned path when the path holds dot segments', () => {
    expect(checkFilePolicy(POLICY, 'src/a/../secret/key.ts')).toEqual({ allowed: false, reason: 'path src/secret/key.ts matches deny glob src/secret/**' });
  });
});

describe('normaliseRepoPath', () => {
  it('should turn backslashes into forward slashes when the path is from Windows', () => {
    expect(normaliseRepoPath('src\\a.ts')).toBe('src/a.ts');
  });

  it('should refuse a drive-letter path when it is absolute', () => {
    expect(normaliseRepoPath('C:\\repo\\a.ts')).toBeUndefined();
  });
});

describe('narrowingViolations', () => {
  it('should find nothing when the override narrows every field', () => {
    expect(narrowingViolations(BASE, { ...BASE, allowedTools: ['read-file'], filePolicy: { allow: ['src/api/**'], deny: ['**/.env', 'src/api/gen/**'] } })).toEqual([]);
  });

  it('should report a tier rise when a low persona is overridden to high', () => {
    expect(narrowingViolations({ ...BASE, tier: 'low' }, BASE)).toEqual(['raises the tier from low to high']);
  });

  it('should report a negated allow glob when the override uses one', () => {
    expect(narrowingViolations(BASE, { ...BASE, filePolicy: { allow: ['!src/**'], deny: ['**/.env'] } })).toEqual(['allow globs not inside a default allow glob: !src/**']);
  });

  it('should report a schema change when the override names another output schema', () => {
    expect(narrowingViolations(BASE, { ...BASE, outputSchemaRef: 'review-verdict' })).toEqual(['changes the output schema']);
  });
});

describe('effectivePolicy', () => {
  it('should refuse a path the default refuses when the override glob would match it', () => {
    const policy = effectivePolicy({ allow: ['src/**'], deny: [] }, { allow: ['**'], deny: [] });

    expect(policy.check('infra/main.bicep')).toEqual({ allowed: false, reason: 'path infra/main.bicep matches no allow glob' });
  });

  it('should keep both deny lists when it merges', () => {
    expect(effectivePolicy({ allow: ['src/**'], deny: ['a/**'] }, { allow: ['src/**'], deny: ['b/**'] }).deny).toEqual(['a/**', 'b/**']);
  });
});
