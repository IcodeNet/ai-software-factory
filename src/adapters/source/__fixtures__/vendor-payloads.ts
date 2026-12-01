/**
 * Vendor-shaped payloads with invented content. Each keeps only fields the cited docs show (read 2026-10-22):
 * - github: https://docs.github.com/en/webhooks/webhook-events-and-payloads#issues and https://docs.github.com/en/rest/issues/issues#get-an-issue
 * - sentry: https://docs.sentry.io/organization/integrations/integration-platform/webhooks/issue-alerts/
 * - incident-io: https://docs.incident.io/openapi/webhooks.json (`public_incident.incident_created_v2`, `WebhookIncidentV2`)
 * - jira: https://developer.atlassian.com/cloud/jira/platform/webhooks/
 * - azure devops: https://learn.microsoft.com/en-us/azure/devops/service-hooks/events#workitem.created
 */
export const GITHUB_ISSUE_OPENED = {
  action: 'opened',
  issue: {
    number: 42,
    title: 'Search box drops the last character',
    body: 'Typing "lamp" searches for "lam".',
    html_url: 'https://git.example.test/sample-org/shop/issues/42',
    labels: [{ name: 'bug' }, 'frontend'],
    updated_at: '2026-10-22T08:59:00Z',
  },
  repository: { full_name: 'sample-org/shop' },
  sender: { login: 'sample-user' },
};

export const SENTRY_EVENT_ALERT = {
  action: 'triggered',
  actor: { id: 'sentry', name: 'Sentry', type: 'application' },
  data: {
    event: {
      event_id: 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6',
      issue_id: '1000001',
      title: 'TypeError: total is undefined',
      level: 'error',
      culprit: 'basket/summary.ts',
      web_url: 'https://monitor.example.test/issues/1000001/events/a1b2c3d4/',
      environment: 'production',
    },
    triggered_rule: 'Basket errors',
  },
  installation: { uuid: '00000000-0000-4000-8000-000000000001' },
};

export const INCIDENT_CREATED = {
  event_type: 'public_incident.incident_created_v2',
  'public_incident.incident_created_v2': {
    id: '01SAMPLEINCIDENT0000000001',
    reference: 'INC-7',
    name: 'Checkout latency is high',
    summary: 'p95 above 2s since 08:40.',
    permalink: 'https://incidents.example.test/incidents/7',
    mode: 'standard',
    visibility: 'public',
    severity: { id: 'sev1', name: 'Major', rank: 2, description: 'Big', created_at: '2026-10-22T08:40:00Z', updated_at: '2026-10-22T08:40:00Z' },
    incident_status: { id: 'st1', name: 'Investigating', category: 'live', rank: 1, description: 'Live', created_at: '2026-10-22T08:40:00Z', updated_at: '2026-10-22T08:40:00Z' },
    created_at: '2026-10-22T08:41:00Z',
    updated_at: '2026-10-22T08:45:00Z',
  },
};

export const INCIDENT_PRIVATE_CREATED = { event_type: 'private_incident.incident_created_v2', 'private_incident.incident_created_v2': { id: '01SAMPLEPRIVATE' } };

export const JIRA_ISSUE_CREATED = {
  webhookEvent: 'jira:issue_created',
  issue: { key: 'SHOP-12', fields: { summary: 'Add gift wrap option', description: 'Customers want gift wrap at checkout.', issuetype: { name: 'Story' } } },
};

export const ADO_BUG_CREATED = {
  eventType: 'workitem.created',
  resource: { id: 5, rev: 1, fields: { 'System.Title': 'Voucher total is wrong', 'System.WorkItemType': 'Bug', 'System.Description': 'Total ignores the voucher.' } },
};
