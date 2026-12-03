import { describe, expect, it, vi } from 'vitest';
import { BLIND_TEST_FILE, blindTestTask } from './blind-tests';

vi.mock('../lib/untrusted-text', async (importOriginal) => (await import('../lib/__mocks__/makeMockUntrustedText.mock.js')).withFixedNonce(await importOriginal()));

const ITEM = { id: 'T-1', title: 'Add a cost summary', description: 'Group run costs by day.', acceptanceCriteria: '' };

describe('blindTestTask', () => {
  it('should give the ticket id, title and requirements', () => {
    const task = blindTestTask(ITEM, BLIND_TEST_FILE);

    expect(task).toContain('Ticket T-1: Add a cost summary');
    expect(task).toContain('Requirements:\nGroup run costs by day.');
  });

  it('should fence the ticket text as untrusted when it builds the task', () => {
    expect(blindTestTask(ITEM, BLIND_TEST_FILE)).toContain('<<<UNTRUSTED-n0nce000 ticket\nTicket T-1: Add a cost summary\nRequirements:\nGroup run costs by day.\nUNTRUSTED-n0nce000>>>');
  });

  it('should use the acceptance criteria instead of the description when the ticket has them', () => {
    const task = blindTestTask({ ...ITEM, acceptanceCriteria: 'Return exactly 0.3 for 0.1 plus 0.2.' }, BLIND_TEST_FILE);

    expect(task).toContain('Requirements:\nReturn exactly 0.3 for 0.1 plus 0.2.');
    expect(task).not.toContain('Group run costs by day.');
  });

  it('should fall back to the description when the acceptance criteria are only spaces', () => {
    expect(blindTestTask({ ...ITEM, acceptanceCriteria: '   \n' }, BLIND_TEST_FILE)).toContain('Requirements:\nGroup run costs by day.');
  });

  it('should tell the agent it has not seen the code and must not look for it', () => {
    expect(blindTestTask(ITEM, BLIND_TEST_FILE)).toContain('You have not seen the code that implements this ticket, and you must not look for it.');
  });

  it('should name the one file to write', () => {
    expect(blindTestTask(ITEM, BLIND_TEST_FILE)).toContain('Write the file to exactly this path and nowhere else: blind.test.ts');
  });

  it('should tell the agent to write no test for a name the ticket does not give', () => {
    expect(blindTestTask(ITEM, BLIND_TEST_FILE)).toContain('If the ticket does not name a function, file or export, write no test for it');
  });

  it('should contain no diff marker, so a diff can never be passed in by this function', () => {
    const task = blindTestTask(ITEM, BLIND_TEST_FILE);

    expect(task).not.toContain('diff --git');
    expect(task).not.toContain('@@');
  });

  it('should keep a fixed, plain file name', () => {
    expect(BLIND_TEST_FILE).toBe('blind.test.ts');
  });
});
