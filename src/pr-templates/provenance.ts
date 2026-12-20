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

/** How a value is checked: `id` and `sha` are strict identifiers, `text` is a short safe phrase, `time` is ISO 8601. */
type FieldKind = 'id' | 'text' | 'sha' | 'time';

/** Label for the readable list, key for the machine-readable lines, and how each value is checked. */
const FIELDS: ReadonlyArray<{ field: Field; label: string; key: string; kind: FieldKind }> = [
  { field: 'agent', label: 'Agent', key: 'agent', kind: 'text' },
  { field: 'model', label: 'Model', key: 'model', kind: 'text' },
  { field: 'runId', label: 'Run id', key: 'run_id', kind: 'id' },
  { field: 'ticket', label: 'Ticket', key: 'ticket', kind: 'id' },
  { field: 'baseSha', label: 'Base commit', key: 'base_sha', kind: 'sha' },
  { field: 'headSha', label: 'Head commit', key: 'head_sha', kind: 'sha' },
  { field: 'configVersion', label: 'Configuration version', key: 'config_version', kind: 'id' },
  { field: 'startedAt', label: 'Started (UTC)', key: 'started_at', kind: 'time' },
  { field: 'endedAt', label: 'Ended (UTC)', key: 'ended_at', kind: 'time' },
];

const MARKER = 'factory-provenance v1';
const MAX_VALUE_CHARS = 200;
const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;

/** A local path, a home path or a file link: starts as one, or holds a well-known system or home folder. A model id such as `vendor/model` is not one. */
const PATH_LIKE = /^(?:[/~\\]|[A-Za-z]:[\\/]|file:)|(?:^|[\s=:])\/(?:home|Users|root|tmp|var|mnt|etc|opt|private|srv)\/|[A-Za-z]:\\/;

/** An id: letters, digits and `. _ : / -` only. No space, `@`, brackets, `#`, `!` or anything else Markdown or GitHub acts on. */
const ID_CHARS = /^[A-Za-z0-9._:/-]+$/;
/** Short free text such as an agent or model name: the id characters plus a space, `+`, `,` and round brackets. Square and angle brackets, `@`, `!`, `#`, `|` and `*` stay out. */
const TEXT_CHARS = /^[A-Za-z0-9._:/+,() -]+$/;
/** A `..` path step, or a link scheme such as `https://`, which GitHub would turn into a link. */
const RELATIVE_OR_LINK = /\.\.|:\/\//;
/** A control, format (zero-width or direction mark), or Unicode line or paragraph separator character. */
const HIDDEN_CHAR = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

/**
 * Returns the value to print, or undefined when it is empty, unsafe or not in the expected shape.
 * A long value is cut first, so every check runs on the exact text that would print and a cut cannot split a token afterwards.
 */
function clean(value: string | undefined, kind: FieldKind): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed === '') return undefined;
  if (kind === 'sha') return COMMIT_ID.test(trimmed) ? trimmed : undefined;
  if (kind === 'time') {
    if (!ISO_TIME.test(trimmed)) return undefined;
    const parsed = new Date(trimmed);
    return Number.isNaN(parsed.getTime()) ? undefined : parsed.toISOString();
  }
  const text = (trimmed.length > MAX_VALUE_CHARS ? trimmed.slice(0, MAX_VALUE_CHARS) : trimmed).trim();
  // A line break, a comment end, markup, a mention, a link or a hidden character would break the list or the comment, so such a value is dropped, not repaired.
  if (HIDDEN_CHAR.test(text) || text.includes('-->')) return undefined;
  if (!(kind === 'id' ? ID_CHARS : TEXT_CHARS).test(text)) return undefined;
  if (RELATIVE_OR_LINK.test(text) || PATH_LIKE.test(text)) return undefined;
  if (redactText(text) !== text) return undefined;
  return text;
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
  // The real block is always appended last, so the last marker wins; one earlier in the body (a template, review feedback) is ignored.
  const start = body.lastIndexOf(`<!-- ${MARKER}`);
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
