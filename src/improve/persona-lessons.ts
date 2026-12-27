import { FAULT_CODES } from '../fault/taxonomy';
import type { Persona } from '../ports/persona';
import { loadPersonas, MAX_PERSONA_FILE_BYTES, parsePersona, PersonaLoadError, type LoadPersonasOptions } from '../personas/loader';
import { narrowingViolations } from '../personas/policy';

/**
 * One fixed lesson: a line a person wrote and reviewed, added to one persona's instructions when its fault code
 * repeats (ADR 0147). No text from a run is ever part of a lesson, so a crafted failure cannot choose the words.
 */
export interface PersonaLesson {
  /** A fault code from src/fault/taxonomy.ts. */
  code: string;
  /** The default persona id the line goes to. */
  persona: string;
  /** Stable name shown in square brackets at the start of the line, so a diff and a later report can find it. */
  id: string;
  /** One plain line, at most MAX_LESSON_CHARS characters. */
  text: string;
  /** True once the owner approved the wording; until then the dry run marks it a draft and step 4 refuses to open a pull request for it. */
  approved: boolean;
}

/** A lesson line is at most this long, so a reviewer reads it in one go. */
export const MAX_LESSON_CHARS = 300;
/** A persona holds at most this many factory lines; past that a person prunes the section. */
export const MAX_FACTORY_LESSONS = 10;
export const LESSONS_HEADING = '## Lessons from failures';
export const LESSONS_INTRO = 'These lines were added through reviewed pull requests from the improvement report (ADR 0147). Each starts with its lesson id.';

/** Every line here is reviewed in the pull request that adds it; changing one is a code change. */
export const PERSONA_LESSONS: readonly PersonaLesson[] = [
  { code: 'REVIEW_REJECTED', persona: 'coder', id: 'review-rejected-1', text: 'Before you finish, compare your change with each acceptance criterion, and name in your summary the part of the change that meets it.', approved: true },
  { code: 'VERIFY_FAILING', persona: 'coder', id: 'verify-failing-1', text: 'Before you finish, run the checks with the run-verify tool. If a check fails, fix the cause in your change, or say in your summary which check fails and why, never by weakening, skipping or deleting a test or check.', approved: true },
  { code: 'NO_PROGRESS', persona: 'fixer', id: 'no-progress-1', text: 'If the same failure comes back after your fix, look for a different cause instead of repeating the same edit.', approved: false },
];

/** The fixed lesson for a fault code and persona, or undefined; the only input is the code, never run text. */
export function lessonFor(code: string, persona: string): PersonaLesson | undefined {
  return PERSONA_LESSONS.find((lesson) => lesson.code === code && lesson.persona === persona);
}

export function lessonLine(lesson: PersonaLesson): string {
  return `- [${lesson.id}] ${lesson.text}`;
}

