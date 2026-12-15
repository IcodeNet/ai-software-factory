import { describe, expect, it } from 'vitest';
import { SourceAuthError } from '../../ports/source';
import { createAzureDevOpsBoardsSource, createJiraSource } from './trackers';
import { ADO_BUG_CREATED, JIRA_ISSUE_CREATED } from './__fixtures__/vendor-payloads';
import { makeMockBasicAuthRequest, makeMockHexSignedRequest, MOCK_NOW, MOCK_SOURCE_SECRET } from './__mocks__/makeMockInboundRequest.mock';

const now = () => MOCK_NOW;

describe('tracker sources', () => {
  it('should map a signed Jira story to a ticket when the signature is valid', async () => {
    const source = createJiraSource({ secret: MOCK_SOURCE_SECRET, now });

    const [event] = await source.handleWebhook(makeMockHexSignedRequest(JIRA_ISSUE_CREATED, 'x-hub-signature', 'sha256='));

    expect(event).toMatchObject({ id: 'jira:SHOP-12', kind: 'ticket', title: 'Add gift wrap option', labels: ['type:story'] });
  });

  it('should map an Azure DevOps bug to a defect when basic auth carries the secret', async () => {
    const source = createAzureDevOpsBoardsSource({ secret: MOCK_SOURCE_SECRET, now });

    const [event] = await source.handleWebhook(makeMockBasicAuthRequest(ADO_BUG_CREATED));

    expect(event).toMatchObject({ id: 'azure-devops-boards:ADO-5', kind: 'defect', title: 'Voucher total is wrong', labels: ['type:bug'] });
  });

  it('should throw SourceAuthError when the basic auth password is wrong', async () => {
    const source = createAzureDevOpsBoardsSource({ secret: MOCK_SOURCE_SECRET, now });

    await expect(source.handleWebhook(makeMockBasicAuthRequest(ADO_BUG_CREATED, 'wrong-password-000000'))).rejects.toBeInstanceOf(SourceAuthError);
  });

  it('should refuse an Azure DevOps body when it arrives on the Jira source', async () => {
    const source = createJiraSource({ secret: MOCK_SOURCE_SECRET, now });

    await expect(source.handleWebhook(makeMockHexSignedRequest(ADO_BUG_CREATED, 'x-hub-signature', 'sha256='))).rejects.toThrow('payload is not a jira event');
  });

  it('should keep the origin link when the payload names the issue address', async () => {
    const source = createJiraSource({ secret: MOCK_SOURCE_SECRET, now });
    const body = { ...JIRA_ISSUE_CREATED, issue: { ...JIRA_ISSUE_CREATED.issue, self: 'https://tracker.acme.example/rest/api/2/issue/10001' } };

    const [event] = await source.handleWebhook(makeMockHexSignedRequest(body, 'x-hub-signature', 'sha256='));

    expect(event?.links).toEqual([{ rel: 'origin', url: 'https://tracker.acme.example/browse/SHOP-12' }]);
  });

  it('should give no event when the payload reports the factory\'s own comment', async () => {
    const source = createJiraSource({ secret: MOCK_SOURCE_SECRET, now });
    const body = { ...JIRA_ISSUE_CREATED, comment: { body: 'Update from the software factory:' } };

    expect(await source.handleWebhook(makeMockHexSignedRequest(body, 'x-hub-signature', 'sha256='))).toEqual([]);
  });
});
