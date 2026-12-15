import { describeCallFailure, HttpError, type FetchLike } from '../../lib/http';
import { TicketUnavailableError } from '../../ports/ticket';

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
  if (!response.ok) throw new TicketUnavailableError(provider, new HttpError(response.status, request.url).message);
  try {
    return await response.json();
  } catch (error) {
    throw new TicketUnavailableError(provider, describeCallFailure(error));
  }
}

export function unsupported(provider: string): TicketUnavailableError {
  return new TicketUnavailableError(provider, 'this adapter can only comment so far; use github-issues or file to create, edit or move tickets');
}

/**
 * The rest of `link` after the configured tracker address, or nothing when the link is not under it. Compared as
 * text, so a different host, port, scheme or a userinfo trick never matches; the caller checks the rest strictly.
 */
export function linkTail(link: string | undefined, baseUrl: string | undefined): string | undefined {
  if (link === undefined || baseUrl === undefined || !baseUrl.startsWith('https://')) return undefined;
  const base = `${baseUrl.replace(/\/+$/, '')}/`;
  return link.startsWith(base) ? link.slice(base.length) : undefined;
}
