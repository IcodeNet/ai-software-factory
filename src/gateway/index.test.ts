import { readFileSync } from 'node:fs';
import path from 'node:path';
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

describe('gateway shutdown order', () => {
  // main() starts a server and registers signal handlers, so it cannot be imported and run in a unit test. This reads the source
  // instead: it fails if the exporter's close is removed, or moved ahead of the local work it must follow or behind the closes it must precede.
  const source = readFileSync(path.join(__dirname, 'index.ts'), 'utf8');
  const shutdown = source.slice(source.indexOf('const shutdown = async'));

  it('should wait for the trace exporter to flush during shutdown', () => {
    expect(shutdown).toContain('await otel?.close();');
  });

  it('should flush traces after the in-flight jobs finish and before the cost sink, event log and memory close', () => {
    const at = (text: string) => shutdown.indexOf(text);
    expect(at('await queue.close(')).toBeGreaterThan(-1);
    expect(at('await otel?.close();')).toBeGreaterThan(at('await queue.close('));
    expect(at('await otel?.close();')).toBeLessThan(at('cost.close();'));
    expect(at('await otel?.close();')).toBeLessThan(at('intake.close();'));
    expect(at('await otel?.close();')).toBeLessThan(at('memory.close();'));
  });
});
