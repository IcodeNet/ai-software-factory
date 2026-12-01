import type { AcceptanceCriteriaFormat } from '../ports/ticket-template';

/** Values people type when they have not filled a field in yet. They count as unclear, not as an answer. */
const PLACEHOLDERS = new Set(['tbd', 'tbc', 'todo', 'n/a', 'na', 'none', 'unknown', '?', '??', '-', '--', '...', '…', 'xxx', 'fill me in', 'to do']);

export function isPlaceholder(value: string): boolean {
  return PLACEHOLDERS.has(value.trim().toLowerCase().replace(/[.!]+$/, '')) || /^<[^>]*>$/.test(value.trim()) || /^\[[^\]]*\]$/.test(value.trim());
}

function normaliseHeading(line: string): string {
  return line
    .trim()
    .replace(/^#{1,6}\s*/, '')
    .replace(/^\*\*(.*)\*\*$/, '$1')
    .replace(/^__(.*)__$/, '$1')
    .trim()
    .toLowerCase();
}

/** A line that opens a section with this marker: `Marker`, `Marker:`, `## Marker`, `**Marker**`, or `Marker: inline value`. */
function headingMatch(line: string, marker: string): { inline: string } | undefined {
  const wanted = marker.trim().toLowerCase().replace(/:$/, '');
  const text = normaliseHeading(line);
  if (text === wanted || text === `${wanted}:`) return { inline: '' };
  if (text.startsWith(`${wanted}:`)) return { inline: line.trim().replace(/^#{1,6}\s*/, '').slice(wanted.length + 1).trim() };
  return undefined;
}

function isAnyHeading(line: string, markers: readonly string[]): boolean {
  return /^#{1,6}\s+\S/.test(line.trim()) || markers.some((marker) => headingMatch(line, marker) !== undefined);
}

export type SectionResult = { found: 'none' } | { found: 'many' } | { found: 'one'; text: string };

/**
 * Reads the section under `marker` up to the next heading or the next known marker.
 * Two sections with the same marker is ambiguous, so neither is picked.
 */
export function extractSection(body: string, marker: string, allMarkers: readonly string[]): SectionResult {
  const lines = body.split(/\r?\n/);
  const starts = lines.flatMap((line, index) => (headingMatch(line, marker) === undefined ? [] : [index]));
  if (starts.length === 0) return { found: 'none' };
  if (starts.length > 1) return { found: 'many' };
  const start = starts[0] ?? 0;
  const others = allMarkers.filter((other) => other.trim().toLowerCase() !== marker.trim().toLowerCase());
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => isAnyHeading(line, others));
  const sectionLines = end === -1 ? rest : rest.slice(0, end);
  const inline = headingMatch(lines[start] ?? '', marker)?.inline ?? '';
  return { found: 'one', text: [inline, ...sectionLines].join('\n').trim() };
}

const LIST_ITEM = /^\s*(?:[-*+•]|\d+[.)]|\[[ xX]?\]|[-*]\s*\[[ xX]?\])\s+\S/;

function checklistItems(text: string): number {
  return text.split(/\r?\n/).filter((line) => LIST_ITEM.test(line)).length;
}

/** A scenario counts only when Given, When and Then all appear in it, in that order. */
function scenarioCount(text: string): number {
  const scenarios = text.split(/(?=^\s*(?:[-*]\s*)?given\b)/im).filter((part) => /^\s*(?:[-*]\s*)?given\b/i.test(part));
  return scenarios.filter((part) => /\bgiven\b[\s\S]*\bwhen\b[\s\S]*\bthen\b/i.test(part)).length;
}

/** Counts the items in the declared shape. Zero means the text is not in that shape. */
export function countCriteria(text: string, format: AcceptanceCriteriaFormat): number {
  if (format === 'checklist') return checklistItems(text);
  if (format === 'given-when-then') return scenarioCount(text);
  return text.trim().length > 0 ? 1 : 0;
}
