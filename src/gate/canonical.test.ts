import { describe, expect, it } from 'vitest';
import { canonicalJson, hashPayload } from './canonical';
import { redactGatePayload } from './redact';

describe('canonicalJson', () => {
  it('should sort keys at every level when objects are nested', () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: [3, { f: 4, e: 5 }] } })).toBe('{"a":{"c":[3,{"e":5,"f":4}],"d":2},"b":1}');
  });

  it('should give the same hash when only the key order differs', () => {
    expect(hashPayload({ a: 1, b: 2 })).toBe(hashPayload({ b: 2, a: 1 }));
  });
});

describe('redactGatePayload', () => {
  it('should drop the whole value when a key names a secret', () => {
    expect(redactGatePayload({ apiKey: 'abc', nested: { session_id: 'xyz', note: 'fine' } })).toEqual({ apiKey: '[redacted]', nested: { session_id: '[redacted]', note: 'fine' } });
  });

  it('should mask emails and URL credentials when they appear in free text', () => {
    expect(redactGatePayload({ text: 'mail sam@example.test via https://user:pass@host.example.test/x' })).toEqual({ text: 'mail [redacted] via https://[redacted]host.example.test/x' });
  });
});
