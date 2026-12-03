import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gatewayEnv, ServiceManager, ServiceRefusal, type LaunchSpec } from './services';

const SPEC: LaunchSpec = { command: '/bin/fake', args: ['x'], cwd: '/work' };

interface FakeChild extends EventEmitter {
  pid: number;
  stdout: PassThrough;
  stderr: PassThrough;
  kill: ReturnType<typeof vi.fn>;
}

function makeFakeChild(): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.pid = 4242;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = vi.fn();
  return child;
}

function makeManager(launch: () => LaunchSpec | undefined = () => SPEC, graceMs = 50) {
  const child = makeFakeChild();
  const spawnImpl = vi.fn(() => child as unknown as ChildProcess);
  const signal = vi.fn((target: ChildProcess, name: NodeJS.Signals) => void target.kill(name));
  return { child, spawnImpl, signal, manager: new ServiceManager(launch, spawnImpl, graceMs, signal) };
}

describe('ServiceManager', () => {
  it('should report the gateway as stopped before anything starts', () => {
    expect(makeManager().manager.list()).toEqual([{ id: 'gateway', state: 'stopped' }]);
  });

  it('should pass the settings to the program and report it starting, then running once it spawned', () => {
    const { manager, spawnImpl, child } = makeManager();

    const started = manager.start('gateway', { PORT: '3000' });
    child.emit('spawn');

    expect(spawnImpl).toHaveBeenCalledWith(SPEC, { PORT: '3000' });
    expect(started).toMatchObject({ state: 'starting', pid: 4242 });
    expect(manager.status('gateway').state).toBe('running');
  });

  it('should refuse a second start while the first is running', () => {
    const { manager, child } = makeManager();
    manager.start('gateway', {});
    child.emit('spawn');

    expect(() => manager.start('gateway', {})).toThrow(ServiceRefusal);
  });

  it('should refuse with a Fix when no program can be found', () => {
    const { manager } = makeManager(() => undefined);

    expect(() => manager.start('gateway', {})).toThrow(/cannot find a program/);
  });

  it('should keep the output as masked lines and cap how many are kept', () => {
    const { manager, child } = makeManager();
    manager.start('gateway', {});

    child.stdout.write('hello\nAuthorization: Bearer abcdefghijklmnopqrstuvwxyz0123456789\n');
    for (let line = 0; line < 300; line += 1) child.stderr.write(`line ${line}\n`);

    const tail = manager.logTail('gateway');
    expect(tail).toHaveLength(200);
    expect(tail.at(-1)).toBe('line 299');
  });

  it('should hide a bearer token that appears in the output', () => {
    const { manager, child } = makeManager();
    manager.start('gateway', {});

    child.stdout.write('Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123456789\n');

    expect(manager.logTail('gateway').join('\n')).not.toContain('abcdefghijklmnopqrstuvwxyz0123456789');
  });

  it('should report exited with the code when the program ends on its own', () => {
    const { manager, child } = makeManager();
    manager.start('gateway', {});
    child.emit('spawn');

    child.emit('exit', 1, null);

    expect(manager.status('gateway')).toEqual({ id: 'gateway', state: 'exited', exitCode: 1, signal: null });
  });

  it('should send SIGTERM and report stopped when the program ends after a stop', async () => {
    const { manager, child } = makeManager();
    manager.start('gateway', {});
    child.emit('spawn');
    child.kill.mockImplementation(() => queueMicrotask(() => child.emit('exit', 0, 'SIGTERM')));

    const stopped = await manager.stop('gateway');

    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    expect(stopped.state).toBe('stopped');
  });

  it('should send SIGKILL when the program ignores SIGTERM past the grace time', async () => {
    const { manager, child } = makeManager(() => SPEC, 20);
    manager.start('gateway', {});
    child.emit('spawn');
    child.kill.mockImplementation((signal: string) => {
      if (signal === 'SIGKILL') queueMicrotask(() => child.emit('exit', null, 'SIGKILL'));
    });

    const stopped = await manager.stop('gateway');

    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    expect(stopped.state).toBe('stopped');
  });

  it('should answer stopped at once when nothing is running', async () => {
    expect((await makeManager().manager.stop('gateway')).state).toBe('stopped');
  });

  it('should report exited when the program cannot be started at all', () => {
    const { manager, child } = makeManager();
    manager.start('gateway', {});

    child.emit('error', new Error('spawn ENOENT'));

    expect(manager.status('gateway').state).toBe('exited');
    expect(manager.logTail('gateway')).toEqual(['could not start: spawn ENOENT']);
  });

  it('should signal through the group signaller, not only the child', async () => {
    const { manager, child, signal } = makeManager();
    manager.start('gateway', {});
    child.emit('spawn');
    child.kill.mockImplementation(() => queueMicrotask(() => child.emit('exit', 0, 'SIGTERM')));

    await manager.stop('gateway');

    expect(signal).toHaveBeenCalledWith(child, 'SIGTERM');
  });

  it('should end every running program when killAll is called', () => {
    const { manager, child } = makeManager();
    manager.start('gateway', {});

    manager.killAll();

    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
  });
});

