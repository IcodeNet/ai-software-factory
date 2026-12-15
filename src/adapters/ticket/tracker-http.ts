import { describeCallFailure, HttpError, type FetchLike } from '../../lib/http';
import { redactText } from '../../events/redact';
import { TicketUnavailableError, type DryRunDraft, type TicketDraft } from '../../ports/ticket';

export interface TrackerRequest {
  method: 'POST' | 'PATCH';
  url: string;
  headers: Record<string, string>;
  body: unknown;
  timeoutMs?: number;
  fetchImpl?: FetchLike;
}

/** Errors carry the status and URL only, never the token or the response body. */
export async function trackerRequest(provider: string, request: TrackerRequest): Promise<unknown> {
  let response: Response;
  try {
    response = await (request.fetchImpl ?? fetch)(request.url, {
      method: request.method,
      headers: { Accept: 'application/json', ...request.headers },
      body: JSON.stringify(request.body),
      signal: AbortSignal.timeout(request.timeoutMs ?? 15_000),
    });
  } catch (error) {
    throw new TicketUnavailableError(provider, describeCallFailure(error));
  }
  if (!response.ok) throw new TicketUnavailableError(provider, new HttpError(response.status, request.url).message, response.status);
  try {
    return await response.json();
  } catch (error) {
    throw new TicketUnavailableError(provider, describeCallFailure(error));
  }
}

const COMMENT_ONLY = 'this adapter can only comment so far; use github-issues or file to create, edit or move tickets';

export function unsupported(provider: string): TicketUnavailableError {
  return new TicketUnavailableError(provider, COMMENT_ONLY);
}

/** A dry run sends nothing, so it still previews the draft; the warning says a real send would be refused. */
export function commentOnlyDryRun(provider: string, draft: TicketDraft): DryRunDraft {
  return { mode: 'dry-run', draft: { ...draft, title: redactText(draft.title), body: redactText(draft.body) }, wouldSend: { refused: COMMENT_ONLY }, warnings: [`${provider}: ${COMMENT_ONLY}`] };
}

const HTTPS_URL = /^https:\/\/([A-Za-z0-9.-]{1,253}(?::\d{1,5})?)(\/[^?#]*)?$/;

function hostAndPath(url: string): { host: string; path: string } | undefined {
  const match = HTTPS_URL.exec(url);
  return match?.[1] === undefined ? undefined : { host: match[1].toLowerCase(), path: match[2] ?? '' };
}

/**
 * The rest of `link` after the configured tracker address, or nothing when the link is not under it. Only plain
 * https host names match (no userinfo), compared without letter case as DNS does; the path is compared exactly
 * and the caller checks the rest strictly.
 */
export function linkTail(link: string | undefined, baseUrl: string | undefined): string | undefined {
  const target = link === undefined ? undefined : hostAndPath(link);
  const base = baseUrl === undefined ? undefined : hostAndPath(baseUrl);
  if (target === undefined || base === undefined || target.host !== base.host) return undefined;
  const prefix = `${base.path.replace(/\/+$/, '')}/`;
  return target.path.startsWith(prefix) ? target.path.slice(prefix.length) : undefined;
}

/** The link's host when it is a plain https address, for a log line. */
export function linkHost(link: string | undefined): string | undefined {
  return link === undefined ? undefined : hostAndPath(link)?.host;
}