const FACTORY_LINE = /^- \[([a-z0-9-]+)\] /;
const HEADING = /^#{1,2} /;
const FENCE = /^(```|~~~)/;

/**
 * The table's lesson ids a persona file holds, in file order. A line counts only when it is exactly the table's line,
 * so an edited line that keeps its `[id]`, or a line a person wrote in the same form, is not counted.
 */
export function lessonIdsIn(source: string): string[] {
  const lines = new Map(PERSONA_LESSONS.map((lesson) => [lessonLine(lesson), lesson.id]));
  return source.split('\n').flatMap((line) => {
    const id = lines.get(line);
    return id === undefined ? [] : [id];
  });
}

export type AddLessonRefusal = 'unknown-lesson' | 'wrong-persona' | 'misplaced-section' | 'duplicate' | 'section-full' | 'invalid-persona' | 'widens-default' | 'too-large';

export type AddLessonResult = { ok: true; source: string; added: string } | { ok: false; refusal: AddLessonRefusal; advice: string };

const refuse = (refusal: AddLessonRefusal, advice: string): AddLessonResult => ({ ok: false, refusal, advice });

/** Index just past the line that closes the front matter, or undefined when the file has none. */
function frontMatterEnd(source: string): number | undefined {
  if (!source.startsWith('---\n')) return undefined;
  const close = source.indexOf('\n---', 3);
  if (close === -1) return undefined;
  const lineEnd = source.indexOf('\n', close + 1);
  return lineEnd === -1 ? source.length : lineEnd + 1;
}

/** Level 1 and 2 headings in the body, outside code fences, with their line numbers. */
function headings(lines: readonly string[]): Array<{ index: number; text: string }> {
  const found: Array<{ index: number; text: string }> = [];
  let fenced = false;
  lines.forEach((line, index) => {
    if (FENCE.test(line)) fenced = !fenced;
    else if (!fenced && HEADING.test(line)) found.push({ index, text: line.trimEnd() });
  });
  return found;
}

/** Everything but the instructions: what the narrowing rule and the gateway's guards read. */
const rulesOf = (persona: Persona) => JSON.stringify([persona.id, persona.job, persona.tone, persona.tier, persona.allowedTools, persona.filePolicy, persona.inputs, persona.outputSchemaRef]);

export interface AddLessonInput {
  /** The persona file as it is on the base branch. */
  source: string;
  /** Its path, for parsePersona's file-name check. */
  file: string;
  lessonId: string;
  /** The default persona, when `source` is a project copy that must still only narrow it. */
  base?: Persona;
}

/**
 * Pure: adds one fixed lesson line to the `## Lessons from failures` section at the end of a persona file, making
 * the section when it is missing. Everything up to the file's last non-blank character stays byte-identical, so the
 * front matter and every line a person wrote are untouched; the result is checked again as a persona.
 */
export function addLesson(input: AddLessonInput): AddLessonResult {
  const lesson = PERSONA_LESSONS.find((candidate) => candidate.id === input.lessonId);
  if (lesson === undefined) return refuse('unknown-lesson', `${input.lessonId} is not in the fixed lesson table (src/improve/persona-lessons.ts)`);
  const end = frontMatterEnd(input.source);
  if (end === undefined || input.source.includes('\r')) return refuse('invalid-persona', `${input.file} has no front matter the factory can keep byte-identical; fix the file by hand`);
  let before: Persona;
  try {
    before = parsePersona(input.source, input.file);
  } catch (error) {
    return refuse('invalid-persona', error instanceof PersonaLoadError ? error.problems.join('; ') : `${input.file} is not a valid persona`);
  }
  if (before.id !== lesson.persona) return refuse('wrong-persona', `lesson ${lesson.id} is for persona ${lesson.persona}, not ${before.id}`);

  const kept = input.source.replace(/\s+$/, '');
  const bodyLines = kept.slice(end).split('\n');
  const found = headings(bodyLines);
  const sections = found.filter((heading) => heading.text === LESSONS_HEADING);
  const section = sections[0];
  if (sections.length > 1 || (section !== undefined && found.at(-1) !== section)) return refuse('misplaced-section', `move the section to the end of the file: ${LESSONS_HEADING} must be the last heading in ${input.file}, and appear once`);

  const ids = bodyLines.map((line) => FACTORY_LINE.exec(line)?.[1]).filter((id): id is string => id !== undefined);
  if (ids.includes(lesson.id)) return refuse('duplicate', `${input.file} already has lesson ${lesson.id}`);
  const factoryLines = section === undefined ? 0 : bodyLines.slice(section.index).filter((line) => FACTORY_LINE.test(line)).length;
  if (factoryLines >= MAX_FACTORY_LESSONS) return refuse('section-full', `the section is full (${MAX_FACTORY_LESSONS} factory lines); a person should prune it in ${input.file}`);

  const added = lessonLine(lesson);
  const next = section === undefined ? `${kept}\n\n${LESSONS_HEADING}\n\n${LESSONS_INTRO}\n\n${added}\n` : `${kept}\n${added}\n`;
  const size = Buffer.byteLength(next, 'utf8');
  if (size > MAX_PERSONA_FILE_BYTES) return refuse('too-large', `${input.file} would be ${size} bytes; the limit is ${MAX_PERSONA_FILE_BYTES}`);
  let after: Persona;
  try {
    after = parsePersona(next, input.file);
  } catch (error) {
    return refuse('invalid-persona', error instanceof PersonaLoadError ? error.problems.join('; ') : `${input.file} would not be a valid persona`);
  }
  if (next.slice(0, end) !== input.source.slice(0, end) || rulesOf(before) !== rulesOf(after)) return refuse('invalid-persona', `the front matter of ${input.file} would change`);
  const violations = input.base === undefined ? [] : narrowingViolations(input.base, after);
  if (violations.length > 0) return refuse('widens-default', `${input.file} would widen its default: ${violations.join('; ')}`);
  return { ok: true, source: next, added };
}

/** Loads the folders a changed persona sits in, as the gateway would; a problem is returned, not thrown. */
export function checkPersonaFolders(options: LoadPersonasOptions): string | undefined {
  try {
    loadPersonas(options);
    return undefined;
  } catch (error) {
    if (error instanceof PersonaLoadError) return `${error.file}: ${error.problems.join('; ')}`;
    return error instanceof Error ? error.message : 'the persona folders could not be read';
  }
}

/** Table rules a test pins: known codes, unique ids, one short line each. Empty when the table is sound. */
export function lessonTableProblems(table: readonly PersonaLesson[] = PERSONA_LESSONS): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const lesson of table) {
    if (!FAULT_CODES.includes(lesson.code)) problems.push(`${lesson.id}: unknown fault code ${lesson.code}`);
    if (seen.has(lesson.id)) problems.push(`${lesson.id}: id used twice`);
    seen.add(lesson.id);
    if (!/^[a-z0-9-]+$/.test(lesson.id)) problems.push(`${lesson.id}: id must be lower-case letters, digits and dashes`);
    if (lesson.text.length > MAX_LESSON_CHARS) problems.push(`${lesson.id}: ${lesson.text.length} characters; the limit is ${MAX_LESSON_CHARS}`);
    if (/[\r\n]/.test(lesson.text) || lesson.text.trim() !== lesson.text || lesson.text === '') problems.push(`${lesson.id}: must be one non-blank line`);
    if (table.filter((other) => other.code === lesson.code && other.persona === lesson.persona).length > 1) problems.push(`${lesson.id}: a second lesson for ${lesson.code} and ${lesson.persona}`);
  }
  return [...new Set(problems)];
}
