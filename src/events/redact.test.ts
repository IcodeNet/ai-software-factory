import { describe, expect, it } from 'vitest';
import { redactPayload, redactText } from './redact';

describe('redactText', () => {
  it('should mask an email address when it appears in free text', () => {
    expect(redactText('ping ada.lovelace@example.test about it')).toBe('ping [redacted] about it');
  });

  it('should mask a bearer token when it appears in free text', () => {
    expect(redactText('sent Authorization: Bearer abcdef0123456789xyz')).toBe('sent Authorization: [redacted]');
  });

  it('should mask a key=value secret when it appears in free text', () => {
    expect(redactText('retry with password=hunter2-sample')).toBe('retry with [redacted]');
  });

  it('should mask a prefixed access token when it appears in free text', () => {
    expect(redactText('token used: sample_Q2xMb3cK9pZt7Vn4Rr8s')).toBe('token used: [redacted]');
  });

  it('should mask a signed web token when it appears in free text', () => {
    expect(redactText('jwt eyJhbGciOi.eyJzdWIiOiIx.c2lnbmF0dXJl here')).toBe('jwt [redacted] here');
  });

  it('should mask credentials in a URL when a remote has user and password', () => {
    expect(redactText('cloning https://bot:s3cr3tvalue@git.example.test/repo.git')).toBe('cloning https://[redacted]git.example.test/repo.git');
  });

  it('should keep plain text when it holds no secret', () => {
    expect(redactText('verify passed on attempt 2')).toBe('verify passed on attempt 2');
  });

  it('should cut a long string when it exceeds the per-string limit', () => {
    expect(redactText('a'.repeat(600))).toBe(`${'a'.repeat(500)}…`);
  });
});

describe('redactPayload', () => {
  it('should drop the whole value when the key names a secret', () => {
    expect(redactPayload({ apiKey: 'plain', nested: { client_secret: 'x', Authorization: 'y', userEmail: 'z' } })).toEqual({
      apiKey: '[redacted]',
      nested: { client_secret: '[redacted]', Authorization: '[redacted]', userEmail: '[redacted]' },
    });
  });

  it('should redact strings inside arrays when the payload holds a list', () => {
    expect(redactPayload({ notes: ['ok', 'mail bob@example.test'] })).toEqual({ notes: ['ok', 'mail [redacted]'] });
  });

  it('should keep numbers and booleans when they are not secrets', () => {
    expect(redactPayload({ attempt: 2, passed: true, reason: null })).toEqual({ attempt: 2, passed: true, reason: null });
  });

  it('should return an empty object when no payload is given', () => {
    expect(redactPayload(undefined)).toEqual({});
  });

  it('should replace the payload with a size marker when it is too large to store', () => {
    expect(redactPayload({ a: 'x'.repeat(400), b: 'x'.repeat(400), c: 'x'.repeat(400), d: 'x'.repeat(400), e: 'x'.repeat(400), f: 'x'.repeat(400) })).toEqual({
      truncated: true,
      originalBytes: 2443,
    });
  });

  it('should cut nesting when the payload is deeper than the limit', () => {
    expect(redactPayload({ a: { b: { c: { d: { e: { f: { g: 1 } } } } } } })).toEqual({ a: { b: { c: { d: { e: { f: '[redacted]' } } } } } });
  });
});
