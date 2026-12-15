import { describe, expect, it } from 'vitest';
import { originTicketRef, originWorkItemRef } from './index';

const ISSUE = { id: 'github-issues:acme_widgets_12', kind: 'ticket' as const, source: 'github-issues', correlationId: 'github-issues:acme_widgets_12', links: [{ rel: 'origin' as const, url: 'https://github.com/acme/widgets/issues/12' }] };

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

const SITE = 'https://acme-widgets.tracker.example';
const KEYED = { id: 'jira:SHOP-12', kind: 'ticket' as const, source: 'jira', correlationId: 'jira:SHOP-12', links: [{ rel: 'origin' as const, url: `${SITE}/browse/SHOP-12` }] };
const ORG = 'https://boards.example.test/acme';
const BOARD = { id: 'azure-devops-boards:ADO-42', kind: 'ticket' as const, source: 'azure-devops-boards', correlationId: 'azure-devops-boards:ADO-42', links: [{ rel: 'origin' as const, url: `${ORG}/_apis/wit/workItems/42` }] };

describe('originTicketRef for trackers with a configured address', () => {
  it('should give the issue key when the origin link is a browse page on the configured site', () => {
    expect(originTicketRef('jira', KEYED, SITE)).toBe('SHOP-12');
  });

  it('should give nothing when the origin link is on another host', () => {
    expect(originTicketRef('jira', { ...KEYED, links: [{ rel: 'origin', url: 'https://elsewhere.example/browse/SHOP-12' }] }, SITE)).toBeUndefined();
  });

  it('should give nothing when the host only starts like the configured one', () => {
    expect(originTicketRef('jira', { ...KEYED, links: [{ rel: 'origin', url: `${SITE}.evil.example/browse/SHOP-12` }] }, SITE)).toBeUndefined();
  });

  it('should give the key when the host differs only in letter case', () => {
    expect(originTicketRef('jira', { ...KEYED, links: [{ rel: 'origin', url: 'https://ACME-Widgets.tracker.example/browse/SHOP-12' }] }, SITE)).toBe('SHOP-12');
  });

  it('should give nothing when the link carries a user name before the host', () => {
    expect(originTicketRef('jira', { ...KEYED, links: [{ rel: 'origin', url: 'https://acme-widgets.tracker.example@elsewhere.example/browse/SHOP-12' }] }, SITE)).toBeUndefined();
  });

  it('should give nothing when the link names another key than the event', () => {
    expect(originTicketRef('jira', { ...KEYED, links: [{ rel: 'origin', url: `${SITE}/browse/SHOP-13` }] }, SITE)).toBeUndefined();
  });

  it('should give nothing when no tracker address is configured', () => {
    expect(originTicketRef('jira', KEYED)).toBeUndefined();
  });

  it('should give the work item number when the link is under the configured organisation', () => {
    expect(originTicketRef('azure-devops-boards', BOARD, ORG)).toBe('42');
  });

  it('should give the work item number when the link carries one collection or project part', () => {
    expect(originTicketRef('azure-devops-boards', { ...BOARD, links: [{ rel: 'origin', url: `${ORG}/Shop/_apis/wit/workItems/42` }] }, ORG)).toBe('42');
  });

  it('should give the work item number when the project part is percent-encoded', () => {
    expect(originTicketRef('azure-devops-boards', { ...BOARD, links: [{ rel: 'origin', url: `${ORG}/Gift%20Shop/_apis/wit/workItems/42` }] }, ORG)).toBe('42');
  });

  it('should give nothing when the work item link has a dot segment', () => {
    expect(originTicketRef('azure-devops-boards', { ...BOARD, links: [{ rel: 'origin', url: `${ORG}/../_apis/wit/workItems/42` }] }, ORG)).toBeUndefined();
  });

  it('should give nothing when a boards event meets the other tracker adapter', () => {
    expect(originTicketRef('jira', BOARD, ORG)).toBeUndefined();
  });
});

describe('originWorkItemRef', () => {
  it('should give the key when a legacy route item links to the configured site', () => {
    expect(originWorkItemRef('jira', { id: 'SHOP-12', origin: `${SITE}/browse/SHOP-12` }, SITE)).toBe('SHOP-12');
  });

  it('should give the number when a legacy route work item links to the configured organisation', () => {
    expect(originWorkItemRef('azure-devops-boards', { id: 'ADO-42', origin: `${ORG}/_apis/wit/workItems/42` }, ORG)).toBe('42');
  });

  it('should give nothing when the item kept no origin link', () => {
    expect(originWorkItemRef('jira', { id: 'SHOP-12' }, SITE)).toBeUndefined();
  });

  it('should give nothing when the item id disagrees with its link', () => {
    expect(originWorkItemRef('azure-devops-boards', { id: 'ADO-41', origin: `${ORG}/_apis/wit/workItems/42` }, ORG)).toBeUndefined();
  });

  it('should give nothing when the adapter is github-issues', () => {
    expect(originWorkItemRef('github-issues', { id: 'SHOP-12', origin: `${SITE}/browse/SHOP-12` }, SITE)).toBeUndefined();
  });
});
