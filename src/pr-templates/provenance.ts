import { redactText } from '../events/redact';

/** What a field prints when the run has no value for it. A missing value is never guessed. */
export const NOT_RECORDED = 'not recorded';

/** Everything the run already knows about itself. Each field is optional: an unknown one prints as "not recorded". */
export interface RunProvenance {
  agent?: string;
  model?: string;
  runId?: string;
  ticket?: string;
  baseSha?: string;
  headSha?: string;
  /** The factory definition name or prompt version the run used, when one was loaded. */
  configVersion?: string;
  startedAt?: string;
  endedAt?: string;
}

type Field = keyof RunProvenance;

/** Label for the readable list, key for the machine-readable lines, and how each value is checked. */
const FIELDS: ReadonlyArray<{ field: Field; label: string; key: string; kind: 'text' | 'sha' | 'time' }> = [
  { field: 'agent', label: 'Agent', key: 'agent', kind: 'text' },
  { field: 'model', label: 'Model', key: 'model', kind: 'text' },
  { field: 'runId', label: 'Run id', key: 'run_id', kind: 'text' },
  { field: 'ticket', label: 'Ticket', key: 'ticket', kind: 'text' },
  { field: 'baseSha', label: 'Base commit', key: 'base_sha', kind: 'sha' },
  { field: 'headSha', label: 'Head commit', key: 'head_sha', kind: 'sha' },
  { field: 'configVersion', label: 'Configuration version', key: 'config_version', kind: 'text' },
  { field: 'startedAt', label: 'Started (UTC)', key: 'started_at', kind: 'time' },
  { field: 'endedAt', label: 'Ended (UTC)', key: 'ended_at', kind: 'time' },
];

const MARKER = 'factory-provenance v1';
const MAX_VALUE_CHARS = 200;
const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;

/** A local path, a home path or a file link: starts as one, or holds a well-known system or home folder. A model id such as `vendor/model` is not one. */
const PATH_LIKE = /^(?:[/~\\]|[A-Za-z]:[\\/]|file:)|(?:^|[\s=:])\/(?:home|Users|root|tmp|var|mnt|etc|opt|private|srv)\/|[A-Za-z]:\\/;

/** Returns the value to print, or undefined when it is empty, unsafe or not in the expected shape. */
function clean(value: string | undefined, kind: 'text' | 'sha' | 'time'): string | undefined {
  if (value === undefined) return undefined;
  const text = value.trim();
  if (text === '') return undefined;
  if (kind === 'sha') return COMMIT_ID.test(text) ? text : undefined;
  if (kind === 'time') {
    if (!ISO_TIME.test(text)) return undefined;
    const parsed = new Date(text);
    return Number.isNaN(parsed.getTime()) ? undefined : parsed.toISOString();
  }
  // A line break, a comment end, markup or a code fence would break the list or the comment, so such a value is dropped, not repaired.
  if (/[\p{Cc}<>`]/u.test(text) || text.includes('-->')) return undefined;
  if (PATH_LIKE.test(text)) return undefined;
  if (redactText(text) !== text) return undefined;
  return text.length > MAX_VALUE_CHARS ? text.slice(0, MAX_VALUE_CHARS) : text;
}

/**
 * The "Provenance" section of a pull request body: a readable list, then the same fields as `key: value` lines in an
 * HTML comment, which a later check can read with `parseProvenanceBlock`. It prints only what the run recorded.
 */
export function renderProvenanceBlock(provenance: RunProvenance): string {
  const values = FIELDS.map((entry) => ({ ...entry, value: clean(provenance[entry.field], entry.kind) ?? NOT_RECORDED }));
  return [
    '## Provenance',
    '',
    ...values.map((entry) => `- ${entry.label}: ${entry.value}`),
    '',
    `<!-- ${MARKER}`,
    ...values.map((entry) => `${entry.key}: ${entry.value}`),
    '-->',
  ].join('\n');
}

/** Reads the machine-readable lines back. A field that said "not recorded" is left unset. Undefined when the body has no block. */
export function parseProvenanceBlock(body: string): RunProvenance | undefined {
  const start = body.indexOf(`<!-- ${MARKER}`);
  if (start === -1) return undefined;
  const end = body.indexOf('-->', start);
  if (end === -1) return undefined;
  const lines = body.slice(start + `<!-- ${MARKER}`.length, end).split('\n');
  const parsed: RunProvenance = {};
  for (const line of lines) {
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    const entry = FIELDS.find((candidate) => candidate.key === line.slice(0, colon).trim());
    const value = line.slice(colon + 1).trim();
    if (entry !== undefined && value !== '' && value !== NOT_RECORDED) parsed[entry.field] = value;
  }
  return parsed;
}
