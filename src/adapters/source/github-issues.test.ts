import { describe, expect, it } from 'vitest';
import { SourceAuthError } from '../../ports/source';
import { createGithubIssuesSource } from './github-issues';
import { GITHUB_ISSUE_OPENED } from './__fixtures__/vendor-payloads';
import { makeMockHexSignedRequest, MOCK_NOW, MOCK_SOURCE_SECRET } from './__mocks__/makeMockInboundRequest.mock';

const now = () => MOCK_NOW;

describe('github-issues source', () => {
  const source = createGithubIssuesSource({ secret: MOCK_SOURCE_SECRET, now });

  it('should map an opened issue to a ticket with its labels when the signature is valid', async () => {
    const [event] = await source.handleWebhook(makeMockHexSignedRequest(GITHUB_ISSUE_OPENED, 'x-hub-signature-256', 'sha256=', { 'x-github-event': 'issues' }));

    expect(event).toMatchObject({
      kind: 'ticket',
      source: 'github-issues',
      title: 'Search box drops the last character',
      labels: ['bug', 'frontend'],
      fingerprint: 'github-issues:sample-org_shop_42',
      links: [{ rel: 'origin', url: 'https://git.example.test/sample-org/shop/issues/42' }],
    });
  });

  it('should drop the origin link when it names another repository than the payload', async () => {
    const payload = { ...GITHUB_ISSUE_OPENED, issue: { ...GITHUB_ISSUE_OPENED.issue, html_url: 'https://github.com/other-org/elsewhere/issues/42' } };

    const [event] = await source.handleWebhook(makeMockHexSignedRequest(payload, 'x-hub-signature-256', 'sha256=', { 'x-github-event': 'issues' }));

    expect(event?.links).toEqual([]);
  });

  it('should ignore the delivery when the event is not issues', async () => {
    expect(await source.handleWebhook(makeMockHexSignedRequest(GITHUB_ISSUE_OPENED, 'x-hub-signature-256', 'sha256=', { 'x-github-event': 'push' }))).toEqual([]);
  });

  it('should ignore an action that does not change what the issue asks for', async () => {
    expect(await source.handleWebhook(makeMockHexSignedRequest({ ...GITHUB_ISSUE_OPENED, action: 'pinned' }, 'x-hub-signature-256', 'sha256=', { 'x-github-event': 'issues' }))).toEqual([]);
  });

  it('should throw SourceAuthError when the secret is wrong', async () => {
    const request = makeMockHexSignedRequest(GITHUB_ISSUE_OPENED, 'x-hub-signature-256', 'sha256=', { 'x-github-event': 'issues' }, 'a-different-secret-000');

    await expect(source.handleWebhook(request)).rejects.toBeInstanceOf(SourceAuthError);
  });
});
