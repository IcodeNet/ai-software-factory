import { it, expect } from 'vitest';
import type { AeepRepairSink } from '../aeep-pr-repair';

/** The rules every real sink must pass. The reference sink below stands in for one; a GitHub sink reuses `sinkContract`. */
export function sinkContract(make: (state: { headSha: string; draft: boolean; open: boolean }) => AeepRepairSink) {
  const request = { number: 1, reason: 'revoked-or-cancelled' as const, expectedHeadSha: 'c'.repeat(40), requireDraft: true };
  it('should close an open draft whose head is unchanged', async () => {
    expect(await make({ headSha: 'c'.repeat(40), draft: true, open: true }).close(request)).toBe('closed');
  });
  it('should refuse when the head moved', async () => {
    expect(await make({ headSha: 'e'.repeat(40), draft: true, open: true }).close(request)).toBe('skipped-changed');
  });
  it('should refuse when the pull request was marked ready', async () => {
    expect(await make({ headSha: 'c'.repeat(40), draft: false, open: true }).close(request)).toBe('skipped-changed');
  });
  it('should refuse when it is already closed', async () => {
    expect(await make({ headSha: 'c'.repeat(40), draft: true, open: false }).close(request)).toBe('skipped-changed');
  });
  it('should refuse an empty expected head instead of skipping the head check', async () => {
    expect(await make({ headSha: 'c'.repeat(40), draft: true, open: true }).close({ ...request, expectedHeadSha: '' })).toBe('skipped-changed');
  });
}
