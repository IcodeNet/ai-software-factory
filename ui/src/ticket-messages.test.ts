import { describe, expect, it } from 'vitest';
import { refusalMessage, sentMessage } from './ticket-messages';

describe('sentMessage', () => {
  it('should say the gateway queued the ticket and point at the Dashboard', () => {
    expect(sentMessage({ id: 'ui-1', status: 'queued', accepted: 1, ignored: false })).toBe('Sent as ui-1. The gateway queued it. Watch the Dashboard for its state and result.');
  });

  it('should say nothing will run when no rule picks the ticket up', () => {
    expect(sentMessage({ id: 'ui-2', ignored: true })).toContain('no rule picks it up');
  });

  it('should say nothing new was queued for a duplicate', () => {
    expect(sentMessage({ id: 'ui-3', status: 'duplicate' })).toBe('ui-3 was already sent. Nothing new was queued.');
  });
});

describe('refusalMessage', () => {
  it('should name the likely cause of a signature refusal', () => {
    expect(refusalMessage({ status: 401, error: 'invalid or missing signature' })).toContain('probably differs from the gateway');
  });

  it('should explain an id conflict', () => {
    expect(refusalMessage({ status: 409, error: 'conflict' })).toContain('different body');
  });

  it('should say the ticket is too large for a 413', () => {
    expect(refusalMessage({ status: 413, error: 'payload too large' })).toBe('The ticket is too large for the gateway.');
  });

  it('should pass any other refusal through unchanged', () => {
    expect(refusalMessage({ status: 400, error: 'the ticket needs a title' })).toBe('the ticket needs a title');
  });
});
