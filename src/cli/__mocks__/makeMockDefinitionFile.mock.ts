import fs from 'node:fs';
import path from 'node:path';

/** Writes an invented Acme Widgets definition (factory.json unless named) into cwd that sets CHANGE_RISK_MODE=note and nothing else. */
export function makeMockDefinitionFile(cwd: string, content = '{"schemaVersion":1,"name":"acme-widgets","limits":{"changeRisk":"note"}}', name = 'factory.json'): string {
  const file = path.join(cwd, name);
  fs.writeFileSync(file, content);
  return file;
}
