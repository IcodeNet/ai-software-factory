import { describe, expect, it } from 'vitest';
import { REDACTED } from '../../events/redact';
import { redactChange } from './redact-change';

describe('redactChange', () => {
  it('should redact a secret in the title and the body when both are given', () => {
    const change = redactChange({ title: 'see password=hunter2', body: 'mail ann@example.com', labels: ['bug'] });

    expect(change).toEqual({ title: `see ${REDACTED}`, body: `mail ${REDACTED}`, labels: ['bug'] });
  });

  it('should add no title or body when the update has neither', () => {
    expect(redactChange({ labels: ['bug'] })).toEqual({ labels: ['bug'] });
  });
});
