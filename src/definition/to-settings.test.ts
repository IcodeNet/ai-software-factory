import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { SETTING_META } from '../cli/settings-meta';
import { loadConfig } from '../config/env';
import { loadDefinition } from './load';
import type { FactoryDefinition } from './schema';
import { definitionToSettings } from './to-settings';

const example = (): FactoryDefinition => {
  const result = loadDefinition(path.join(__dirname, '..', '..', 'examples', 'factory', 'factory.example.json'));
  if (!result.ok) throw new Error(result.problems.join('\n'));
  return result.definition;
};

describe('definitionToSettings', () => {
  it('should produce no settings when the definition has only a name', () => {
    expect(definitionToSettings({ schemaVersion: 1, name: 'acme-widgets' })).toEqual({});
  });

  it('should only produce known settings when the example is mapped', () => {
    const unknown = Object.keys(definitionToSettings(example())).filter((key) => !Object.hasOwn(SETTING_META, key));

    expect(unknown).toEqual([]);
  });

  it('should join commands with ; and lists with , when the example is mapped', () => {
    expect(definitionToSettings(example())).toMatchObject({
      VERIFY_COMMANDS: 'npm run --if-present lint;npm test;npm run build',
      SOURCE_ADAPTERS: 'generic-json,file',
      BASELINE_CHECK: 'true',
      SCAN_DRY_RUN: 'true',
      COST_LIMIT: '25',
      HOOK_PROTECTED_PATHS: 'infra/**,deploy/**',
      HOOKS_ENABLED: 'protected-paths',
    });
  });

  it('should be accepted by loadConfig when the example is mapped', () => {
    const config = loadConfig({ WEBHOOK_SECRET: 'test-webhook-value-0001', ...definitionToSettings(example()) });

    expect({ verify: config.VERIFY_COMMANDS, panel: config.REVIEW_PANEL, scans: config.SCAN_ENABLED, resources: config.AGENT_RESOURCES, low: config.models.low.url }).toEqual({
      verify: 'npm run --if-present lint;npm test;npm run build',
      panel: ['reviewer', 'verifier'],
      scans: true,
      resources: ['AGENTS.md', 'docs/glossary.md'],
      low: 'http://127.0.0.1:11434',
    });
  });

  it('should give a COST_LIMIT loadConfig accepts when the limit is the smallest allowed', () => {
    const config = loadConfig({ WEBHOOK_SECRET: 'test-webhook-value-0001', ...definitionToSettings({ schemaVersion: 1, name: 'acme-widgets', limits: { cost: { limit: 0.01 } } }) });

    expect(config.COST_LIMIT).toBe(0.01);
  });

  it('should give a COST_LIMIT loadConfig accepts when the limit has two decimals', () => {
    const config = loadConfig({ WEBHOOK_SECRET: 'test-webhook-value-0001', ...definitionToSettings({ schemaVersion: 1, name: 'acme-widgets', limits: { cost: { limit: 12.5 } } }) });

    expect(config.COST_LIMIT).toBe(12.5);
  });

  it('should give scorer settings loadConfig accepts when the definition names scorers', () => {
    const config = loadConfig({ WEBHOOK_SECRET: 'test-webhook-value-0001', ...definitionToSettings({ schemaVersion: 1, name: 'acme-widgets', scorers: { enabled: ['verify-first-try', 'change-size'], sampleRate: 0.25, threshold: 0.75 } }) });

    expect({ enabled: config.SCORERS_ENABLED, rate: config.SCORERS_SAMPLE_RATE, threshold: config.SCORERS_THRESHOLD }).toEqual({ enabled: ['verify-first-try', 'change-size'], rate: 0.25, threshold: 0.75 });
  });

  it('should leave the hook off when protectedPaths is empty', () => {
    expect(definitionToSettings({ schemaVersion: 1, name: 'acme-widgets', limits: { protectedPaths: [] } })).toEqual({ HOOK_PROTECTED_PATHS: '' });
  });
});
