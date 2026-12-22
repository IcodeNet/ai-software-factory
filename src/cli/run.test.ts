import { describe, expect, it } from 'vitest';
import { MOCK_SECRET_VALUE, makeMockCliContext } from './__mocks__/makeMockCliContext.mock';
import { COMMANDS } from './commands/help';
import { formatText } from './format';
import { runCli } from './run';

describe('runCli', () => {
  it('should exit 2 with a help Fix when the command is unknown', async () => {
    const { result } = await runCli(['launch'], {}, makeMockCliContext().cwd);

    expect(result).toEqual({ command: 'usage', exitCode: 2, data: {}, problems: [{ message: 'unknown command "launch"', fix: 'npm run factory -- help' }] });
  });

  it('should exit 2 when a flag is unknown', async () => {
    const { result } = await runCli(['doctor', '--frobnicate'], {}, makeMockCliContext().cwd);

    expect(result.exitCode).toBe(2);
  });

  it('should exit 2 when config set has no KEY=VALUE', async () => {
    const { result } = await runCli(['config', 'set'], {}, makeMockCliContext().cwd);

    expect(result.problems).toEqual([{ message: 'expected: config set KEY=VALUE', fix: 'npm run factory -- config set KEY=VALUE' }]);
  });

  it('should exit 2 when the pair has no equals sign', async () => {
    const { result } = await runCli(['config', 'set', 'PORT'], {}, makeMockCliContext().cwd);

    expect(result.exitCode).toBe(2);
  });

  it('should report json true when --json is given with a usage error', async () => {
    const { json } = await runCli(['nope', '--json'], {}, makeMockCliContext().cwd);

    expect(json).toBe(true);
  });

  it('should map the init shortcut flags onto settings when given', async () => {
    const context = makeMockCliContext();

    const { result } = await runCli(['config', 'init', '--port', '4000', '--vcs', 'none'], {}, context.cwd);

    expect(result.data).toMatchObject({ written: ['PORT', 'VCS_PROVIDER'] });
  });

  it('should exit 2 before starting the server when mcp is given --json', async () => {
    const { result } = await runCli(['mcp', '--json'], {}, makeMockCliContext().cwd);

    expect(result.problems).toEqual([{ message: 'mcp takes no --json: it talks to the chat app on stdin and stdout', fix: 'npm run factory -- mcp' }]);
  });

  it('should show help when no command is given', async () => {
    const { result } = await runCli([], {}, makeMockCliContext().cwd);

    expect(result.command).toBe('help');
  });

  it('should never print a secret value when every config command runs with it set', async () => {
    const cwd = makeMockCliContext().cwd;
    const env = { WEBHOOK_SECRET: MOCK_SECRET_VALUE, VCS_TOKEN: MOCK_SECRET_VALUE };
    const runs = await Promise.all([['config', 'show'], ['config', 'check'], ['config', 'schema'], ['config', 'init'], ['config', 'set', `VCS_TOKEN=${MOCK_SECRET_VALUE}`], ['help']].map((argv) => runCli(argv, env, cwd)));

    const printed = runs.map(({ result }) => `${JSON.stringify(result)}\n${formatText(result)}`).join('\n');

    expect(printed).not.toContain(MOCK_SECRET_VALUE);
  });
});

describe('help registry', () => {
  it('should list every command the task names when help runs', () => {
    expect(COMMANDS.map((command) => command.usage)).toEqual(['doctor', 'config show', 'config check', 'config schema', 'config init [--set KEY=VALUE]... [--force]', 'config set KEY=VALUE', 'config unset KEY', 'definition validate [--file PATH]', 'definition schema', 'demo', 'scan run', 'improve propose [--days N] [--open-pr]', 'resume --ticket FILE [--from BRANCH] [--job KEY]', 'pr status --pr N', 'pr fix --ticket FILE --pr N', 'aeep clear-hold --job ID --operator NAME --reason TEXT', 'bench [--definition FILE]... [--overlay KEY=VALUE[;KEY=VALUE]]... [--golden DIR] [--out FILE]', 'ui [--port N]', 'mcp', 'help']);
  });
});

describe('formatText', () => {
  it('should print one FAIL line and one Fix line per problem', () => {
    const text = formatText({ command: 'usage', exitCode: 2, data: {}, problems: [{ message: 'bad', fix: 'do this' }] });

    expect(text).toBe('FAIL bad\n  Fix: do this');
  });
});

describe('runCli --file', () => {
  it('should read and write the named env file when --file is given', async () => {
    const context = makeMockCliContext();

    const { result } = await runCli(['config', 'set', 'PORT=4000', '--file', 'other.env'], {}, context.cwd);

    expect(result.data).toMatchObject({ path: `${context.cwd}/other.env`, key: 'PORT', value: '4000' });
  });
});
