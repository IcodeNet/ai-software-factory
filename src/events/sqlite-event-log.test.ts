import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeMockLogger } from '../logging/__mocks__/makeMockLogger.mock';
import { SQLiteMemoryStore } from '../memory/sqlite-store';
import { makeMockRunEventInput } from './__mocks__/makeMockRunEventInput.mock';
import { SqliteEventLog } from './sqlite-event-log';

const NOW = new Date('2026-10-22T12:00:00.000Z');

function openLog(dbPath: string): SqliteEventLog {
  let next = 0;
  return new SqliteEventLog(dbPath, makeMockLogger(), {
    now: () => NOW,
    newId: () => {
      next += 1;
      return `evt-${next}`;
    },
  });
}

describe('SqliteEventLog', () => {
  let tempDir: string;
  let dbPath: string;
  let log: SqliteEventLog;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'factory-events-'));
    dbPath = path.join(tempDir, 'factory.db');
    log = openLog(dbPath);
  });

  afterEach(() => {
    log.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('should store the event with a sequence number and an id when emit is called', () => {
    log.emit(makeMockRunEventInput({ type: 'run.started', step: undefined, payload: { source: 'generic-json' } }));

    expect(log.since(0, 10)).toEqual([
      { seq: 1, id: 'evt-1', type: 'run.started', runId: 'run-1', workflow: 'ticket-to-pr', timestamp: '2026-10-22T09:00:00.000Z', payload: { source: 'generic-json' } },
    ]);
  });

  it('should return every event of a run, including earlier ones, when the run touched the window', () => {
    log.emit(makeMockRunEventInput({ runId: 'run-1', timestamp: '2026-10-01T09:00:00.000Z' }));
    log.emit(makeMockRunEventInput({ runId: 'run-1', type: 'run.finished', step: undefined, outcome: 'succeeded', timestamp: '2026-10-21T09:00:00.000Z' }));
    log.emit(makeMockRunEventInput({ runId: 'run-2', timestamp: '2026-10-02T09:00:00.000Z' }));

    expect(log.runsTouchedBetween('2026-10-20T00:00:00.000Z', '2026-10-22T00:00:00.000Z', 100).map((event) => `${event.runId} ${event.type}`)).toEqual(['run-1 step.started', 'run-1 run.finished']);
  });

  it('should keep the newest events when a window holds more than the limit', () => {
    log.emit(makeMockRunEventInput({ runId: 'run-1', timestamp: '2026-10-21T09:00:00.000Z' }));
    log.emit(makeMockRunEventInput({ runId: 'run-2', timestamp: '2026-10-21T09:01:00.000Z' }));
    log.emit(makeMockRunEventInput({ runId: 'run-3', timestamp: '2026-10-21T09:02:00.000Z' }));

    expect(log.runsTouchedBetween('2026-10-20T00:00:00.000Z', '2026-10-22T00:00:00.000Z', 2).map((event) => event.runId)).toEqual(['run-2', 'run-3']);
  });

  it('should store the redacted payload when the payload holds a secret and an email', () => {
    log.emit(makeMockRunEventInput({ payload: { token: 'abc', note: 'asked carol@example.test' } }));

    expect(log.since(0, 10)[0]?.payload).toEqual({ token: '[redacted]', note: 'asked [redacted]' });
  });

  it('should never write the secret to the database files when the payload holds one', () => {
    log.emit(makeMockRunEventInput({ payload: { note: 'password=sample-not-real-9' } }));
    const files = fs.readdirSync(tempDir).map((name) => fs.readFileSync(path.join(tempDir, name)));

    expect(Buffer.concat(files).includes('sample-not-real-9')).toBe(false);
  });

  it('should reject the event and keep running when a step event has no step', () => {
    const logger = makeMockLogger();
    const warn = vi.spyOn(logger, 'warn');
    const strict = new SqliteEventLog(':memory:', logger);

    strict.emit(makeMockRunEventInput({ type: 'step.failed', step: undefined }));

    expect(strict.since(0, 10)).toEqual([]);
    expect(warn).toHaveBeenCalledWith({ eventType: 'step.failed', issues: ['step: is required for step.failed'] }, 'run event rejected');
    strict.close();
  });

  it('should reject a run.finished event when it has no outcome', () => {
    log.emit(makeMockRunEventInput({ type: 'run.finished', step: undefined }));

    expect(log.since(0, 10)).toEqual([]);
  });

  it('should not throw when the same event id is emitted twice', () => {
    log.emit(makeMockRunEventInput({ id: 'evt-fixed' }));

    expect(() => log.emit(makeMockRunEventInput({ id: 'evt-fixed' }))).not.toThrow();
    expect(log.since(0, 10)).toHaveLength(1);
  });

  it('should return only later events when a sequence number is given', () => {
    log.emit(makeMockRunEventInput({ step: 'triage' }));
    log.emit(makeMockRunEventInput({ step: 'recall' }));
    log.emit(makeMockRunEventInput({ step: 'implement' }));

    expect(log.since(1, 10).map((event) => event.step)).toEqual(['recall', 'implement']);
  });

  it('should notify a subscriber when an event is stored', () => {
    const listener = vi.fn();
    log.subscribe(listener);

    log.emit(makeMockRunEventInput());

    expect(listener).toHaveBeenCalledWith(expect.objectContaining({ seq: 1, type: 'step.started' }));
  });

  it('should stop notifying when the subscriber unsubscribes', () => {
    const listener = vi.fn();
    const unsubscribe = log.subscribe(listener);
    unsubscribe();

    log.emit(makeMockRunEventInput());

    expect(listener).not.toHaveBeenCalled();
  });

  it('should keep storing events when a subscriber throws', () => {
    log.subscribe(() => {
      throw new Error('listener broke');
    });

    log.emit(makeMockRunEventInput());

    expect(log.since(0, 10)).toHaveLength(1);
  });

  it('should summarise a finished run when its last event is run.finished', () => {
    log.emit(makeMockRunEventInput({ type: 'run.started', step: undefined, timestamp: '2026-10-22T09:00:00.000Z' }));
    log.emit(makeMockRunEventInput({ type: 'run.finished', step: undefined, outcome: 'succeeded', timestamp: '2026-10-22T09:05:00.000Z' }));

    expect(log.getRun('run-1')?.summary).toEqual({
      runId: 'run-1',
      workflow: 'ticket-to-pr',
      status: 'succeeded',
      startedAt: '2026-10-22T09:00:00.000Z',
      lastEventAt: '2026-10-22T09:05:00.000Z',
      eventCount: 2,
    });
  });

  it('should report a run as waiting when its last event is gate.waiting', () => {
    log.emit(makeMockRunEventInput({ type: 'gate.waiting', step: 'review' }));

    expect(log.getRun('run-1')?.summary.status).toBe('waiting');
  });

  it('should list the most recently active run first when there are several runs', () => {
    log.emit(makeMockRunEventInput({ runId: 'run-a' }));
    log.emit(makeMockRunEventInput({ runId: 'run-b' }));
    log.emit(makeMockRunEventInput({ runId: 'run-a', step: 'recall' }));

    expect(log.listRuns(10).map((run) => run.runId)).toEqual(['run-a', 'run-b']);
  });

  it('should return undefined when the run id is unknown', () => {
    expect(log.getRun('run-missing')).toBeUndefined();
  });

  it('should delete only events older than the retention window when purging', () => {
    log.emit(makeMockRunEventInput({ step: 'old', timestamp: '2026-09-01T00:00:00.000Z' }));
    log.emit(makeMockRunEventInput({ step: 'new', timestamp: '2026-10-20T00:00:00.000Z' }));

    expect(log.purgeExpired(30)).toBe(1);
    expect(log.since(0, 10).map((event) => event.step)).toEqual(['new']);
  });

  it('should keep both stores working when the event log shares a file with the lesson store', () => {
    const memory = new SQLiteMemoryStore(dbPath);
    memory.recordEpisode({ id: 'ep-1', category: 'test_failure_self_healed', triggerSignature: 'sig', contextSummary: 'ctx', failureReason: 'reason here', remedy: 'remedy here' });
    log.emit(makeMockRunEventInput());

    expect(memory.retrieveRelevantMemories('remedy', 1)).toHaveLength(1);
    expect(log.since(0, 10)).toHaveLength(1);
    memory.close();
  });

  it('should keep earlier events when the file is opened again', () => {
    log.emit(makeMockRunEventInput());
    log.close();
    log = openLog(dbPath);

    expect(log.since(0, 10)).toHaveLength(1);
  });
});
