import { describe, expect, it } from 'vitest';
import { maskPhoneNumbers, maskSignalText } from './privacy';

describe('maskSignalText', () => {
  it('should mask emails and phone numbers when both appear', () => {
    expect(maskSignalText('Call +44 20 7946 0958 or write to ops@supplier.example.test today.')).toBe('Call [redacted] or write to [redacted] today.');
  });

  it('should mask a bearer token when one is pasted into chat', () => {
    expect(maskSignalText('use Bearer abcdefghijklmnopqrstuvwxyz123456 for now')).toBe('use [redacted] for now');
  });

  it('should cut the text to a short excerpt when it is long', () => {
    expect(maskSignalText('a'.repeat(600))).toHaveLength(501);
  });
});

describe('maskPhoneNumbers', () => {
  it('should leave a date and time alone when no phone number is present', () => {
    expect(maskPhoneNumbers('Meeting on 2026-10-01 09:30 in room 4.')).toBe('Meeting on 2026-10-01 09:30 in room 4.');
  });

  it('should mask a number written with dashes when it has ten digits', () => {
    expect(maskPhoneNumbers('ring 555-010-4477 later')).toBe('ring [redacted] later');
  });
});
