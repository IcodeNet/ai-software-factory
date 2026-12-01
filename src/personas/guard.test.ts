import { describe, expect, it, vi } from 'vitest';
import { createPersonaGuard, PersonaPolicyError } from './guard';
import { defaultPersonasDir, loadPersonas } from './loader';

const REGISTRY = loadPersonas({ defaultsDir: defaultPersonasDir() });

describe('createPersonaGuard', () => {
  it('should refuse the call and never run it when the tool is not allowed', async () => {
    const guard = createPersonaGuard(REGISTRY, 'reviewer');
    const write = vi.fn(async () => 'written');

    await expect(guard.callTool('write-file', write)).rejects.toThrow(PersonaPolicyError);
    expect(write).not.toHaveBeenCalled();
  });

  it('should run the call when the tool is allowed', async () => {
    const guard = createPersonaGuard(REGISTRY, 'coder');

    await expect(guard.callTool('write-file', async () => 'written')).resolves.toBe('written');
  });

  it('should refuse a path under infra when the coder persona checks it', () => {
    expect(createPersonaGuard(REGISTRY, 'coder').checkFile('infra/main.bicep')).toEqual({ allowed: false, reason: 'path infra/main.bicep matches deny glob infra/**' });
  });

  it('should list every refused file when a run changed files outside the policy', () => {
    const guard = createPersonaGuard(REGISTRY, 'tester');

    expect(guard.checkChangedFiles(['src/a.test.ts', 'src/a.ts', '.env'])).toEqual({ allowed: false, reason: 'persona tester changed files outside its policy: src/a.ts, .env' });
  });

  it('should reject output that fails the persona schema when the output has an extra field', () => {
    const guard = createPersonaGuard(REGISTRY, 'release-writer');

    expect(guard.checkOutput({ title: 'feat: greet', body: 'Adds greet.', merge: true })).toMatchObject({ ok: false });
  });

  it('should accept output that matches the persona schema', () => {
    const guard = createPersonaGuard(REGISTRY, 'release-writer');

    expect(guard.checkOutput({ title: 'feat: greet', body: 'Adds greet.' })).toEqual({ ok: true, value: { title: 'feat: greet', body: 'Adds greet.' } });
  });

  it('should throw when the persona is unknown', () => {
    expect(() => createPersonaGuard(REGISTRY, 'ghost')).toThrow('unknown persona ghost');
  });
});

describe('reviewer personas', () => {
  it('should refuse any changed file when the reviewer persona edited code', () => {
    expect(createPersonaGuard(REGISTRY, 'reviewer').checkChangedFiles(['src/a.ts']).allowed).toBe(false);
  });

  it('should refuse any changed file when the code-reviewer persona edited a test', () => {
    expect(createPersonaGuard(REGISTRY, 'code-reviewer').checkChangedFiles(['src/a.test.ts']).allowed).toBe(false);
  });

  it('should allow a run that changed nothing when the reviewer persona reviewed', () => {
    expect(createPersonaGuard(REGISTRY, 'reviewer').checkChangedFiles([])).toEqual({ allowed: true });
  });
});

