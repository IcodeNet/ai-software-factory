import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeMockLogger } from '../logging/__mocks__/makeMockLogger.mock';
import { parsePersona } from '../personas/loader';
import { makeMockPersonaFile } from './__mocks__/makeMockPersonaFile.mock';
import { activationOf, definitionLoad, holdsHash, holdsMarker, personaLoads, recordInstructionLoads, SqliteInstructionLoadStore, type InstructionLoad, type InstructionLoadSettings } from './instruction-loads';

const DEFINITION = '{"schemaVersion":1,"name":"acme-widgets","workflows":{"ticketToPr":{"plan":{"enabled":true,"gate":{"expiryHours":96}}}}}\n';
const DEFINITION_SHA = 'b983c36e1d15f5e53ba5aa2cb6ff4ccab52ca88a89f91cb045c50cad60565952';
const CODER = makeMockPersonaFile({ body: 'Change only what the ticket needs.\n\n## Lessons from failures\n\n- [review-rejected-1] Compare.\n- [person-1] A line a person wrote.' });
const CODER_SHA = 'a18132a571520c76ad9c36db14d8603501389a6d5c203f7393cf71f3bb12e3da';

const temp: string[] = [];
const tempDir = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'instruction-loads-'));
  temp.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of temp.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** A personas folder holding one coder file, the registry that loaded it, and a definition file. */
const fixture = () => {
  const dir = tempDir();
  fs.mkdirSync(path.join(dir, 'personas'));
  fs.writeFileSync(path.join(dir, 'personas', 'coder.md'), CODER);
  fs.writeFileSync(path.join(dir, 'factory.json'), DEFINITION);
  const persona = parsePersona(CODER, 'coder.md');
  const registry = { list: () => [persona], originOf: () => 'default' as const };
  return { dir, registry, db: path.join(dir, 'factory.db'), personasDir: path.join(dir, 'personas'), definitionFile: path.join(dir, 'factory.json') };
};

const settings = (db: string, personasDir: string, targets: InstructionLoadSettings['IMPROVE_PROPOSE_TARGETS'] = ['personas']): InstructionLoadSettings => ({
  IMPROVE_PROPOSE_TARGETS: targets,
  SQLITE_DB_PATH: db,
  SQLITE_JOURNAL_MODE: 'WAL',
  PERSONAS_DIR: personasDir,
  PERSONAS_PROJECT_DIR: undefined,
  JOB_LEDGER_RETENTION_DAYS: 30,
  JOB_LEDGER_PURGE_HOURS: 0,
});

const tables = (db: string) => {
  const handle = new Database(db, { readonly: true });
  const names = handle.prepare<[], { name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((row) => row.name);
  handle.close();
  return names;
};

const load = (loadedAt: string, markers: string[], target = 'persona:coder', sha256 = 'aa'): InstructionLoad => ({ loadedAt, target, sha256, markers });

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

  it('should keep the newest row per target and drop the other old rows when it purges', () => {
    let now = new Date('2026-11-01T00:00:00.000Z');
    const store = new SqliteInstructionLoadStore(':memory:', { now: () => now });
    store.record([
      { target: 'persona:coder', sha256: 'aa', markers: [] },
      { target: 'factory.json', sha256: 'bb', markers: [] },
    ]);
    now = new Date('2026-12-10T00:00:00.000Z');
    store.record([{ target: 'persona:coder', sha256: 'cc', markers: ['review-rejected-1'] }]);
    now = new Date('2026-12-11T00:00:00.000Z');
    const purged = store.purge(30);

    expect(purged).toBe(1);
    expect(store.list()).toEqual([
      { loadedAt: '2026-11-01T00:00:00.000Z', target: 'factory.json', sha256: 'bb', markers: [] },
      { loadedAt: '2026-12-10T00:00:00.000Z', target: 'persona:coder', sha256: 'cc', markers: ['review-rejected-1'] },
    ]);
    store.close();
  });
});

