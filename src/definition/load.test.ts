import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadDefinition, parseDefinition } from './load';

const tempFile = (name: string, content: string) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-definition-'));
  const file = path.join(dir, name);
  fs.writeFileSync(file, content);
  return file;
};

describe('loadDefinition', () => {
  it('should return the definition when the example file is read', () => {
    const result = loadDefinition(path.join(__dirname, '..', '..', 'examples', 'factory', 'factory.example.json'));

    expect(result).toMatchObject({ ok: true, definition: { schemaVersion: 1, name: 'acme-widgets' } });
  });

  it('should give the SHA-256 of the bytes it read when the file is valid', () => {
    expect(loadDefinition(tempFile('factory.json', '{"schemaVersion":1,"name":"acme-widgets"}'))).toEqual({ ok: true, definition: { schemaVersion: 1, name: 'acme-widgets' }, sha256: '0c6f22c4abdb603bdf770be0bd403159f23f18837578cc4495918f859ff644b1' });
  });

  it('should report file not found when the file is missing', () => {
    expect(loadDefinition(path.join(os.tmpdir(), 'no-such-factory-definition.json'))).toEqual({ ok: false, problems: ['(root): file not found'] });
  });

  it('should refuse the path when it is a folder', () => {
    expect(loadDefinition(os.tmpdir())).toEqual({ ok: false, problems: ['(root): not a regular file (links and folders are refused)'] });
  });

  it('should refuse the file when it is larger than 64 KB', () => {
    const file = tempFile('factory.json', `{"schemaVersion":1,"name":"acme-widgets","description":"${'a'.repeat(70_000)}"}`);

    expect(loadDefinition(file)).toEqual({ ok: false, problems: ['(root): file is 70058 bytes; the limit is 65536'] });
  });

  it('should name each field path when the file has problems', () => {
    const file = tempFile('factory.json', '{"schemaVersion":1,"name":"acme-widgets","intake":{"sources":["fax"]},"extra":true}');

    const result = loadDefinition(file);

    expect(result).toEqual({ ok: false, problems: ['intake.sources.0: Invalid option: expected one of "generic-json"|"file"|"github-issues"|"sentry"|"incident-io"|"slack"|"teams"|"jira"|"azure-devops-boards"', '(root): Unrecognized key: "extra"'] });
  });
});

describe('parseDefinition', () => {
  it('should keep only the position when the JSON is broken', () => {
    expect(parseDefinition('{"name": invented-secret-value}')).toEqual({ ok: false, problems: ['(root): not valid JSON'] });
  });

  it('should give the line and column when the parser knows them', () => {
    expect(parseDefinition('{"a": 1,}')).toEqual({ ok: false, problems: ['(root): not valid JSON at position 8 (line 1 column 9)'] });
  });
});
