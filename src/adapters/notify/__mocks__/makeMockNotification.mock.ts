import type { Notification } from '../../../ports/notify';

/** A complete, invented notice; override only what a test asserts. */
export function makeMockNotification(overrides: Partial<Notification> = {}): Notification {
  return { level: 'action_needed', channel: 'team-shop', subject: 'Gate waiting', body: 'A fix waits for review.', correlationId: 'generic-json:chk-7', ...overrides };
}
