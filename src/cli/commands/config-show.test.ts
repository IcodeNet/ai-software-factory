import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { MOCK_SECRET_VALUE, makeMockCliContext } from '../__mocks__/makeMockCliContext.mock';
import { configShow } from './config-show';

describe('configShow', () => {
  it('should show a secret only as set when the shell holds its value', () => {
    const context = makeMockCliContext({ env: { WEBHOOK_SECRET: MOCK_SECRET_VALUE } });

    const result = configShow(context);

    expect(result.data.settings[5]).toEqual({ name: 'WEBHOOK_SECRET', group: 'webhook', required: true, secret: true, value: 'set', source: 'shell' });
    expect(JSON.stringify(result)).not.toContain(MOCK_SECRET_VALUE);
  });

  it('should show not set when a secret is the none placeholder', () => {
    const context = makeMockCliContext({ env: { VCS_TOKEN: 'none' } });

    expect(configShow(context).data.settings[50]).toMatchObject({ name: 'VCS_TOKEN', value: 'not set' });
  });

  it('should show (default) when a plain setting has no value anywhere', () => {
    expect(configShow(makeMockCliContext()).data.settings[1]).toEqual({ name: 'PORT', group: 'server', required: false, secret: false, value: '(default)', source: 'default', default: '3000' });
  });

  it('should hide URL credentials when a plain setting holds them', () => {
    const context = makeMockCliContext({ env: { DECISION_URL: 'https://user:pw@decide.example/v1' } });

    expect(configShow(context).data.settings[8]).toMatchObject({ name: 'DECISION_URL', value: 'https://***@decide.example/v1' });
  });

  it('should read a setting from .env when no other settings file is named', () => {
    const context = makeMockCliContext({ env: {} });
    fs.writeFileSync(path.join(context.cwd, '.env'), 'PORT=4242\n');

    expect(configShow(context).data.settings[1]).toMatchObject({ name: 'PORT', value: '4242', source: 'file' });
  });
});
