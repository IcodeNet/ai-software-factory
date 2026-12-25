import { describe, expect, it } from 'vitest';
import { makeMockDefectTemplate, makeMockTicketTemplate } from '../templates/__mocks__/makeMockTicketTemplate.mock';
import { makeMockWorkItem } from '../ports/__mocks__/makeMockWorkItem.mock';
import { checkAgainstTemplate, deliveryIdOf, isAuthentic, parseWorkItem, richTextToPlain, signBody, signedTimestampMs } from './webhook';

const SECRET = 'test-secret-0123456789';
const BODY = Buffer.from('{"issue":{"key":"PROJ-1"}}');
const VALID_SIGNATURE = signBody(BODY, SECRET);

describe('isAuthentic', () => {
  it('should accept the request when the HMAC signature matches the body', () => {
    expect(isAuthentic(BODY, { 'x-hub-signature': VALID_SIGNATURE }, SECRET)).toBe(true);
  });

  it('should accept the request when the GitHub-style sha256 header matches', () => {
    expect(isAuthentic(BODY, { 'x-hub-signature-256': VALID_SIGNATURE }, SECRET)).toBe(true);
  });

  it('should reject the request when the body was changed after signing', () => {
    expect(isAuthentic(Buffer.from('{"issue":{"key":"PROJ-2"}}'), { 'x-hub-signature': VALID_SIGNATURE }, SECRET)).toBe(false);
  });

  it('should reject the request when the signature was made with another secret', () => {
    expect(isAuthentic(BODY, { 'x-hub-signature': signBody(BODY, 'another-secret-987654') }, SECRET)).toBe(false);
  });

  it('should reject the request when no signature or token is sent', () => {
    expect(isAuthentic(BODY, {}, SECRET)).toBe(false);
  });

  it('should accept the request when the shared-secret token header matches', () => {
    expect(isAuthentic(BODY, { 'x-factory-token': SECRET }, SECRET)).toBe(true);
  });

  it('should reject the request when the shared-secret token is wrong', () => {
    expect(isAuthentic(BODY, { 'x-factory-token': 'test-secret-0123456780' }, SECRET)).toBe(false);
  });

  it('should reject the request when the raw body is missing', () => {
    expect(isAuthentic(undefined, { 'x-hub-signature': VALID_SIGNATURE }, SECRET)).toBe(false);
  });
});

describe('parseWorkItem', () => {
  it('should keep the issue page as origin when issue.self is the issue REST address', () => {
    expect(parseWorkItem({ issue: { key: 'PROJ-7', self: 'https://tracker.acme.example/rest/api/2/issue/10001', fields: { summary: 'Add greet' } } })).toMatchObject({ ok: true, item: { origin: 'https://tracker.acme.example/browse/PROJ-7' } });
  });

  it('should keep the work item address as origin when resource.url names the same item', () => {
    expect(parseWorkItem({ resource: { id: 9, workItemId: 42, url: 'https://boards.example.test/acme/_apis/wit/workItems/42/updates/9', revision: { fields: { 'System.Title': 'Fix login' } } } })).toMatchObject({ ok: true, item: { origin: 'https://boards.example.test/acme/_apis/wit/workItems/42' } });
  });

  it('should mark the payload as an echo when it reports the factory\'s own comment on an issue', () => {
    expect(parseWorkItem({ comment: { body: 'Update from the software factory:\n\nResult: no changes were needed.' }, issue: { key: 'PROJ-7', fields: { summary: 'Add greet' } } })).toMatchObject({ ok: false, echo: true });
  });

  it('should mark the payload as an echo when a work item update adds the factory\'s own discussion entry', () => {
    expect(parseWorkItem({ resource: { id: 9, workItemId: 42, fields: { 'System.History': { newValue: '<div>Update from the software factory:<br>' } }, revision: { fields: { 'System.Title': 'Fix login' } } } })).toMatchObject({ ok: false, echo: true });
  });

  it('should still parse the item when a person quotes the lead in the middle of a discussion entry', () => {
    expect(parseWorkItem({ resource: { id: 9, workItemId: 42, fields: { 'System.History': { newValue: '<div>The bot said: Update from the software factory: done</div>' } }, revision: { fields: { 'System.Title': 'Fix login' } } } })).toMatchObject({ ok: true });
  });

  it('should still parse the item when a person quotes the lead in the middle of an issue comment', () => {
    expect(parseWorkItem({ comment: { body: 'Why did it say "Update from the software factory:"?' }, issue: { key: 'PROJ-7', fields: { summary: 'Add greet' } } })).toMatchObject({ ok: true });
  });

  it('should still parse the item when a person wrote the comment', () => {
    expect(parseWorkItem({ comment: { body: 'Please also cover refunds' }, issue: { key: 'PROJ-7', fields: { summary: 'Add greet' } } })).toMatchObject({ ok: true });
  });

  it('should map a Jira issue event when the payload has an issue', () => {
    expect(parseWorkItem({ issue: { key: 'PROJ-7', fields: { summary: 'Add greet', description: 'Do it' } } })).toEqual({
      ok: true,
      item: { id: 'PROJ-7', title: 'Add greet', description: 'Do it', acceptanceCriteria: '' },
    });
  });

  it('should map an Azure DevOps work item event when the payload has a resource', () => {
    const body = {
      resource: {
        id: 42,
        fields: {
          'System.Title': 'Fix login',
          'System.Description': 'Users cannot log in',
          'Microsoft.VSTS.Common.AcceptanceCriteria': 'Login works',
        },
      },
    };

    expect(parseWorkItem(body)).toEqual({
      ok: true,
      item: { id: 'ADO-42', title: 'Fix login', description: 'Users cannot log in', acceptanceCriteria: 'Login works' },
    });
  });

  it('should use the revision fields when the event is a work item update', () => {
    const body = { resource: { id: 9, workItemId: 42, fields: { 'System.State': {} }, revision: { fields: { 'System.Title': 'Fix login' } } } };

    expect(parseWorkItem(body)).toMatchObject({ ok: true, item: { id: 'ADO-42', title: 'Fix login' } });
  });

  it('should reject the payload when the ticket key could inject a path', () => {
    expect(parseWorkItem({ issue: { key: '../../etc', fields: { summary: 'x' } } })).toEqual({
      ok: false,
      error: 'payload is neither a Jira issue event nor an Azure DevOps work item event',
    });
  });

  it('should reject the payload when the ADO title is missing', () => {
    expect(parseWorkItem({ resource: { id: 42, fields: {} } })).toEqual({ ok: false, error: 'resource fields are missing System.Title' });
  });

  it('should return the Jira issue type when the payload names one', () => {
    expect(parseWorkItem({ issue: { key: 'PROJ-7', fields: { summary: 'Add greet', issuetype: { name: 'Bug' } } } })).toMatchObject({ ok: true, workItemType: 'Bug' });
  });

  it('should return the Azure DevOps work item type when the payload names one', () => {
    expect(parseWorkItem({ resource: { id: 42, fields: { 'System.Title': 'Fix login', 'System.WorkItemType': 'User Story' } } })).toMatchObject({ ok: true, workItemType: 'User Story' });
  });

  it('should still parse the item when the type name has the wrong shape', () => {
    expect(parseWorkItem({ issue: { key: 'PROJ-7', fields: { summary: 'Add greet', issuetype: { name: 42 } } } })).toEqual({
      ok: true,
      item: { id: 'PROJ-7', title: 'Add greet', description: '', acceptanceCriteria: '' },
    });
  });
});

