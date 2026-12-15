import { describe, expect, it } from 'vitest';
import { originTicketRef } from './index';

const ISSUE = { kind: 'ticket' as const, source: 'github-issues', correlationId: 'github-issues:acme_widgets_12', links: [{ rel: 'origin' as const, url: 'https://github.com/acme/widgets/issues/12' }] };

describe('originTicketRef', () => {
  it('should give owner/repo#number when an issue event meets the github-issues ticket adapter', () => {
    expect(originTicketRef('github-issues', ISSUE)).toBe('acme/widgets#12');
  });

  it('should give nothing when the event came from another source', () => {
    expect(originTicketRef('github-issues', { ...ISSUE, source: 'generic-json' })).toBeUndefined();
  });

  it('should give nothing when the origin link is not an issue page', () => {
    expect(originTicketRef('github-issues', { ...ISSUE, links: [{ rel: 'origin', url: 'https://github.com/acme/widgets/pull/12' }] })).toBeUndefined();
  });

  it('should give nothing when the repository part is a dot segment', () => {
    expect(originTicketRef('github-issues', { ...ISSUE, links: [{ rel: 'origin', url: 'https://github.com/../widgets/issues/12' }] })).toBeUndefined();
  });

  it('should give nothing when the source dropped a link that disagreed with its repository', () => {
    expect(originTicketRef('github-issues', { ...ISSUE, links: [] })).toBeUndefined();
  });

  it('should give the correlation id when the adapter is stdout', () => {
    expect(originTicketRef('stdout', { ...ISSUE, source: 'generic-json' })).toBe('github-issues:acme_widgets_12');
  });

  it('should give nothing when the adapter is file, which only holds tickets it created', () => {
    expect(originTicketRef('file', ISSUE)).toBeUndefined();
  });

  it('should give nothing when the event is not a ticket', () => {
    expect(originTicketRef('stdout', { ...ISSUE, kind: 'defect' })).toBeUndefined();
  });
});
