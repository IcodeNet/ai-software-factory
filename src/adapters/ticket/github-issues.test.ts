import { describe, expect, it, vi } from 'vitest';
import type { FetchLike } from '../../lib/http';
import { TicketUnavailableError } from '../../ports/ticket';
import { GithubIssuesTicketAdapter } from './github-issues';
import { makeMockTicketDraft } from './__mocks__/makeMockTicketDraft.mock';

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

describe('GithubIssuesTicketAdapter', () => {
  it('should post to the repository issues endpoint with the pinned API version when creating', async () => {
    const fetchImpl = vi.fn<FetchLike>(async () => jsonResponse(201, { number: 9, html_url: 'https://git.example.test/sample-org/shop/issues/9' }));
    const adapter = new GithubIssuesTicketAdapter({ token: 'sample-token-value', baseUrl: 'https://api.example.test', fetchImpl });

    const ref = await adapter.create(makeMockTicketDraft());

    expect(ref).toEqual({ ref: 'sample-org/shop#9', url: 'https://git.example.test/sample-org/shop/issues/9' });
    expect(fetchImpl).toHaveBeenCalledWith('https://api.example.test/repos/sample-org/shop/issues', expect.objectContaining({ method: 'POST', headers: expect.objectContaining({ 'X-GitHub-Api-Version': '2022-11-28' }) }));
  });

  it('should send nothing when the call is a dry run', async () => {
    const fetchImpl = vi.fn<FetchLike>();
    const adapter = new GithubIssuesTicketAdapter({ token: 'sample-token-value', fetchImpl });

    await adapter.create(makeMockTicketDraft(), { dryRun: true });

    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('should close as completed when the neutral state is done', async () => {
    const fetchImpl = vi.fn<FetchLike>(async () => jsonResponse(200, { number: 9, html_url: 'https://git.example.test/sample-org/shop/issues/9' }));
    const adapter = new GithubIssuesTicketAdapter({ token: 'sample-token-value', baseUrl: 'https://api.example.test', fetchImpl });

    await adapter.transition('sample-org/shop#9', 'done');

    expect(fetchImpl).toHaveBeenCalledWith('https://api.example.test/repos/sample-org/shop/issues/9', expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ state: 'closed', state_reason: 'completed' }) }));
  });

  it('should throw TicketUnavailableError without the token when the API answers 403', async () => {
    const fetchImpl = vi.fn<FetchLike>(async () => jsonResponse(403, { message: 'nope' }));
    const adapter = new GithubIssuesTicketAdapter({ token: 'sample-token-value', baseUrl: 'https://api.example.test', fetchImpl });

    await expect(adapter.create(makeMockTicketDraft())).rejects.toThrow('ticket provider github-issues unavailable: HTTP 403 from https://api.example.test/repos/sample-org/shop/issues');
  });

  it('should refuse a project when it is not owner/repo', async () => {
    const adapter = new GithubIssuesTicketAdapter({ token: 'sample-token-value', fetchImpl: vi.fn<FetchLike>() });

    await expect(adapter.create(makeMockTicketDraft({ project: '../../users' }))).rejects.toBeInstanceOf(TicketUnavailableError);
  });
});
