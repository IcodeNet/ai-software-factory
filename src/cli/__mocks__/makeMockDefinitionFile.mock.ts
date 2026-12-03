import fs from 'node:fs';
import path from 'node:path';

/** Writes an invented Acme Widgets factory.json into cwd that sets CHANGE_RISK_MODE=note and nothing else. */
export function makeMockDefinitionFile(cwd: string, content = '{"schemaVersion":1,"name":"acme-widgets","limits":{"changeRisk":"note"}}'): string {
  const file = path.join(cwd, 'factory.json');
  fs.writeFileSync(file, content);
  return file;
}
