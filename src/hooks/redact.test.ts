import { describe, expect, it } from 'vitest';
import { makeMockWorkEvent } from '../workflows/__mocks__/makeMockWorkEvent.mock';
import { redactText, redactWorkEvent } from './redact';

describe('redactText', () => {
  it('should mask an email address when the text holds one', () => {
    expect(redactText('mail ada@example.test now')).toBe('mail [redacted] now');
  });

  it('should keep the key and mask the value when the text holds a key=value secret', () => {
    expect(redactText('password: hunter22')).toBe('password: [redacted]');
  });

  it('should mask a bearer token when the text holds one', () => {
    expect(redactText('Authorization: Bearer abcdefghijklmnopqrstuvwxyz')).toBe('Authorization: [redacted]');
  });

  it('should leave plain text unchanged when nothing is sensitive', () => {
    expect(redactText('greet returns Hello')).toBe('greet returns Hello');
  });
});

describe('redactWorkEvent', () => {
  it('should drop the raw payload and mark the event redacted when it redacts', () => {
    const redacted = redactWorkEvent(makeMockWorkEvent({ raw: { token: 'x' } }));

    expect(redacted).not.toHaveProperty('raw');
    expect(redacted.redacted).toBe(true);
  });

  it('should freeze the links when it redacts', () => {
    const redacted = redactWorkEvent(makeMockWorkEvent({ links: [{ rel: 'origin', url: 'https://tracker.example.test/PROJ-1' }] }));

    expect(Object.isFrozen(redacted.links)).toBe(true);
  });
});