describe('checkAgainstTemplate', () => {
  const templates = { ticket: makeMockTicketTemplate(), defect: makeMockDefectTemplate() };

  it('should fill Jira acceptance criteria from the marked section when a template is active', () => {
    const item = makeMockWorkItem({ title: 'Add greet helper', description: 'Build it.\n\nAcceptance criteria:\n- greet returns a greeting', acceptanceCriteria: '' });

    expect(checkAgainstTemplate(item, 'Story', templates)).toEqual({ ok: true, item: { ...item, acceptanceCriteria: '- greet returns a greeting' } });
  });

  it('should name the missing fields when the item does not match its template', () => {
    const item = makeMockWorkItem({ title: 'Checkout button does nothing', description: 'Broken.', acceptanceCriteria: '' });

    expect(checkAgainstTemplate(item, 'Bug', templates)).toEqual({ ok: false, error: 'work item does not match the defect template', missing: ['stepsToReproduce', 'severity'], unclear: [] });
  });

  it('should pass the item through unchanged when no template applies', () => {
    const item = makeMockWorkItem();

    expect(checkAgainstTemplate(item, 'Bug', {})).toEqual({ ok: true, item });
  });
});

describe('richTextToPlain', () => {
  it('should extract text when the description is Atlassian Document Format', () => {
    const adf = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Hello' }] }, { type: 'paragraph', content: [{ type: 'text', text: 'World' }] }] };

    expect(richTextToPlain(adf)).toBe('Hello\nWorld');
  });
});

describe('deliveryIdOf', () => {
  it('should read the Jira identifier header when the source is jira', () => {
    expect(deliveryIdOf('jira', { 'x-atlassian-webhook-identifier': '1234-abcd' })).toBe('1234-abcd');
  });

  it('should read the GitHub delivery header when the source is github-issues', () => {
    expect(deliveryIdOf('github-issues', { 'x-github-delivery': '72d3162e-cc78-11e3-81ab-4c9367dc0958' })).toBe('72d3162e-cc78-11e3-81ab-4c9367dc0958');
  });

  it('should return undefined when the source documents no delivery header', () => {
    expect(deliveryIdOf('azure-devops-boards', { 'x-github-delivery': 'abc' })).toBeUndefined();
  });

  it('should return undefined when the header is repeated', () => {
    expect(deliveryIdOf('sentry', { 'request-id': ['a', 'b'] })).toBeUndefined();
  });

  it('should return undefined when the header holds characters outside the id pattern', () => {
    expect(deliveryIdOf('incident-io', { 'webhook-id': 'msg 1; drop' })).toBeUndefined();
  });
});

describe('signedTimestampMs', () => {
  it('should return the incident.io timestamp in milliseconds when the header is a number', () => {
    expect(signedTimestampMs('incident-io', { 'webhook-timestamp': '1676033031' })).toBe(1676033031000);
  });

  it('should read the signed Slack timestamp when the source is slack', () => {
    expect(signedTimestampMs('slack', { 'x-slack-request-timestamp': '1792659600' })).toBe(1792659600000);
  });

  it('should return undefined for a source whose docs sign no timestamp', () => {
    expect(signedTimestampMs('sentry', { 'sentry-hook-timestamp': '1676033031' })).toBeUndefined();
  });
});
