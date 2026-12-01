import { describe, expect, it } from 'vitest';
import { parseRoute, parseToken, resolveToken, stripToken } from './token';

const TOKEN = 'a'.repeat(64);

describe('parseToken', () => {
  it('should return the token when the hash holds only t=', () => {
    expect(parseToken(`#t=${TOKEN}`)).toBe(TOKEN);
  });

  it('should return the token when it follows a route', () => {
    expect(parseToken(`#/monitor&t=${TOKEN}`)).toBe(TOKEN);
  });

  it('should return undefined when the token is not 64 hex characters', () => {
    expect(parseToken('#t=short')).toBeUndefined();
  });

  it('should return undefined when the hash has no token', () => {
    expect(parseToken('#/setup')).toBeUndefined();
  });
});

describe('stripToken', () => {
  it('should keep the route when the token is removed', () => {
    expect(stripToken(`#/monitor&t=${TOKEN}`)).toBe('#/monitor');
  });

  it('should return an empty string when only the token was present', () => {
    expect(stripToken(`#t=${TOKEN}`)).toBe('');
  });
});

describe('parseRoute', () => {
  it('should return setup when the hash is empty', () => {
    expect(parseRoute('')).toBe('setup');
  });

  it('should return monitor when the hash starts with /monitor', () => {
    expect(parseRoute(`#/monitor&t=${TOKEN}`)).toBe('monitor');
  });

  it('should return doctor when the hash is /doctor', () => {
    expect(parseRoute('#/doctor')).toBe('doctor');
  });
});

describe('resolveToken', () => {
  const FROM_LINK = 'a'.repeat(64);
  const STORED = 'b'.repeat(64);

  it('should use the token in the link when there is one, even if another is stored', () => {
    expect(resolveToken(`#t=${FROM_LINK}`, STORED)).toBe(FROM_LINK);
  });

  it('should use the stored token when the address has none, as after a reload', () => {
    expect(resolveToken('#/doctor', STORED)).toBe(STORED);
  });

  it.each([[null], ['short'], ['G'.repeat(64)], ['']])('should return nothing when the link has none and the stored value is %j', (stored) => {
    expect(resolveToken('', stored)).toBeUndefined();
  });
});

describe('parseRoute for the dashboard', () => {
  it('should read #/dashboard as the dashboard page', () => {
    expect(parseRoute('#/dashboard')).toBe('dashboard');
  });

  it('should still read the dashboard route when the token follows it', () => {
    expect(parseRoute(`#/dashboard&t=${'a'.repeat(64)}`)).toBe('dashboard');
  });
});
