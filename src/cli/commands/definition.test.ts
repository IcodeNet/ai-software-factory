import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { makeMockCliContext } from '../__mocks__/makeMockCliContext.mock';
import { formatText } from '../format';
import { runCli } from '../run';
import { definitionSchema, definitionValidate } from './definition';

const EXAMPLE = path.join(__dirname, '..', '..', '..', 'examples', 'factory', 'factory.example.json');

describe('definitionValidate', () => {
  it('should exit 0 and name the factory when the file is valid', () => {
    const context = makeMockCliContext();
    fs.copyFileSync(EXAMPLE, path.join(context.cwd, 'factory.json'));

    const result = definitionValidate(context, {});

    expect(result).toEqual({ command: 'definition validate', exitCode: 0, data: { file: path.join(context.cwd, 'factory.json'), valid: true, name: 'acme-widgets' }, problems: [] });
  });

  it('should exit 1 with a copy Fix when factory.json is missing', () => {
    const context = makeMockCliContext();

    const result = definitionValidate(context, {});

    expect({ exitCode: result.exitCode, problems: result.problems }).toEqual({ exitCode: 1, problems: [{ message: `${path.join(context.cwd, 'factory.json')}: (root): file not found`, fix: `cp '${path.resolve(EXAMPLE)}' '${path.join(context.cwd, 'factory.json')}'` }] });
  });

  it('should quote the path in the Fix when it holds a quote', () => {
    const context = makeMockCliContext();

    const result = definitionValidate(context, { file: "acme's.json" });

    expect(result.problems[0]?.fix).toBe(`cp '${path.resolve(EXAMPLE)}' '${path.join(context.cwd, 'acme')}'\\''s.json'`);
  });

  it('should exit 1 with one problem per field when the file given by --file is wrong', () => {
    const context = makeMockCliContext();
    fs.writeFileSync(path.join(context.cwd, 'acme.json'), '{"schemaVersion":1,"name":"acme-widgets","agents":{"runner":"acme-bot"}}');

    const result = definitionValidate(context, { file: 'acme.json' });

    expect({ exitCode: result.exitCode, problems: result.problems }).toEqual({
      exitCode: 1,
      problems: [{ message: `${path.join(context.cwd, 'acme.json')}: agents.runner: Invalid option: expected one of "codex"|"claude-code"|"scion"|"hermes"|"scripted"`, fix: `\${EDITOR:-vi} '${path.join(context.cwd, 'acme.json')}' && npm run factory -- definition validate --file '${path.join(context.cwd, 'acme.json')}'   # opens the file in your editor; when the editor closes, checks it again (for an editor that returns at once, run the part after && once you have saved)` }],
    });
  });
});

describe('definitionSchema', () => {
  it('should return a JSON Schema that forbids unknown keys when asked', () => {
    expect(definitionSchema().data.schema).toMatchObject({ type: 'object', additionalProperties: false, required: ['schemaVersion', 'name'] });
  });
});

describe('definition commands through runCli', () => {
  it('should exit 2 when the definition subcommand is unknown', async () => {
    const { result } = await runCli(['definition', 'apply'], {}, makeMockCliContext().cwd);

    expect({ exitCode: result.exitCode, problems: result.problems }).toEqual({ exitCode: 2, problems: [{ message: 'unknown definition command "apply"; use validate or schema', fix: 'npm run factory -- help' }] });
  });

  it('should print an ok line when validate passes', async () => {
    const context = makeMockCliContext();
    fs.copyFileSync(EXAMPLE, path.join(context.cwd, 'factory.json'));

    const { result } = await runCli(['definition', 'validate'], {}, context.cwd);

    expect({ exitCode: result.exitCode, text: formatText(result) }).toEqual({ exitCode: 0, text: `ok: ${path.join(context.cwd, 'factory.json')} is a valid factory definition (acme-widgets); set FACTORY_DEFINITION to it for the gateway to read it` });
  });
});
