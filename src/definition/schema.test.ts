import { describe, expect, it } from 'vitest';
import { factoryDefinitionSchema } from './schema';

const issuePaths = (input: unknown) => {
  const result = factoryDefinitionSchema.safeParse(input);
  return result.success ? [] : result.error.issues.map((issue) => issue.path.join('.'));
};

describe('factoryDefinitionSchema', () => {
  it('should accept a definition when it has only schemaVersion and name', () => {
    expect(factoryDefinitionSchema.safeParse({ schemaVersion: 1, name: 'acme-widgets' }).success).toBe(true);
  });

  it('should reject improvement targets when the definition tries to set them', () => {
    expect(issuePaths({ schemaVersion: 1, name: 'acme-widgets', automations: { improveProposeTargets: ['personas'] } })).toEqual(['automations']);
  });

  it('should reject the file when schemaVersion is not 1', () => {
    expect(issuePaths({ schemaVersion: 2, name: 'acme-widgets' })).toEqual(['schemaVersion']);
  });

  it('should reject the file when the name is not a plain id', () => {
    expect(issuePaths({ schemaVersion: 1, name: 'Acme Widgets!' })).toEqual(['name']);
  });

  it('should reject the name when it has a known token shape', () => {
    expect(issuePaths({ schemaVersion: 1, name: `ghp_${'A1b2'.repeat(9)}` })).toEqual(['name']);
  });

  it('should reject the name when it starts with the sk- key prefix', () => {
    expect(issuePaths({ schemaVersion: 1, name: `sk-${'a'.repeat(40)}` })).toEqual(['name']);
  });

  it('should reject the name when it holds a long unbroken run', () => {
    expect(issuePaths({ schemaVersion: 1, name: `acme-${'Q7w'.repeat(11)}` })).toEqual(['name']);
  });

  it('should reject the scorers when one is unknown, one is listed twice and the threshold is above 1', () => {
    expect(issuePaths({ schemaVersion: 1, name: 'acme-widgets', scorers: { enabled: ['vibes'], threshold: 2 } })).toEqual(['scorers.enabled.0', 'scorers.threshold']);
    expect(issuePaths({ schemaVersion: 1, name: 'acme-widgets', scorers: { enabled: ['change-size', 'change-size'] } })).toEqual(['scorers.enabled']);
  });

  it('should reject a cost limit when it is below 0.01', () => {
    expect(issuePaths({ schemaVersion: 1, name: 'acme-widgets', limits: { cost: { limit: 0.0000001 } } })).toEqual(['limits.cost.limit', 'limits.cost.limit']);
  });

  it('should reject a cost limit when it has more than two decimals', () => {
    expect(issuePaths({ schemaVersion: 1, name: 'acme-widgets', limits: { cost: { limit: 12.345 } } })).toEqual(['limits.cost.limit']);
  });

  it('should reject a key when it is not part of the schema', () => {
    expect(issuePaths({ schemaVersion: 1, name: 'acme-widgets', repository: { branch: 'main' } })).toEqual(['repository']);
  });

  it('should reject a model key when one is added to a tier', () => {
    expect(issuePaths({ schemaVersion: 1, name: 'acme-widgets', models: { low: { apiKey: 'invented-value' } } })).toEqual(['models.low']);
  });

  it('should reject a string when it looks like a secret', () => {
    expect(issuePaths({ schemaVersion: 1, name: 'acme-widgets', repository: { verify: ['npm test --token=invented-value-123'] } })).toEqual(['repository.verify.0']);
  });

  it('should reject a model url when it carries credentials', () => {
    expect(issuePaths({ schemaVersion: 1, name: 'acme-widgets', models: { high: { url: 'https://user:invented@models.example.com' } } })).toEqual(['models.high.url']);
  });

  it('should reject a command when it holds the ; separator', () => {
    expect(issuePaths({ schemaVersion: 1, name: 'acme-widgets', repository: { prepare: ['npm ci; npm run build'] } })).toEqual(['repository.prepare.0']);
  });

  it('should reject a runner when the id is unknown', () => {
    expect(issuePaths({ schemaVersion: 1, name: 'acme-widgets', agents: { runner: 'acme-bot' } })).toEqual(['agents.runner']);
  });

  it('should reject a scan schedule when it is not in the settings format', () => {
    expect(issuePaths({ schemaVersion: 1, name: 'acme-widgets', automations: { scans: { schedule: 'every tuesday' } } })).toEqual(['automations.scans.schedule']);
  });

  it('should reject a protected path when it is a glob the hook cannot match', () => {
    expect(issuePaths({ schemaVersion: 1, name: 'acme-widgets', limits: { protectedPaths: ['*.tf'] } })).toEqual(['limits.protectedPaths.0']);
  });

  it('should reject an agent resource when it leaves the repository', () => {
    expect(issuePaths({ schemaVersion: 1, name: 'acme-widgets', agents: { resources: ['../secrets.txt'] } })).toEqual(['agents.resources.0']);
  });
});
