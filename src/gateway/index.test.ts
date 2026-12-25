import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { NotifyPort } from '../ports/notify';
import { scaleSignalFor, webhookPlanOptions } from './index';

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

describe('gateway: the inbound AEEP route\'s server timeouts', () => {
  // main() cannot be run in a unit test (see above), so this reads the source: it fails if the line that applies the
  // receive and request timeouts is removed, applied to something other than the listening server, no longer depends
  // on the composition being on, or moved ahead of the server being created.
  // Block comments (/* ... */) and line comments (// ...) are removed first, so a commented-out copy of the line does
  // not count. index.ts has no '/*' or '//' inside a string, so this simple removal is safe for it.
  const code = readFileSync(path.join(__dirname, 'index.ts'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');

  it('should apply the timeouts to the listening server only when the AEEP composition is on', () => {
    // Anchored to the start of a line (after indentation), so the line must be code of its own.
    const line = /^[ \t]*if \(aeep\.status === 'on'\) limitAeepInboundServerTimes\(server\);/gm;
    const found = [...code.matchAll(line)];
    expect(found).toHaveLength(1);
    expect(code.match(/limitAeepInboundServerTimes\(/g)).toHaveLength(1);
    // The server must be found first, or the order check below would compare against -1 and check nothing.
    const listen = code.indexOf('const server = app.listen(');
    expect(listen).toBeGreaterThanOrEqual(0);
    expect(found[0]?.index).toBeGreaterThan(listen);
  });
});

describe('webhookPlanOptions', () => {
  const gates = { open: vi.fn(), latestFor: vi.fn(), get: vi.fn(), resumePoint: vi.fn() };
  const notifier: NotifyPort = { id: 'fake', send: vi.fn() };

  it('should give no plan options and build no notifier when factory.json does not switch the stage on', () => {
    const notify = vi.fn(() => notifier);

    expect([webhookPlanOptions(undefined, { gates, gateExpiryHours: 72, notify }), notify.mock.calls.length]).toEqual([undefined, 0]);
  });

  it('should use GATE_EXPIRY_HOURS for the gate when the plan section sets no expiry', () => {
    expect(webhookPlanOptions({ maxAttempts: 2, maxRevisions: 1 }, { gates, gateExpiryHours: 72, notify: () => notifier })).toEqual({ maxAttempts: 2, gate: { store: gates, expiryHours: 72, notify: notifier, round: { revision: 0, maxRevisions: 1 } } });
  });

  it('should use the plan section expiry when it sets one', () => {
    expect(webhookPlanOptions({ maxAttempts: 1, maxRevisions: 1, expiryHours: 48 }, { gates, gateExpiryHours: 72, notify: () => notifier })?.gate?.expiryHours).toBe(48);
  });
});