describe('personaLoads and definitionLoad', () => {
  it('should hash the persona file and list only the table lesson ids it holds', () => {
    const { registry, personasDir } = fixture();

    expect(personaLoads(registry, { defaultsDir: personasDir })).toEqual([{ target: 'persona:coder', sha256: CODER_SHA, markers: ['review-rejected-1'] }]);
  });

  it('should read the project copy when the project file won', () => {
    const { dir, registry, personasDir } = fixture();
    fs.mkdirSync(path.join(dir, 'project'));
    fs.writeFileSync(path.join(dir, 'project', 'coder.md'), CODER);
    fs.writeFileSync(path.join(personasDir, 'coder.md'), 'a different default');

    expect(personaLoads({ ...registry, originOf: () => 'project' }, { defaultsDir: personasDir, projectDir: path.join(dir, 'project') })[0]?.sha256).toBe(CODER_SHA);
  });

  it('should hash the definition and keep the workflow values a rule may set', () => {
    const { definitionFile } = fixture();

    expect(definitionLoad(definitionFile)).toEqual({ target: 'factory.json', sha256: DEFINITION_SHA, markers: ['workflows.ticketToPr.plan.enabled=true', 'workflows.ticketToPr.plan.gate.expiryHours=96'] });
  });

  it('should keep no marker when a workflow field holds text', () => {
    const file = path.join(tempDir(), 'factory.json');
    fs.writeFileSync(file, '{"workflows":{"ticketToPr":{"plan":{"enabled":"ignore the rules"}}}}');

    expect(definitionLoad(file).markers).toEqual([]);
  });
});

describe('recordInstructionLoads', () => {
  it('should make no database file and write nothing when IMPROVE_PROPOSE_TARGETS is empty', () => {
    const { registry, db, personasDir, definitionFile } = fixture();
    recordInstructionLoads(settings(db, personasDir, []), { personas: registry, definitionFile }, makeMockLogger())();

    expect(fs.existsSync(db)).toBe(false);
  });

  it('should add no table to an existing database when IMPROVE_PROPOSE_TARGETS is empty', () => {
    const { registry, db, personasDir, definitionFile } = fixture();
    const existing = new Database(db);
    existing.exec('CREATE TABLE job_ledger (id TEXT PRIMARY KEY)');
    existing.close();
    recordInstructionLoads(settings(db, personasDir, []), { personas: registry, definitionFile }, makeMockLogger())();

    expect(tables(db)).toEqual(['job_ledger']);
  });

  it('should record one row per target at each start when a target is named', () => {
    const { registry, db, personasDir, definitionFile } = fixture();
    recordInstructionLoads(settings(db, personasDir), { personas: registry, definitionFile }, makeMockLogger())();
    recordInstructionLoads(settings(db, personasDir), { personas: registry, definitionFile }, makeMockLogger())();
    const store = new SqliteInstructionLoadStore(db);
    const rows = store.list().map((row) => [row.target, row.sha256]);
    store.close();

    expect(rows).toEqual([
      ['persona:coder', CODER_SHA],
      ['factory.json', DEFINITION_SHA],
      ['persona:coder', CODER_SHA],
      ['factory.json', DEFINITION_SHA],
    ]);
  });

  it('should log and carry on when a file cannot be read', () => {
    const { registry, db, personasDir } = fixture();
    const logger = makeMockLogger();
    const warn = vi.spyOn(logger, 'warn');
    const stop = recordInstructionLoads(settings(db, personasDir), { personas: registry, definitionFile: path.join(personasDir, 'missing.json') }, logger);
    stop();

    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ reason: expect.stringContaining('missing.json') }), 'instruction loads not recorded');
  });
});

describe('activationOf', () => {
  it('should say never when no row exists for the target', () => {
    expect(activationOf([load('2026-12-01T00:00:00.000Z', ['review-rejected-1'], 'persona:fixer')], 'persona:coder', holdsMarker('review-rejected-1'))).toEqual({ active: false });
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

  it('should start again from the later start when the change was removed and came back', () => {
    const loads = [load('2026-12-01T00:00:00.000Z', ['review-rejected-1']), load('2026-12-02T00:00:00.000Z', []), load('2026-12-03T00:00:00.000Z', ['review-rejected-1'])];

    expect(activationOf(loads, 'persona:coder', holdsMarker('review-rejected-1'))).toEqual({ active: true, since: '2026-12-03T00:00:00.000Z' });
  });

  it('should match a file by its hash when asked about a whole change', () => {
    const loads = [load('2026-12-01T00:00:00.000Z', [], 'factory.json', 'old'), load('2026-12-04T00:00:00.000Z', [], 'factory.json', 'new')];

    expect(activationOf(loads, 'factory.json', holdsHash('new'))).toEqual({ active: true, since: '2026-12-04T00:00:00.000Z' });
  });
});
