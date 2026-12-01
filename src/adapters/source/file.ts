import fs from 'node:fs';
import path from 'node:path';
import type { Logger } from '../../logging/logger';
import { SourceAuthError, SourcePayloadError, type CollectQuery, type LabelledWorkEvent, type SourcePort } from '../../ports/source';
import { parseGenericJson } from './generic-json';
import { nowIso } from './shared';

export const FILE_SOURCE_ID = 'file';

export const MAX_DROP_FILE_BYTES = 256 * 1024;

const PROJECT_PATTERN = /^[A-Za-z0-9._-]{1,100}$/;

export interface FileSourceOptions {
  /** Root drop folder; each allowed project reads `<dir>/<project>/*.json`. */
  dir: string;
  /** Allow-list. A query for any other project is refused, so a caller cannot walk the disk. */
  projects: string[];
  logger: Pick<Logger, 'info' | 'warn'>;
  now?: () => Date;
}

function moveInto(folder: string, file: string): string {
  fs.mkdirSync(folder, { recursive: true });
  const target = path.join(folder, path.basename(file));
  fs.renameSync(file, target);
  return target;
}

/** Only top-level regular files: links and sub-folders are skipped so the folder cannot point anywhere else. */
function candidateFiles(projectDir: string, from: number, to: number): string[] {
  if (!fs.existsSync(projectDir)) return [];
  return fs
    .readdirSync(projectDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
    .map((entry) => path.join(projectDir, entry.name))
    .filter((file) => {
      const modified = fs.lstatSync(file).mtimeMs;
      return modified >= from && modified <= to;
    })
    .sort();
}

/**
 * Pull source over a drop folder of generic-json files. A read file moves to `processed/`; a bad one moves to
 * `rejected/` with a reason file, so nothing is read twice and nothing is lost.
 */
export function createFileSource(options: FileSourceOptions): SourcePort {
  const now = options.now ?? (() => new Date());
  const root = path.resolve(options.dir);
  return {
    id: FILE_SOURCE_ID,
    handleWebhook: async () => {
      throw new SourceAuthError(FILE_SOURCE_ID, 'the file source is pull only and accepts no webhooks');
    },
    collect: async (query: CollectQuery, signal?: AbortSignal) => {
      const allowed = PROJECT_PATTERN.test(query.project) && options.projects.includes(query.project);
      if (!allowed) throw new SourceAuthError(FILE_SOURCE_ID, `project ${PROJECT_PATTERN.test(query.project) ? query.project : '(invalid)'} is not on the allow-list`);
      const from = Date.parse(query.from);
      const to = Date.parse(query.to);
      if (Number.isNaN(from) || Number.isNaN(to) || from > to) throw new SourcePayloadError(FILE_SOURCE_ID, ['from and to must be ISO-8601 times with from <= to']);
      const projectDir = path.join(root, query.project);
      const events: LabelledWorkEvent[] = [];
      for (const file of candidateFiles(projectDir, from, to)) {
        if (signal?.aborted) break;
        const size = fs.lstatSync(file).size;
        try {
          if (size > MAX_DROP_FILE_BYTES) throw new SourcePayloadError(FILE_SOURCE_ID, [`file is ${size} bytes; the limit is ${MAX_DROP_FILE_BYTES}`]);
          const body: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
          events.push(...parseGenericJson(FILE_SOURCE_ID, body, nowIso(now)));
          moveInto(path.join(projectDir, 'processed'), file);
        } catch (error) {
          const reason = error instanceof SourcePayloadError ? error.issues.join('\n') : 'file is not valid JSON';
          const moved = moveInto(path.join(projectDir, 'rejected'), file);
          fs.writeFileSync(`${moved}.reason.txt`, `${reason}\n`);
          options.logger.warn({ source: FILE_SOURCE_ID, project: query.project, file: path.basename(file) }, 'drop file rejected');
        }
      }
      if (events.length > 0) options.logger.info({ source: FILE_SOURCE_ID, project: query.project, count: events.length }, 'drop files collected');
      return events;
    },
  };
}
