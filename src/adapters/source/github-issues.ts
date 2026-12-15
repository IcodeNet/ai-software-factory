/**
 * GitHub Issues webhook source, built only from GitHub's published docs (read 2026-10-22):
 * - Payloads: https://docs.github.com/en/webhooks/webhook-events-and-payloads#issues
 * - Signature: https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries
 * - Issue object fields: https://docs.github.com/en/rest/issues/issues#get-an-issue
 * Fields read: header `X-GitHub-Event`, `X-Hub-Signature-256`; body `action`, `issue.number`, `issue.title`, `issue.body`,
 * `issue.html_url`, `issue.labels[]` (string or `{ name }`), `issue.updated_at`, `repository.full_name`. Nothing else.
 */
import { z } from 'zod';
import type { InboundRequest, LabelledWorkEvent, SourcePort } from '../../ports/source';
import { SourcePayloadError } from '../../ports/source';
import { checkedEvent, nowIso, parseJsonBody, requireHexSignature, safeId, singleHeader, zodIssues } from './shared';

export const GITHUB_ISSUES_ID = 'github-issues';

/** Actions that change what the issue asks for. Assignment, pinning and locking do not, so they are ignored. */
export const HANDLED_ACTIONS = ['opened', 'edited', 'reopened', 'labeled', 'unlabeled'] as const;

const labelSchema = z.union([z.string(), z.looseObject({ name: z.string() })]).transform((label) => (typeof label === 'string' ? label : label.name));

const issuesPayloadSchema = z.looseObject({
  action: z.string(),
  issue: z.looseObject({
    number: z.number().int().positive(),
    title: z.string().min(1).max(1000),
    body: z.string().nullable().optional(),
    html_url: z.url(),
    labels: z.array(labelSchema).default([]),
    updated_at: z.string().optional(),
  }),
  repository: z.looseObject({ full_name: z.string().min(1).max(200) }),
});

/** The origin link is kept only when it points at the same repository and issue the payload names, because write-back comments on it. */
function issueLinkAgrees(htmlUrl: string, fullName: string, issueNumber: number): boolean {
  const url = new URL(htmlUrl);
  return url.protocol === 'https:' && url.search === '' && url.hash === '' && url.pathname === `/${fullName}/issues/${issueNumber}`;
}

export interface GithubIssuesOptions {
  secret: string;
  now?: () => Date;
}

export function createGithubIssuesSource(options: GithubIssuesOptions): SourcePort {
  const now = options.now ?? (() => new Date());
  return {
    id: GITHUB_ISSUES_ID,
    handleWebhook: async (request: InboundRequest): Promise<LabelledWorkEvent[]> => {
      requireHexSignature(GITHUB_ISSUES_ID, request, 'x-hub-signature-256', options.secret, 'sha256=');
      if (singleHeader(request, 'x-github-event') !== 'issues') return [];
      const parsed = issuesPayloadSchema.safeParse(parseJsonBody(GITHUB_ISSUES_ID, request));
      if (!parsed.success) throw new SourcePayloadError(GITHUB_ISSUES_ID, zodIssues(parsed.error));
      const { action, issue, repository } = parsed.data;
      if (!HANDLED_ACTIONS.some((handled) => handled === action)) return [];
      const key = safeId(`${repository.full_name}#${issue.number}`);
      const labels = issue.labels.map((label) => label.trim().slice(0, 50)).filter((label) => label.length > 0);
      return [
        checkedEvent(GITHUB_ISSUES_ID, {
          id: `${GITHUB_ISSUES_ID}:${key}:${safeId(action)}:${safeId(issue.updated_at ?? nowIso(now))}`,
          kind: 'ticket',
          source: GITHUB_ISSUES_ID,
          receivedAt: nowIso(now),
          title: issue.title,
          body: (issue.body ?? '').slice(0, 100_000),
          links: issueLinkAgrees(issue.html_url, repository.full_name, issue.number) ? [{ rel: 'origin', url: issue.html_url }] : [],
          fingerprint: `${GITHUB_ISSUES_ID}:${key}`,
          correlationId: `${GITHUB_ISSUES_ID}:${key}`,
          hops: 0,
          revision: 0,
          labels,
          raw: parsed.data,
        }),
      ];
    },
  };
}
