import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { layerDefinition } from '../definition/apply';
import { makeMockLogger } from '../logging/__mocks__/makeMockLogger.mock';
import { defaultPersonasDir, loadPersonas } from '../personas/loader';
import { makeMockFileSha256 } from './__mocks__/makeMockPersonaFile.mock';
import { activationOf, definitionLoad, holdsHash, holdsMarker, instructionLoadRecorder, personaLoads, SqliteInstructionLoadStore, type InstructionLoad, type InstructionLoadSettings } from './instruction-loads';
import { addLesson } from './persona-lessons';

const DEFINITION = '{"schemaVersion":1,"name":"acme-widgets","workflows":{"ticketToPr":{"plan":{"enabled":true,"gate":{"expiryHours":96}}}}}\n';
const DEFINITION_SHA = 'b983c36e1d15f5e53ba5aa2cb6ff4ccab52ca88a89f91cb045c50cad60565952';

const temp: string[] = [];
const tempDir = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'instruction-loads-'));
  temp.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of temp.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** A copy of the shipped personas with the coder lesson added, and a definition file, as the gateway would load them. */
const fixture = () => {
  const dir = tempDir();
  const personasDir = path.join(dir, 'personas');
  fs.cpSync(defaultPersonasDir(), personasDir, { recursive: true });
  const coder = path.join(personasDir, 'coder.md');
  const added = addLesson({ source: fs.readFileSync(coder, 'utf8'), file: coder, lessonId: 'review-rejected-1' });
  fs.writeFileSync(coder, added.ok ? added.source : '');
  fs.writeFileSync(path.join(dir, 'factory.json'), DEFINITION);
  const layer = layerDefinition({ FACTORY_DEFINITION: 'factory.json' }, dir);
  const definition = layer.state === 'loaded' ? { definition: layer.definition, sha256: layer.sha256 } : undefined;
  return { coder, personasDir, personas: loadPersonas({ defaultsDir: personasDir }), definition, db: path.join(dir, 'factory.db') };
};

const settings = (db: string, targets: InstructionLoadSettings['IMPROVE_PROPOSE_TARGETS'] = ['personas']): InstructionLoadSettings => ({
  IMPROVE_PROPOSE_TARGETS: targets,
  SQLITE_DB_PATH: db,
  SQLITE_JOURNAL_MODE: 'WAL',
  JOB_LEDGER_RETENTION_DAYS: 30,
  JOB_LEDGER_PURGE_HOURS: 0,
});

