import { describe, expect, it } from 'vitest';
import { changeRiskNote, measureChangeRisk, type ChangeRiskInput } from './measure';

function fileDiff(path: string, added = 1, removed = 0, extra = ''): string {
  const plus = Array.from({ length: added }, () => '+x').join('\n');
  const minus = Array.from({ length: removed }, () => '-y').join('\n');
  return `diff --git a/${path} b/${path}\n${extra}--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n${[plus, minus].filter(Boolean).join('\n')}\n`;
}

function input(diff: string, overrides: Partial<ChangeRiskInput> = {}): ChangeRiskInput {
  return { diff, protectedPrefixes: ['infra/'], attempts: 1, maxAttempts: 3, repeatedFailure: false, ...overrides };
}

const SMALL = fileDiff('src/a.ts') + fileDiff('src/a.test.ts');

describe('measureChangeRisk counts', () => {
  it('should count files, changed lines and areas when the diff touches two folders', () => {
    const risk = measureChangeRisk(input(fileDiff('src/a.ts', 3, 1) + fileDiff('src/a.test.ts', 2) + fileDiff('docs/x.md', 1)));

    expect(risk.blast).toMatchObject({ files: 3, lines: 7, areas: 2 });
  });

  it('should count a top-level file as its own area when it sits in the repo root', () => {
    const risk = measureChangeRisk(input(fileDiff('README.md') + fileDiff('src/a.ts') + fileDiff('src/a.test.ts')));

    expect(risk.blast.areas).toBe(2);
  });

  it('should count nothing when the diff is empty', () => {
    expect(measureChangeRisk(input('')).blast).toMatchObject({ files: 0, lines: 0, areas: 0, tier: 'low' });
  });
});

describe('measureChangeRisk blast radius', () => {
  it('should be low when a small change comes with a test', () => {
    expect(measureChangeRisk(input(SMALL)).blast.tier).toBe('low');
  });

  it('should be medium when the change touches six files', () => {
    const diff = ['a', 'b', 'c', 'd', 'e'].map((name) => fileDiff(`src/${name}.ts`)).join('') + fileDiff('src/a.test.ts');

    expect(measureChangeRisk(input(diff)).blast.tier).toBe('medium');
  });

  it('should be medium when the change is over 150 lines', () => {
    expect(measureChangeRisk(input(fileDiff('src/a.ts', 151) + fileDiff('src/a.test.ts'))).blast.tier).toBe('medium');
  });

  it('should be medium when the change spans three areas', () => {
    expect(measureChangeRisk(input(fileDiff('src/a.ts') + fileDiff('src/a.test.ts') + fileDiff('docs/a.md') + fileDiff('scripts/a.ts'))).blast.tier).toBe('medium');
  });

  it('should be high when the change spans four areas', () => {
    expect(measureChangeRisk(input(fileDiff('src/a.ts') + fileDiff('src/a.test.ts') + fileDiff('docs/a.md') + fileDiff('scripts/a.ts') + fileDiff('ui/a.md'))).blast.tier).toBe('high');
  });

  it('should be high when the change is over 600 lines', () => {
    expect(measureChangeRisk(input(fileDiff('src/a.ts', 601) + fileDiff('src/a.test.ts'))).blast.tier).toBe('high');
  });

  it('should be high when the change touches a protected path', () => {
    const risk = measureChangeRisk(input(fileDiff('infra/main.bicep') + SMALL));

    expect(risk.blast).toMatchObject({ protectedPathTouched: true, tier: 'high' });
  });

  it('should mark a protected path when a file is renamed out of it', () => {
    const risk = measureChangeRisk(input(`diff --git a/infra/main.bicep b/src/main.bicep\nsimilarity index 100%\nrename from infra/main.bicep\nrename to src/main.bicep\n${SMALL}`));

    expect(risk.blast).toMatchObject({ files: 3, protectedPathTouched: true });
  });

  it('should mark a protected path when the protected file name has spaces', () => {
    expect(measureChangeRisk(input(fileDiff('infra/my file.bicep') + SMALL)).blast.protectedPathTouched).toBe(true);
  });

  it('should mark a protected path when a file section cannot be read', () => {
    expect(measureChangeRisk(input(`diff --git c/infra/a i/infra/a\nold mode 100644\nnew mode 100755\n${SMALL}`)).blast).toMatchObject({ files: 3, protectedPathTouched: true });
  });

  it('should be high when the change touches a dependency file', () => {
    const risk = measureChangeRisk(input(fileDiff('package.json') + SMALL));

    expect(risk.blast).toMatchObject({ buildFileTouched: true, tier: 'high' });
  });

  it('should be high when the change touches a CI file', () => {
    expect(measureChangeRisk(input(fileDiff('.github/workflows/ci.yml') + SMALL)).blast.buildFileTouched).toBe(true);
  });

  it('should be high when the change deletes a test file', () => {
    const risk = measureChangeRisk(input(fileDiff('src/old.test.ts', 0, 5, 'deleted file mode 100644\n') + SMALL));

    expect(risk.blast).toMatchObject({ testDeleted: true, tier: 'high' });
  });

  it('should not flag a deleted source file as a deleted test', () => {
    expect(measureChangeRisk(input(fileDiff('src/old.ts', 0, 5, 'deleted file mode 100644\n') + SMALL)).blast.testDeleted).toBe(false);
  });

  it('should be high when source changes with no test file', () => {
    expect(measureChangeRisk(input(fileDiff('src/a.ts'))).blast).toMatchObject({ sourceWithoutTests: true, tier: 'high' });
  });

  it('should not flag missing tests when only docs change', () => {
    expect(measureChangeRisk(input(fileDiff('docs/a.md'))).blast.sourceWithoutTests).toBe(false);
  });
});

