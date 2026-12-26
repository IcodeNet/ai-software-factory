import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { defaultPersonasDir, loadedPersonaFile, loadPersonas, parsePersona, PersonaLoadError } from './loader';

const FIXTURES = path.join(__dirname, '__fixtures__');
const DEFAULTS = defaultPersonasDir();

const VALID = `---
id: helper
job: Help.
tone: Calm.
tier: low
allowedTools: [read-file]
filePolicy:
  allow: ["src/**"]
  deny: []
inputs: [event]
outputSchemaRef: change-summary
---
Do the job.
`;

describe('loadPersonas', () => {
  it('should load the ten shipped personas with a default origin when no project dir is given', () => {
    const registry = loadPersonas({ defaultsDir: DEFAULTS });

    expect(registry.list()).toHaveLength(10);
    expect(registry.get('coder')?.tier).toBe('high');
    expect(registry.originOf('reviewer')).toBe('default');
  });

  it('should use the project file and report a project origin when the override only narrows', () => {
    const registry = loadPersonas({ defaultsDir: DEFAULTS, projectDir: path.join(FIXTURES, 'narrow') });

    expect(registry.originOf('coder')).toBe('project');
    expect(registry.get('coder')?.allowedTools).toEqual(['read-file', 'write-file']);
    expect(registry.originOf('tester')).toBe('default');
  });

  it('should give the hash of the project copy when the override won', () => {
    expect(loadPersonas({ defaultsDir: DEFAULTS, projectDir: path.join(FIXTURES, 'narrow') }).fileSha256Of('coder')).toBe('8b178fe5e253ae0487f484a48754d00c4eadb11b3cffa027cdcb20f217021ec4');
  });

  it('should refuse a path outside the narrowed globs when an override is active', () => {
    const registry = loadPersonas({ defaultsDir: DEFAULTS, projectDir: path.join(FIXTURES, 'narrow') });

    expect(registry.checkFile('coder', 'src/other/a.ts')).toEqual({ allowed: false, reason: 'path src/other/a.ts matches no allow glob' });
    expect(registry.checkFile('coder', 'src/service/a.ts')).toEqual({ allowed: true });
    expect(registry.checkFile('coder', 'src/service/generated/a.ts')).toEqual({ allowed: false, reason: 'path src/service/generated/a.ts matches deny glob src/service/generated/**' });
  });

  it('should stop startup when an override adds a tool', () => {
    expect(() => loadPersonas({ defaultsDir: DEFAULTS, projectDir: path.join(FIXTURES, 'wider-tools') })).toThrow('widens the default: adds tools read-diff');
  });

  it('should stop startup when an override allows a path outside the default globs', () => {
    expect(() => loadPersonas({ defaultsDir: DEFAULTS, projectDir: path.join(FIXTURES, 'wider-glob') })).toThrow('allow globs not inside a default allow glob: scripts/**');
  });

  it('should stop startup when an override drops a default deny glob', () => {
    expect(() => loadPersonas({ defaultsDir: DEFAULTS, projectDir: path.join(FIXTURES, 'dropped-deny') })).toThrow('drops deny globs infra/**');
  });

  it('should stop startup when a project file names a persona that is not a default', () => {
    expect(() => loadPersonas({ defaultsDir: DEFAULTS, projectDir: path.join(FIXTURES, 'new-id') })).toThrow('stranger is not one');
  });

  it('should load only the defaults when the project dir does not exist', () => {
    const registry = loadPersonas({ defaultsDir: DEFAULTS, projectDir: path.join(FIXTURES, 'missing') });

    expect(registry.originOf('coder')).toBe('default');
  });

  it('should stop startup when a default persona is missing', () => {
    expect(() => loadPersonas({ defaultsDir: path.join(FIXTURES, 'narrow') })).toThrow('missing default personas triager, planner, tester, fixer, reviewer, code-reviewer, release-writer');
  });
});

describe('parsePersona', () => {
  it('should parse front matter and use the body as the prompt when the file is valid', () => {
    expect(parsePersona(VALID, 'helper.md')).toEqual({
      id: 'helper',
      job: 'Help.',
      tone: 'Calm.',
      tier: 'low',
      allowedTools: ['read-file'],
      filePolicy: { allow: ['src/**'], deny: [] },
      inputs: ['event'],
      outputSchemaRef: 'change-summary',
      prompt: 'Do the job.',
    });
  });

  it('should reject the file when the tier is not low or high', () => {
    expect(() => parsePersona(VALID.replace('tier: low', 'tier: medium'), 'helper.md')).toThrow(PersonaLoadError);
  });

  it('should reject the file when it names an unknown tool', () => {
    expect(() => parsePersona(VALID.replace('[read-file]', '[read-file, shell]'), 'helper.md')).toThrow('unknown tools shell');
  });

  it('should reject the file when it names an unknown output schema', () => {
    expect(() => parsePersona(VALID.replace('change-summary', 'free-text'), 'helper.md')).toThrow('unknown output schema free-text');
  });

  it('should reject the file when it has an unknown key', () => {
    expect(() => parsePersona(VALID.replace('tone: Calm.', 'tone: Calm.\nsudo: yes'), 'helper.md')).toThrow('unknown key sudo');
  });

  it('should reject the file when the file name differs from the id', () => {
    expect(() => parsePersona(VALID, 'other.md')).toThrow('file name other must match id helper');
  });

  it('should reject the file when the body is empty', () => {
    expect(() => parsePersona(VALID.replace('Do the job.\n', ''), 'helper.md')).toThrow('prompt');
  });

  it('should reject the file when write-file has no allow glob', () => {
    expect(() => parsePersona(VALID.replace('[read-file]', '[write-file]').replace('["src/**"]', '[]'), 'helper.md')).toThrow('write-file needs at least one allow glob');
  });
});

describe('loadedPersonaFile', () => {
  const folders = () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'loaded-persona-'));
    fs.mkdirSync(path.join(root, 'defaults'));
    fs.mkdirSync(path.join(root, 'project'));
    fs.writeFileSync(path.join(root, 'defaults', 'coder.md'), 'default');
    fs.writeFileSync(path.join(root, 'elsewhere.md'), 'elsewhere');
    return root;
  };

  it('should give the default when the project copy is a link', () => {
    const root = folders();
    fs.symlinkSync(path.join(root, 'elsewhere.md'), path.join(root, 'project', 'coder.md'));

    expect(loadedPersonaFile('coder', { defaultsDir: path.join(root, 'defaults'), projectDir: path.join(root, 'project') })).toBe(path.join(root, 'defaults', 'coder.md'));
  });

  it('should give the project file when the project copy is a regular file', () => {
    const root = folders();
    fs.writeFileSync(path.join(root, 'project', 'coder.md'), 'project');

    expect(loadedPersonaFile('coder', { defaultsDir: path.join(root, 'defaults'), projectDir: path.join(root, 'project') })).toBe(path.join(root, 'project', 'coder.md'));
  });

  it('should give the default when the project folder does not exist', () => {
    const root = folders();

    expect(loadedPersonaFile('coder', { defaultsDir: path.join(root, 'defaults'), projectDir: path.join(root, 'no-such-folder') })).toBe(path.join(root, 'defaults', 'coder.md'));
  });
});
