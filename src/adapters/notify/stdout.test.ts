import { describe, expect, it } from 'vitest';
import { StdoutNotifyAdapter } from './stdout';
import { makeMockNotification } from './__mocks__/makeMockNotification.mock';

describe('StdoutNotifyAdapter', () => {
  it('should print one JSON line when a notice is sent', async () => {
    const lines: string[] = [];
    const adapter = new StdoutNotifyAdapter({ write: (line: string) => lines.push(line) });

    await adapter.send(makeMockNotification());

    expect(lines).toEqual([`${JSON.stringify({ op: 'notify', messageId: 'notice-1', ...makeMockNotification() })}\n`]);
  });
});
