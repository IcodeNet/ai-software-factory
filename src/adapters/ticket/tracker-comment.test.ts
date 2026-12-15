import { describe, expect, it, vi } from 'vitest';
import type { FetchLike } from '../../lib/http';
import { TicketUnavailableError } from '../../ports/ticket';
import { BoardsTicketAdapter, boardsOriginOf } from './azure-devops-boards';
import { JiraTicketAdapter, jiraOriginOf } from './jira';
import { makeMockTicketDraft } from './__mocks__/makeMockTicketDraft.mock';

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const SITE = 'https://acme-widgets.tracker.example';
const ORG = 'https://boards.example.test/acme';

describe('JiraTicketAdapter', () => {
  it('should post the comment to the configured site with a bearer token when no user is set', async () => {
    const fetchImpl = vi.fn<FetchLike>(async () => jsonResponse(201, { id: '10001' }));
    const adapter = new JiraTicketAdapter({ siteUrl: `${SITE}/`, token: 'sample-token-value', fetchImpl });

    const result = await adapter.comment('SHOP-12', 'Update from the software factory:');

    expect(result).toEqual({ commentId: '10001' });
    expect(fetchImpl).toHaveBeenCalledWith(`${SITE}/rest/api/2/issue/SHOP-12/comment`, expect.objectContaining({ method: 'POST', body: '{"body":"Update from the software factory:"}', headers: expect.objectContaining({ Authorization: 'Bearer sample-token-value' }) }));
  });

  it('should send basic auth when a user is set', async () => {
    const fetchImpl = vi.fn<FetchLike>(async () => jsonResponse(201, { id: 7 }));
    const adapter = new JiraTicketAdapter({ siteUrl: SITE, token: 'sample-token-value', user: 'bot@acme.example', fetchImpl });

    await adapter.comment('SHOP-12', 'hello');

    expect(fetchImpl).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ headers: expect.objectContaining({ Authorization: 'Basic Ym90QGFjbWUuZXhhbXBsZTpzYW1wbGUtdG9rZW4tdmFsdWU=' }) }));
  });

  it('should refuse a ref that is not an issue key without calling out', async () => {
    const fetchImpl = vi.fn<FetchLike>();
    const adapter = new JiraTicketAdapter({ siteUrl: SITE, token: 'sample-token-value', fetchImpl });

    await expect(adapter.comment('../admin', 'hello')).rejects.toBeInstanceOf(TicketUnavailableError);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('should throw without the token when the site answers 403', async () => {
    const adapter = new JiraTicketAdapter({ siteUrl: SITE, token: 'sample-token-value', fetchImpl: async () => jsonResponse(403, { message: 'no' }) });

    await expect(adapter.comment('SHOP-12', 'hello')).rejects.toMatchObject({ message: `ticket provider jira unavailable: HTTP 403 from ${SITE}/rest/api/2/issue/SHOP-12/comment`, status: 403 });
  });

  it('should refuse to edit a ticket when asked, because it only comments', async () => {
    const adapter = new JiraTicketAdapter({ siteUrl: SITE, token: 'sample-token-value' });

    await expect(adapter.update()).rejects.toBeInstanceOf(TicketUnavailableError);
  });
});

describe('a dry-run create on a comment-only adapter', () => {
  it('should preview the draft with a warning and send nothing when the adapter is jira', async () => {
    const fetchImpl = vi.fn<FetchLike>();
    const preview = await new JiraTicketAdapter({ siteUrl: SITE, token: 'sample-token-value', fetchImpl }).create(makeMockTicketDraft(), { dryRun: true });

    expect(preview).toMatchObject({ mode: 'dry-run', warnings: ['jira: this adapter can only comment so far; use github-issues or file to create, edit or move tickets'] });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('should preview the draft with a warning when the adapter is azure-devops-boards', async () => {
    const preview = await new BoardsTicketAdapter({ organisationUrl: ORG, token: 'sample-token-value' }).create(makeMockTicketDraft(), { dryRun: true });

    expect(preview.warnings).toHaveLength(1);
  });

  it('should refuse a real create', async () => {
    await expect(new BoardsTicketAdapter({ organisationUrl: ORG, token: 'sample-token-value' }).create(makeMockTicketDraft())).rejects.toBeInstanceOf(TicketUnavailableError);
  });
});

describe('jiraOriginOf', () => {
  it('should give the browse page when issue.self has the documented shape', () => {
    expect(jiraOriginOf(`${SITE}/rest/api/2/issue/10001`, 'SHOP-12')).toBe(`${SITE}/browse/SHOP-12`);
  });

  it('should keep a context path when the site has one', () => {
    expect(jiraOriginOf('https://tracker.acme.example/jira/rest/api/latest/issue/10001', 'SHOP-12')).toBe('https://tracker.acme.example/jira/browse/SHOP-12');
  });

  it('should give nothing when issue.self is plain http', () => {
    expect(jiraOriginOf('http://tracker.acme.example/rest/api/2/issue/10001', 'SHOP-12')).toBeUndefined();
  });
});

describe('BoardsTicketAdapter', () => {
  it('should add an escaped discussion entry on the work item under the configured organisation', async () => {
    const fetchImpl = vi.fn<FetchLike>(async () => jsonResponse(200, { id: 42, rev: 5 }));
    const adapter = new BoardsTicketAdapter({ organisationUrl: ORG, token: 'sample-token-value', fetchImpl });

    const result = await adapter.comment('42', 'Update from the software factory:\n\nResult: <b>done</b> & kept.');

    expect(result).toEqual({ commentId: '42#rev5' });
    expect(fetchImpl).toHaveBeenCalledWith(`${ORG}/_apis/wit/workitems/42?api-version=7.1`, expect.objectContaining({
      method: 'PATCH',
      body: '[{"op":"add","path":"/fields/System.History","value":"Update from the software factory:<br><br>Result: &lt;b&gt;done&lt;/b&gt; &amp; kept."}]',
      headers: expect.objectContaining({ 'Content-Type': 'application/json-patch+json', Authorization: 'Basic OnNhbXBsZS10b2tlbi12YWx1ZQ==' }),
    }));
  });

  it('should refuse a ref that is not a work item number without calling out', async () => {
    const fetchImpl = vi.fn<FetchLike>();
    const adapter = new BoardsTicketAdapter({ organisationUrl: ORG, token: 'sample-token-value', fetchImpl });

    await expect(adapter.comment('42/../1', 'hello')).rejects.toBeInstanceOf(TicketUnavailableError);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('boardsOriginOf', () => {
  it('should give the work item address when resource.url is an update of the same item', () => {
    expect(boardsOriginOf(`${ORG}/_apis/wit/workItems/42/updates/3`, '42')).toBe(`${ORG}/_apis/wit/workItems/42`);
  });

  it('should give nothing when resource.url names another work item', () => {
    expect(boardsOriginOf(`${ORG}/_apis/wit/workItems/43`, '42')).toBeUndefined();
  });
});
