import fs from 'node:fs';
import path from 'node:path';

const MAX_TEMPLATE_FILE_BYTES = 16 * 1024;

export interface PrTemplate {
  name: string;
  /** Raw markdown, with `{{placeholder}}` tokens the caller fills in. */
  body: string;
}

/** A PR_TEMPLATE name that does not exist as `<dir>/<name>.md`, or an unreadable directory. */
export class PrTemplateLoadError extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = 'PrTemplateLoadError';
  }
}

/** Every template file in the directory, one per `.md` file (excluding `readme.md`), sorted by name. */
export function listPrTemplates(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.md') && entry.name.toLowerCase() !== 'readme.md')
    .map((entry) => path.basename(entry.name, '.md'))
    .sort();
}

/** Reads the named template from the directory. Throws when the directory or the file is missing, so a typo in PR_TEMPLATE is not silently ignored. */
export function loadPrTemplate(dir: string, name: string): PrTemplate {
  const file = path.join(dir, `${name}.md`);
  if (!fs.existsSync(file)) throw new PrTemplateLoadError(`PR template ${name} not found in ${dir} (looked for ${file})`);
  const size = fs.statSync(file).size;
  if (size > MAX_TEMPLATE_FILE_BYTES) throw new PrTemplateLoadError(`PR template file ${file} is ${size} bytes; the limit is ${MAX_TEMPLATE_FILE_BYTES}`);
  return { name, body: fs.readFileSync(file, 'utf8') };
}
