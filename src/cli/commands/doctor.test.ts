import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { makeMockCliContext } from '../__mocks__/makeMockCliContext.mock';
import { makeMockDefinitionFile } from '../__mocks__/makeMockDefinitionFile.mock';
import { makeMockDoctorCommandDeps, makeMockRunner } from '../__mocks__/makeMockDoctorCommandDeps.mock';
import { doctorCommand } from './doctor';

describe('doctorCommand', () => {
  it('should exit 0 when every required tool answers', async () => {
    const result = await doctorCommand(makeMockCliContext(), makeMockDoctorCommandDeps());

    expect(result.exitCode).toBe(0);
    expect(result.problems).toEqual([]);
  });

  it('should give a Fix line naming the runner settings when the runner binary is missing', async () => {
    const deps = makeMockDoctorCommandDeps({ tools: { ...makeMockDoctorCommandDeps().tools, runner: makeMockRunner(['git', 'sh', 'gh']) } });

    const result = await doctorCommand(makeMockCliContext(), deps);

    expect(result.exitCode).toBe(1);
    expect(result.problems).toEqual([
      {
        message: 'runner:codex: codex not found on PATH',
        fix: 'install the runner, or npm run factory -- config set AGENT_RUNNER_BIN=/path/to/binary, or npm run factory -- config set AGENT_RUNNER=scripted',
      },
    ]);
  });

  it('should read the runner from the env file when the shell does not set it', async () => {
    const context = makeMockCliContext();
    fs.writeFileSync(context.envFile, `AGENT_RUNNER=scripted\nAGENT_RUNNER_SCRIPT_DIR=${context.cwd}\n`);

    const result = await doctorCommand(context, makeMockDoctorCommandDeps());

    expect(result.data.runner).toBe('scripted');
  });

  it('should exit 1 with a config check Fix when a tooling setting is invalid', async () => {
    const result = await doctorCommand(makeMockCliContext({ env: { VCS_PROVIDER: 'carrier-pigeon' } }), makeMockDoctorCommandDeps());

    expect(result.exitCode).toBe(1);
    expect(result.problems[0]?.fix).toBe('npm run factory -- config check');
  });

  it('should note a shell value that wins over the definition and still exit 0', async () => {
    const context = makeMockCliContext({ env: { FACTORY_DEFINITION: 'factory.json', CHANGE_RISK_MODE: 'hold' } });
    makeMockDefinitionFile(context.cwd);

    const result = await doctorCommand(context, makeMockDoctorCommandDeps());

    expect({ exitCode: result.exitCode, notes: result.notes }).toEqual({
      exitCode: 0,
      notes: [{ key: 'CHANGE_RISK_MODE', message: 'CHANGE_RISK_MODE is set in the shell and wins over the factory definition file (factory.json, definition name acme-widgets)', fix: 'unset CHANGE_RISK_MODE   # lets the factory definition file (factory.json) decide; keep it to override on purpose' }],
    });
  });

  it('should exit 1 with a shell unset Fix when the shell names a missing definition', async () => {
    const context = makeMockCliContext({ env: { FACTORY_DEFINITION: 'factory.json' } });

    const result = await doctorCommand(context, makeMockDoctorCommandDeps());

    expect({ exitCode: result.exitCode, problem: result.problems[0] }).toEqual({
      exitCode: 1,
      problem: { key: 'FACTORY_DEFINITION', message: `FACTORY_DEFINITION (${path.join(context.cwd, 'factory.json')}): (root): file not found`, fix: 'unset FACTORY_DEFINITION   # or create the file it names' },
    });
  });
});
