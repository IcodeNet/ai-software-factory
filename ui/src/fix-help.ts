export interface ParsedFix {
  /** The one command to copy. */
  command: string;
  /** What the Fix line says after its `#`, without a leading "or ...: command" alternative. */
  note: string;
  /** A second way to fix the same problem, when the Fix line offers one. */
  alternative?: { label: string; command: string };
}

const NOTE_SPLIT = /\s{2,}#\s+/;
const ALTERNATIVE = /^or\s+(.*?):\s+((?:npm|npx|gh|git|az|export|mkdir|docker)\s.+)$/i;

/** Splits a Fix line of the form `command   # note`. Without that gap the whole line is the command, so a `#` inside a quoted value survives. */
export function parseFix(fix: string): ParsedFix {
  const trimmed = fix.trim();
  const match = NOTE_SPLIT.exec(trimmed);
  if (match === null) return { command: trimmed, note: '' };
  const command = trimmed.slice(0, match.index).trim();
  const rest = trimmed.slice(match.index + match[0].length).trim();
  const alternative = ALTERNATIVE.exec(rest);
  if (alternative === null) return { command, note: rest };
  return { command, note: '', alternative: { label: alternative[1] ?? 'another way', command: (alternative[2] ?? '').trim() } };
}

/** One plain sentence under a problem: what the person has to do, without the command itself. */
export function subtitleFor(fix: string): string {
  const parsed = parseFix(fix);
  if (parsed.command === '') return 'No fix is known for this. Read the message above.';
  if (parsed.alternative !== undefined) return `Two ways to fix this: run the first command, or ${parsed.alternative.label}. Press (i) to read the steps and copy either.`;
  const note = parsed.note === '' ? '' : ` ${parsed.note.charAt(0).toUpperCase()}${parsed.note.slice(1)}${/[.!?]$/.test(parsed.note) ? '' : '.'}`;
  return `Run one command in a terminal.${note} Press (i) to read the steps and copy it.`;
}

/** The numbered steps shown in the popup. */
export function stepsFor(fix: string): string[] {
  const parsed = parseFix(fix);
  const steps = ['Open a terminal in the factory folder.', 'Press Copy, paste the command and press Enter.'];
  if (parsed.note !== '') steps.push(`${parsed.note.charAt(0).toUpperCase()}${parsed.note.slice(1)}${/[.!?]$/.test(parsed.note) ? '' : '.'}`);
  steps.push('Come back to this page and press Refresh or Re-run.');
  return steps;
}
