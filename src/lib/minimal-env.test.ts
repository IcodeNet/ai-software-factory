import { describe, expect, it } from 'vitest';
import { minimalEnv } from './minimal-env';

describe('minimalEnv', () => {
  it('should keep only PATH and HOME when the parent holds a secret', () => {
    expect(minimalEnv({ PATH: '/bin', HOME: '/home/ann', WEBHOOK_SECRET: 'test-webhook-secret-value' })).toEqual({ PATH: '/bin', HOME: '/home/ann' });
  });

  it('should fall back to safe defaults when the parent has no PATH or HOME', () => {
    expect(minimalEnv({})).toEqual({ PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/tmp' });
  });
});
