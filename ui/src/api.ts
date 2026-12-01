export const TOKEN_HEADER = 'x-factory-ui-token';

let token: string | undefined;

export function setToken(value: string | undefined): void {
  token = value;
}

export function hasToken(): boolean {
  return token !== undefined;
}

export interface ApiError {
  status: number;
  error: string;
  fix?: string;
}

export type ApiResult<T> = { ok: true; data: T } | { ok: false; error: ApiError };

function headers(withBody: boolean): Record<string, string> {
  const result: Record<string, string> = { [TOKEN_HEADER]: token ?? '' };
  if (withBody) result['content-type'] = 'application/json';
  return result;
}

/** A refused command answers `{ problems: [{ message, fix }] }`; the first problem is the reason the person needs. */
function firstProblem(record: Record<string, unknown>): { message: string; fix?: string } | undefined {
  const problems = record.problems;
  if (!Array.isArray(problems) || problems.length === 0) return undefined;
  const first: unknown = problems[0];
  if (typeof first !== 'object' || first === null) return undefined;
  const { message, fix } = first as Record<string, unknown>;
  if (typeof message !== 'string') return undefined;
  return { message, ...(typeof fix === 'string' && fix !== '' ? { fix } : {}) };
}

export async function readError(response: Response): Promise<ApiError> {
  const text = await response.text();
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === 'object' && parsed !== null) {
      const record = parsed as Record<string, unknown>;
      const problem = typeof record.error === 'string' ? undefined : firstProblem(record);
      if (problem !== undefined) return { status: response.status, error: problem.message, ...(problem.fix === undefined ? {} : { fix: problem.fix }) };
      return {
        status: response.status,
        error: typeof record.error === 'string' ? record.error : `HTTP ${response.status}`,
        ...(typeof record.fix === 'string' ? { fix: record.fix } : {}),
      };
    }
  } catch {
    // Not JSON: fall through to the status line.
  }
  return { status: response.status, error: text === '' ? `HTTP ${response.status}` : text };
}

export async function apiRequest<T>(method: 'GET' | 'POST' | 'DELETE', path: string, body?: unknown): Promise<ApiResult<T>> {
  try {
    const response = await fetch(path, {
      method,
      headers: headers(body !== undefined),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok) return { ok: false, error: await readError(response) };
    return { ok: true, data: (await response.json()) as T };
  } catch (error) {
    return { ok: false, error: { status: 0, error: error instanceof Error ? error.message : 'network error' } };
  }
}

/** Opens an SSE stream with the token header; EventSource cannot send headers, so fetch is used instead. */
export async function openStream(path: string, lastEventId: string | undefined, signal: AbortSignal): Promise<Response> {
  const extra: Record<string, string> = { ...headers(false), accept: 'text/event-stream' };
  if (lastEventId !== undefined) extra['last-event-id'] = lastEventId;
  return fetch(path, { method: 'GET', headers: extra, signal });
}