describe('gatewayEnv', () => {
  function envFileWith(text: string): string {
    const dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'factory-svc-'));
    const file = path.join(dir, '.env');
    fs.writeFileSync(file, text);
    return file;
  }
  const SECRET = 'svc-test-webhook-secret-not-real-0123456789';

  it('should pass the env file values to the program', () => {
    const env = gatewayEnv(envFileWith(`WEBHOOK_SECRET=${SECRET}\nPORT=4123\n`), '/no-such-dir', { PATH: '/usr/bin' });

    expect(env.PORT).toBe('4123');
    expect(env.WEBHOOK_SECRET).toBe(SECRET);
  });

  it('should let the shell win over the file', () => {
    const env = gatewayEnv(envFileWith(`WEBHOOK_SECRET=${SECRET}\nPORT=4123\n`), '/no-such-dir', { PATH: '/usr/bin', PORT: '4999' });

    expect(env.PORT).toBe('4999');
  });

  it('should point the program at the chosen settings file, so it never loads another .env from its own folder', () => {
    const file = envFileWith(`WEBHOOK_SECRET=${SECRET}\n`);

    expect(gatewayEnv(file, '/no-such-dir', { PATH: '/usr/bin' }).FACTORY_ENV_FILE).toBe(file);
  });

  it('should refuse with the shell Fix when the secret is missing, and say it is never typed here', () => {
    const run = () => gatewayEnv(envFileWith('PORT=4123\n'), '/no-such-dir', { PATH: '/usr/bin' });

    expect(run).toThrow(ServiceRefusal);
    expect(run).toThrow(/WEBHOOK_SECRET/);
    try {
      run();
    } catch (error) {
      expect((error as ServiceRefusal).fix).toContain('never typed into this page');
    }
  });

  it('should refuse a bad value with the config check Fix', () => {
    try {
      gatewayEnv(envFileWith(`WEBHOOK_SECRET=${SECRET}\nPORT=banana\n`), '/no-such-dir', { PATH: '/usr/bin' });
      expect.unreachable();
    } catch (error) {
      expect((error as ServiceRefusal).fix).toBe('npm run factory -- config check');
    }
  });

  it('should keep PATH and HOME from the shell', () => {
    const env = gatewayEnv(envFileWith(`WEBHOOK_SECRET=${SECRET}\n`), '/no-such-dir', { PATH: '/usr/bin', HOME: '/home/x' });

    expect([env.PATH, env.HOME]).toEqual(['/usr/bin', '/home/x']);
  });

  it('should not pass a shell variable that is not a factory setting', () => {
    const env = gatewayEnv(envFileWith(`WEBHOOK_SECRET=${SECRET}\n`), '/no-such-dir', { PATH: '/usr/bin', SOME_OTHER_TOKEN: 'abc', AWS_SECRET_ACCESS_KEY: 'def' });

    expect(env.SOME_OTHER_TOKEN).toBeUndefined();
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
  });

  it('should pass a secret setting set in the shell', () => {
    const env = gatewayEnv(envFileWith(''), '/no-such-dir', { PATH: '/usr/bin', WEBHOOK_SECRET: SECRET });

    expect(env.WEBHOOK_SECRET).toBe(SECRET);
  });

  it('should not read a factory.env left beside the settings file', () => {
    const file = envFileWith(`WEBHOOK_SECRET=${SECRET}\n`);
    const cwd = path.dirname(file);
    fs.writeFileSync(path.join(cwd, 'factory.env'), 'PORT=4321\n');

    expect(gatewayEnv(file, cwd, { PATH: '/usr/bin' }).PORT).toBeUndefined();
  });
});

describe('gatewayEnv with FACTORY_DEFINITION', () => {
  const SECRET = 'svc-test-webhook-secret-not-real-0123456789';
  function folderWith(envText: string, definition?: string): string {
    const dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'factory-svc-def-'));
    fs.writeFileSync(path.join(dir, '.env'), envText);
    if (definition !== undefined) fs.writeFileSync(path.join(dir, 'factory.json'), definition);
    return dir;
  }

  it('should hand the gateway the absolute definition path and none of its values', () => {
    const dir = folderWith(`WEBHOOK_SECRET=${SECRET}\nFACTORY_DEFINITION=factory.json\n`, '{"schemaVersion":1,"name":"acme-widgets","limits":{"changeRisk":"note"}}');

    const env = gatewayEnv(path.join(dir, '.env'), dir, { PATH: '/usr/bin' });

    expect({ definition: env.FACTORY_DEFINITION, changeRisk: env.CHANGE_RISK_MODE }).toEqual({ definition: path.join(dir, 'factory.json'), changeRisk: undefined });
  });

  it('should refuse with 422 and the validate Fix when the definition is invalid', () => {
    const dir = folderWith(`WEBHOOK_SECRET=${SECRET}\nFACTORY_DEFINITION=factory.json\n`, '{"schemaVersion":1,"name":"acme-widgets","limits":{"changeRisk":"nope"}}');
    const file = path.join(dir, 'factory.json');

    expect(() => gatewayEnv(path.join(dir, '.env'), dir, { PATH: '/usr/bin' })).toThrow(
      expect.objectContaining({ status: 422, message: `FACTORY_DEFINITION (${file}): limits.changeRisk: Invalid option: expected one of "off"|"note"|"hold"`, fix: `npm run factory -- definition validate --file '${file}'   # lists each field to change` }),
    );
  });
});