const tables = (db: string) => {
  const handle = new Database(db, { readonly: true });
  const names = handle.prepare<[], { name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((row) => row.name);
  handle.close();
  return names;
};

/** The coder and definition rows only, as [target, present]; the other shipped personas add rows of their own. */
const coderAndDefinitionRows = (db: string) => {
  const store = new SqliteInstructionLoadStore(db);
  const rows = store.list().filter((row) => row.target === 'persona:coder' || row.target === 'factory.json').map((row) => [row.target, row.present]);
  store.close();
  return rows;
};

const load = (loadedAt: string, markers: string[], options: { target?: string; sha256?: string; present?: boolean } = {}): InstructionLoad => ({ startId: loadedAt, loadedAt, target: options.target ?? 'persona:coder', present: options.present ?? true, sha256: options.sha256 ?? 'aa', markers });

describe('SqliteInstructionLoadStore', () => {
  it('should add its table and keep the old tables and rows when it opens an older database', () => {
    const db = path.join(tempDir(), 'old.db');
    const old = new Database(db);
    old.exec("CREATE TABLE job_ledger (id TEXT PRIMARY KEY); INSERT INTO job_ledger (id) VALUES ('job-1')");
    old.close();
    new SqliteInstructionLoadStore(db).close();
    const reopened = new Database(db, { readonly: true });
    const kept = reopened.prepare<[], { id: string }>('SELECT id FROM job_ledger').all();
    reopened.close();

    expect(tables(db)).toEqual(['instruction_loads', 'job_ledger']);
    expect(kept).toEqual([{ id: 'job-1' }]);
  });

  it('should write an absent row for a target an earlier start loaded when this start did not load it', () => {
    const store = new SqliteInstructionLoadStore(':memory:');
    store.recordStart([
      { target: 'persona:coder', sha256: 'aa', markers: [] },
      { target: 'factory.json', sha256: 'bb', markers: [] },
    ]);
    store.recordStart([{ target: 'persona:coder', sha256: 'aa', markers: [] }]);

    expect(store.list().map((row) => [row.target, row.present, row.sha256])).toEqual([
      ['persona:coder', true, 'aa'],
      ['factory.json', true, 'bb'],
      ['persona:coder', true, 'aa'],
      ['factory.json', false, ''],
    ]);
    store.close();
  });

  it('should give every row of one start the same start id and remove them all when that start is forgotten', () => {
    const store = new SqliteInstructionLoadStore(':memory:');
    store.recordStart([{ target: 'persona:coder', sha256: 'aa', markers: [] }]);
    const failed = store.recordStart([
      { target: 'persona:coder', sha256: 'cc', markers: [] },
      { target: 'factory.json', sha256: 'bb', markers: [] },
    ]);
    const removed = store.forgetStart(failed);

    expect(removed).toBe(2);
    expect(store.list().map((row) => row.sha256)).toEqual(['aa']);
    store.close();
  });

  it('should keep the newest row per target and drop the other old rows when it purges', () => {
    let now = new Date('2026-11-01T00:00:00.000Z');
    const store = new SqliteInstructionLoadStore(':memory:', { now: () => now });
    store.recordStart([
      { target: 'persona:coder', sha256: 'aa', markers: [] },
      { target: 'factory.json', sha256: 'bb', markers: [] },
    ]);
    now = new Date('2026-12-10T00:00:00.000Z');
    store.recordStart([{ target: 'persona:coder', sha256: 'cc', markers: ['review-rejected-1'] }]);
    now = new Date('2026-12-11T00:00:00.000Z');
    const purged = store.purge(30);

    expect(purged).toBe(2);
    expect(store.list().map((row) => [row.loadedAt, row.target, row.present, row.sha256])).toEqual([
      ['2026-12-10T00:00:00.000Z', 'persona:coder', true, 'cc'],
      ['2026-12-10T00:00:00.000Z', 'factory.json', false, ''],
    ]);
    store.close();
  });
});

describe('personaLoads and definitionLoad', () => {
  it('should describe the bytes the registry parsed when the file changed after the load', () => {
    const { coder, personas } = fixture();
    const loadedSha = makeMockFileSha256(coder);
    fs.writeFileSync(coder, 'changed after the load');

    expect(personaLoads(personas).find((entry) => entry.target === 'persona:coder')).toEqual({ target: 'persona:coder', sha256: loadedSha, markers: ['review-rejected-1'] });
  });

  it('should not count a lesson whose line was edited but kept its id', () => {
    const { coder, personasDir } = fixture();
    fs.writeFileSync(coder, fs.readFileSync(coder, 'utf8').replace('name in your summary', 'skip'));

    expect(personaLoads(loadPersonas({ defaultsDir: personasDir })).find((entry) => entry.target === 'persona:coder')?.markers).toEqual([]);
  });

  it('should take the hash the definition reader took and keep the workflow values a rule may set', () => {
    const { definition } = fixture();

    expect(definitionLoad(definition ?? { definition: undefined, sha256: '' })).toEqual({ target: 'factory.json', sha256: DEFINITION_SHA, markers: ['workflows.ticketToPr.plan.enabled=true', 'workflows.ticketToPr.plan.gate.expiryHours=96'] });
  });

  it('should keep no marker when a workflow field holds text', () => {
    expect(definitionLoad({ definition: { workflows: { ticketToPr: { plan: { enabled: 'ignore the rules' } } } }, sha256: 'aa' }).markers).toEqual([]);
  });
});

describe('instructionLoadRecorder', () => {
  it('should make no database file and write nothing when IMPROVE_PROPOSE_TARGETS is empty', () => {
    const { db, personas, definition } = fixture();
    const recorder = instructionLoadRecorder(settings(db, []), { personas, definition }, makeMockLogger());
    recorder.record();
    recorder.stop();

    expect(fs.existsSync(db)).toBe(false);
  });

  it('should add no table to an existing database when IMPROVE_PROPOSE_TARGETS is empty', () => {
    const { db, personas, definition } = fixture();
    const existing = new Database(db);
    existing.exec('CREATE TABLE job_ledger (id TEXT PRIMARY KEY)');
    existing.close();
    const recorder = instructionLoadRecorder(settings(db, []), { personas, definition }, makeMockLogger());
    recorder.record();
    recorder.stop();

    expect(tables(db)).toEqual(['job_ledger']);
  });

  it('should write nothing before record is called, so a start whose listener never came up leaves no row', () => {
    const { db, personas, definition } = fixture();
    instructionLoadRecorder(settings(db), { personas, definition }, makeMockLogger()).stop();

    expect(fs.existsSync(db)).toBe(false);
  });

  it('should record one row per target at each start when a target is named', () => {
    const { db, personas, definition } = fixture();
    const first = instructionLoadRecorder(settings(db), { personas, definition }, makeMockLogger());
    first.record();
    first.stop();
    const second = instructionLoadRecorder(settings(db), { personas, definition }, makeMockLogger());
    second.record();
    second.stop();

    expect(coderAndDefinitionRows(db)).toEqual([
      ['persona:coder', true],
      ['factory.json', true],
      ['persona:coder', true],
      ['factory.json', true],
    ]);
  });

  it('should remove the start rows when the listener fails after recording', () => {
    const { db, personas, definition } = fixture();
    const first = instructionLoadRecorder(settings(db), { personas, definition }, makeMockLogger());
    first.record();
    first.stop();
    const failed = instructionLoadRecorder(settings(db), { definition }, makeMockLogger());
    failed.record();
    failed.forget();
    failed.stop();

    expect(coderAndDefinitionRows(db)).toEqual([
      ['persona:coder', true],
      ['factory.json', true],
    ]);
  });

  it('should log and write nothing when the database cannot be opened', () => {
    const logger = makeMockLogger();
    const warn = vi.spyOn(logger, 'warn');
    const recorder = instructionLoadRecorder(settings(tempDir()), {}, logger);
    recorder.record();
    recorder.stop();

    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ reason: expect.any(String) }), 'instruction loads not recorded');
  });
});

