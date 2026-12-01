import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../config/env';
import { makeMockLogger } from '../logging/__mocks__/makeMockLogger.mock';
import { wireIntakeExtras, type IntakeExtras } from './wire';

const BASE = { WEBHOOK_SECRET: 'test-secret-0123456789', SQLITE_DB_PATH: ':memory:' };
const SHIPPED_DIR = path.resolve(__dirname, '../../templates');

describe('wireIntakeExtras', () => {
  let extras: IntakeExtras | undefined;

  afterEach(() => {
    extras?.eventLog.close();
  });

  it('should leave templates and event routes off when neither setting is configured', () => {
    extras = wireIntakeExtras(loadConfig(BASE), makeMockLogger());

    expect(extras.templates).toBeUndefined();
    expect(extras.events).toBeUndefined();
  });

  it('should load templates and enable the routes when both settings are configured', () => {
    extras = wireIntakeExtras(loadConfig({ ...BASE, TICKET_TEMPLATE_DIR: SHIPPED_DIR, EVENTS_READ_TOKEN: 'read-token-0123456789' }), makeMockLogger());

    expect(Object.keys(extras.templates ?? {}).sort()).toEqual(['defect', 'signal', 'ticket']);
    expect(extras.events?.readToken).toBe('read-token-0123456789');
  });

  it('should throw at startup when the template folder does not exist', () => {
    expect(() => wireIntakeExtras(loadConfig({ ...BASE, TICKET_TEMPLATE_DIR: '/no/such/folder' }), makeMockLogger())).toThrow('folder cannot be read');
  });
});
