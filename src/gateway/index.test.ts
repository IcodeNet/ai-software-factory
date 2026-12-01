import { describe, expect, it } from 'vitest';
import { scaleSignalFor } from './index';

describe('scaleSignalFor', () => {
  it('should return nothing when no scale queue account is configured, keeping the gateway always on', () => {
    expect(scaleSignalFor({ SCALE_QUEUE_ACCOUNT: undefined, SCALE_QUEUE_NAME: 'factory-scale-signal' })).toBeUndefined();
  });

  it('should return a queue adapter once a scale queue account is configured', () => {
    expect(scaleSignalFor({ SCALE_QUEUE_ACCOUNT: 'facstore', SCALE_QUEUE_NAME: 'factory-scale-signal' })).toBeDefined();
  });
});