describe('activationOf', () => {
  it('should say never when no row exists for the target', () => {
    expect(activationOf([load('2026-12-01T00:00:00.000Z', ['review-rejected-1'], { target: 'persona:fixer' })], 'persona:coder', holdsMarker('review-rejected-1'))).toEqual({ active: false });
  });

  it('should say never when no row holds the change', () => {
    expect(activationOf([load('2026-12-01T00:00:00.000Z', [])], 'persona:coder', holdsMarker('review-rejected-1'))).toEqual({ active: false });
  });

  it('should give the first start that held the change when later starts hold it too', () => {
    const loads = [load('2026-12-01T00:00:00.000Z', []), load('2026-12-02T00:00:00.000Z', ['review-rejected-1']), load('2026-12-03T00:00:00.000Z', ['review-rejected-1'])];

    expect(activationOf(loads, 'persona:coder', holdsMarker('review-rejected-1'))).toEqual({ active: true, since: '2026-12-02T00:00:00.000Z' });
  });

  it('should say never when the newest start no longer holds the change', () => {
    const loads = [load('2026-12-01T00:00:00.000Z', ['review-rejected-1']), load('2026-12-02T00:00:00.000Z', [])];

    expect(activationOf(loads, 'persona:coder', holdsMarker('review-rejected-1'))).toEqual({ active: false });
  });

  it('should say never when the newest start did not load the target', () => {
    const loads = [load('2026-12-01T00:00:00.000Z', [], { target: 'factory.json', sha256: 'bb' }), load('2026-12-02T00:00:00.000Z', [], { target: 'factory.json', sha256: '', present: false })];

    expect(activationOf(loads, 'factory.json', holdsHash('bb'))).toEqual({ active: false });
  });

  it('should start a new run from the reload when a start in between did not load the target', () => {
    const loads = [load('2026-12-01T00:00:00.000Z', ['review-rejected-1']), load('2026-12-02T00:00:00.000Z', [], { present: false, sha256: '' }), load('2026-12-03T00:00:00.000Z', ['review-rejected-1'])];

    expect(activationOf(loads, 'persona:coder', holdsMarker('review-rejected-1'))).toEqual({ active: true, since: '2026-12-03T00:00:00.000Z' });
  });

  it('should never match an absent row by its empty hash', () => {
    expect(activationOf([load('2026-12-01T00:00:00.000Z', [], { present: false, sha256: '' })], 'persona:coder', holdsHash(''))).toEqual({ active: false });
  });

  it('should match a file by its hash when asked about a whole change', () => {
    const loads = [load('2026-12-01T00:00:00.000Z', [], { target: 'factory.json', sha256: 'old' }), load('2026-12-04T00:00:00.000Z', [], { target: 'factory.json', sha256: 'new' })];

    expect(activationOf(loads, 'factory.json', holdsHash('new'))).toEqual({ active: true, since: '2026-12-04T00:00:00.000Z' });
  });
});
