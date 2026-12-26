import { describe, expect, it } from 'vitest';
import { makeMockLogger } from '../../logging/__mocks__/makeMockLogger.mock';
import { buildSource, CHAT_SOURCE_IDS, chatStartupWarnings, type SourceSettings } from './index';

const SETTINGS: SourceSettings = { SOURCE_ADAPTERS: ['teams'], WEBHOOK_SECRET: 'test-secret-0123456789', SOURCE_SECRETS: {}, SOURCE_DROP_DIR: './data/inbox', SOURCE_PROJECTS: ['default'], CHAT_ALLOWED_WORKSPACES: [], CHAT_ALLOWED_TENANTS: ['a1b2c3d4-0000-4000-8000-000000000001'] };

describe('buildSource', () => {
  it('should refuse the teams source when SOURCE_SECRETS has no teams entry', () => {
    expect(() => buildSource('teams', SETTINGS, makeMockLogger())).toThrow('the teams source needs its own SOURCE_SECRETS entry');
  });

  it('should refuse the slack source when SOURCE_SECRETS has no slack entry', () => {
    expect(() => buildSource('slack', SETTINGS, makeMockLogger())).toThrow('the slack source needs its own SOURCE_SECRETS entry');
  });

  it('should build the teams source when it has its own entry', () => {
    expect(buildSource('teams', { ...SETTINGS, SOURCE_SECRETS: { teams: Buffer.from('sample-teams-signing-key-0001').toString('base64') } }, makeMockLogger()).id).toBe('teams');
  });

  it('should count teams as a chat source so tracker write-back skips it', () => {
    expect(CHAT_SOURCE_IDS).toEqual(['slack', 'teams']);
  });
});

describe('chatStartupWarnings', () => {
  it('should warn that results cannot be seen when teams is listed and EVENTS_READ_TOKEN is not set', () => {
    expect(chatStartupWarnings({ SOURCE_ADAPTERS: ['teams'] }).map((warning) => warning.fix)).toEqual(['set EVENTS_READ_TOKEN in the shells of the gateway and the console, as in docs/guide/start-the-factory.md']);
  });

  it('should not warn when EVENTS_READ_TOKEN is set or teams is not listed', () => {
    expect([chatStartupWarnings({ SOURCE_ADAPTERS: ['teams'], EVENTS_READ_TOKEN: 'test-events-read-token-01' }), chatStartupWarnings({ SOURCE_ADAPTERS: ['slack'] })]).toEqual([[], []]);
  });
});
