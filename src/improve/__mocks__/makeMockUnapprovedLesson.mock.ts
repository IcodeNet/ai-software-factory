import { PERSONA_LESSONS } from '../persona-lessons';

/**
 * Runs `run` with the lesson `id` marked as not approved, then puts its flag back. Every lesson in the shipped table
 * is approved now (ADR 0147), so the tests for the "not approved yet" path borrow one for the length of a test.
 */
export async function makeMockUnapprovedLesson<T>(id: string, run: () => Promise<T>): Promise<T> {
  const lesson = PERSONA_LESSONS.find((entry) => entry.id === id);
  if (!lesson) throw new Error(`no lesson ${id} in PERSONA_LESSONS`);
  const was = lesson.approved;
  lesson.approved = false;
  try {
    return await run();
  } finally {
    lesson.approved = was;
  }
}
