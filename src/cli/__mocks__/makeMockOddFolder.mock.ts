import fs from 'node:fs';
import path from 'node:path';

/** A space, a single quote and `$` in one name: a Fix line that does not quote its path breaks when pasted. */
export const ODD_FOLDER_NAME = "acme widgets o'brien $HOME";

/** Makes the odd-named folder inside `parent` and returns its path. */
export function makeMockOddFolder(parent: string): string {
  const dir = path.join(parent, ODD_FOLDER_NAME);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
