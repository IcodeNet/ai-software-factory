import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../config/env';
import { layerDefinition, mergeDefinitionSettings } from './apply';

const EXAMPLE = path.join(__dirname, '..', '..', 'examples', 'factory', 'factory.example.json');

const tempDirs: string[] = [];

const tempFile = (content: string) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-definition-'));
  tempDirs.push(dir);
  fs.writeFileSync(path.join(dir, 'factory.json'), content);
  return dir;
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('mergeDefinitionSettings', () => {
  it('should fill a setting when env does not have it', () => {
    expect(mergeDefinitionSettings({}, { CHANGE_RISK_MODE: 'note' })).toEqual({ env: { CHANGE_RISK_MODE: 'note' }, applied: ['CHANGE_RISK_MODE'], overridden: [] });
  });

  it('should keep the env value when env sets the same setting', () => {
    expect(mergeDefinitionSettings({ CHANGE_RISK_MODE: 'hold' }, { CHANGE_RISK_MODE: 'note' })).toEqual({ env: { CHANGE_RISK_MODE: 'hold' }, applied: [], overridden: ['CHANGE_RISK_MODE'] });
  });

  it('should fill a setting when the env value is blank', () => {
    expect(mergeDefinitionSettings({ CHANGE_RISK_MODE: '  ' }, { CHANGE_RISK_MODE: 'note' })).toEqual({ env: { CHANGE_RISK_MODE: 'note' }, applied: ['CHANGE_RISK_MODE'], overridden: [] });
  });

  it('should keep none from env when env sets a setting to none', () => {
    expect(mergeDefinitionSettings({ COST_PRICING_PATH: 'none' }, { COST_PRICING_PATH: './pricing.json' })).toEqual({ env: { COST_PRICING_PATH: 'none' }, applied: [], overridden: ['COST_PRICING_PATH'] });
  });

  it('should merge both hook lists when env and the definition set HOOKS_ENABLED', () => {
    expect(mergeDefinitionSettings({ HOOKS_ENABLED: 'other-hook' }, { HOOKS_ENABLED: 'protected-paths' })).toEqual({
      env: { HOOKS_ENABLED: 'other-hook,protected-paths' },
      applied: ['HOOKS_ENABLED'],
      overridden: [],
    });
  });

  it('should not count HOOKS_ENABLED as applied when env already lists every definition hook', () => {
    expect(mergeDefinitionSettings({ HOOKS_ENABLED: 'protected-paths' }, { HOOKS_ENABLED: 'protected-paths' })).toEqual({ env: { HOOKS_ENABLED: 'protected-paths' }, applied: [], overridden: [] });
  });

  it('should keep the definition hooks when env sets HOOKS_ENABLED blank', () => {
    expect(mergeDefinitionSettings({ HOOKS_ENABLED: '' }, { HOOKS_ENABLED: 'protected-paths' }).env).toEqual({ HOOKS_ENABLED: 'protected-paths' });
  });

  it('should leave env untouched when the definition produces no settings', () => {
    expect(mergeDefinitionSettings({ PORT: '3000' }, {})).toEqual({ env: { PORT: '3000' }, applied: [], overridden: [] });
  });
});

describe('layerDefinition', () => {
  it('should return the same env object when FACTORY_DEFINITION is blank', () => {
    const env = { FACTORY_DEFINITION: '', PORT: '3000' };

    expect(layerDefinition(env, '/tmp').env).toBe(env);
  });

  it('should leave loadConfig output unchanged when FACTORY_DEFINITION is blank', () => {
    const env = { WEBHOOK_SECRET: 'test-webhook-value-0001', VCS_PROVIDER: 'none', FACTORY_DEFINITION: '' };

    expect(JSON.stringify(loadConfig(layerDefinition(env, '/tmp').env))).toBe(JSON.stringify(loadConfig({ WEBHOOK_SECRET: 'test-webhook-value-0001', VCS_PROVIDER: 'none' })));
  });

  it('should list each problem under FACTORY_DEFINITION when the file is invalid', () => {
    const dir = tempFile('{"schemaVersion":1,"name":"acme-widgets","limits":{"changeRisk":"nope"},"extra":true}');

    const file = path.join(dir, 'factory.json');

    expect(layerDefinition({ FACTORY_DEFINITION: 'factory.json' }, dir)).toMatchObject({
      state: 'invalid',
      missing: false,
      problems: [`FACTORY_DEFINITION (${file}): limits.changeRisk: Invalid option: expected one of "off"|"note"|"hold"`, `FACTORY_DEFINITION (${file}): (root): Unrecognized key: "extra"`],
    });
  });

  it('should report file not found when FACTORY_DEFINITION names a missing file', () => {
    expect(layerDefinition({ FACTORY_DEFINITION: 'missing.json' }, '/tmp')).toMatchObject({ state: 'invalid', missing: true, problems: ['FACTORY_DEFINITION (/tmp/missing.json): (root): file not found'] });
  });

  it('should count applied and overridden settings when the example is layered under env', () => {
    const layer = layerDefinition({ FACTORY_DEFINITION: EXAMPLE, AGENT_RUNNER: 'scripted', COST_LIMIT: '10' }, '/tmp');

    expect(layer).toMatchObject({ state: 'loaded', name: 'acme-widgets', overridden: ['AGENT_RUNNER', 'COST_LIMIT'], env: { AGENT_RUNNER: 'scripted', COST_LIMIT: '10', SCAN_SCHEDULE: 'testing=weekly,security=daily' } });
  });

  it('should list every key the definition names, and its description, when the shell wins one of them', () => {
    const dir = tempFile('{"schemaVersion":1,"name":"acme-widgets","description":"Acme Widgets factory","limits":{"changeRisk":"note","gateExpiryHours":24}}');

    expect(layerDefinition({ FACTORY_DEFINITION: 'factory.json', CHANGE_RISK_MODE: 'hold' }, dir)).toMatchObject({ description: 'Acme Widgets factory', keys: ['CHANGE_RISK_MODE', 'GATE_EXPIRY_HOURS'], applied: ['GATE_EXPIRY_HOURS'], overridden: ['CHANGE_RISK_MODE'] });
  });
});
