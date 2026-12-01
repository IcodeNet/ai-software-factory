import { describe, expect, it, vi } from 'vitest';
import { createVerifier } from './verify';

const LONG_STDOUT = `RUN v5 first-line-marker\n${'.'.repeat(4000)}\nFAIL src/greet.test.ts: last-line-marker`;

describe('createVerifier', () => {
  it('should keep the command line and the final failure when the output is over budget', async () => {
    const runner = vi.fn(async () => ({ exitCode: 1, stdout: LONG_STDOUT, stderr: '' }));

    const result = await createVerifier([['npm', 'test']], runner, 1000, { PATH: '/usr/bin' })('/w');

    expect(result.passed).toBe(false);
    expect(result.output).toContain('$ npm test\nRUN v5 first-line-marker');
    expect(result.output).toContain('FAIL src/greet.test.ts: last-line-marker');
    expect(result.output).toContain('[... 1578 bytes omitted ...]');
  });

  it('should return the whole transcript when it fits the budget', async () => {
    const runner = vi.fn(async () => ({ exitCode: 0, stdout: 'ok', stderr: '' }));

    await expect(createVerifier([['npm', 'test']], runner, 1000, { PATH: '/usr/bin' })('/w')).resolves.toEqual({ passed: true, output: '$ npm test\nok\n' });
  });
});