describe('measureChangeRisk verification complexity', () => {
  it('should be low when the change passed on the first attempt', () => {
    expect(measureChangeRisk(input(SMALL)).complexity.tier).toBe('low');
  });

  it('should be medium when the change healed on the second attempt', () => {
    expect(measureChangeRisk(input(SMALL, { attempts: 2 })).complexity.tier).toBe('medium');
  });

  it('should be high when the change used every attempt', () => {
    expect(measureChangeRisk(input(SMALL, { attempts: 3 })).complexity.tier).toBe('high');
  });

  it('should be high when the same failure repeated', () => {
    expect(measureChangeRisk(input(SMALL, { attempts: 2, repeatedFailure: true })).complexity.tier).toBe('high');
  });

  it('should follow the attempt cap it is given when the cap is lower than three', () => {
    expect(measureChangeRisk(input(SMALL, { attempts: 2, maxAttempts: 2 })).complexity.tier).toBe('high');
  });
});

describe('measureChangeRisk overall tier', () => {
  it('should be low with no reasons when both parts are low', () => {
    expect(measureChangeRisk(input(SMALL))).toMatchObject({ tier: 'low', reasons: [] });
  });

  it('should take the higher part when blast is low and complexity is high', () => {
    expect(measureChangeRisk(input(SMALL, { attempts: 3 })).tier).toBe('high');
  });

  it('should take the higher part when blast is high and complexity is low', () => {
    expect(measureChangeRisk(input(fileDiff('infra/main.bicep') + SMALL)).tier).toBe('high');
  });

  it('should explain a medium tier in plain words', () => {
    expect(measureChangeRisk(input(SMALL, { attempts: 2 })).reasons).toEqual(['needed 2 verification attempts']);
  });

  it('should list every flag when several are raised', () => {
    expect(measureChangeRisk(input(fileDiff('infra/main.bicep') + fileDiff('src/a.ts'))).reasons).toEqual(['touches a protected path', 'changes source code but no test file']);
  });
});

describe('changeRiskNote', () => {
  it('should print the tier, both parts and the reasons when the change is risky', () => {
    expect(changeRiskNote(measureChangeRisk(input(fileDiff('src/a.ts'))))).toBe(
      ['Change risk: HIGH', '- Blast radius (high): 1 file(s), 1 changed line(s), 1 area(s)', '- Verification complexity (high): 1 attempt(s)', '- Why: changes source code but no test file'].join('\n'),
    );
  });

  it('should leave out the reason line when the change is low risk', () => {
    expect(changeRiskNote(measureChangeRisk(input(SMALL)))).not.toContain('Why:');
  });
});
