export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly url: string,
  ) {
    super(`HTTP ${status} from ${url}`);
    this.name = 'HttpError';
  }
}

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export interface PostJsonOptions {
  url: string;
  body: unknown;
  headers: Record<string, string>;
  timeoutMs: number;
  fetchImpl?: FetchLike;
  signal?: AbortSignal;
}

export function bearer(token: string | undefined): Record<string, string> {
  return token ? { Authorization: `Bearer ${token}` } : {};
}

/** The error carries only status and URL, never headers or the response body. */
export async function postJson(options: PostJsonOptions): Promise<unknown> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeout = AbortSignal.timeout(options.timeoutMs);
  const response = await fetchImpl(options.url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...options.headers },
    body: JSON.stringify(options.body),
    signal: options.signal ? AbortSignal.any([timeout, options.signal]) : timeout,
  });
  if (!response.ok) {
    throw new HttpError(response.status, options.url);
  }
  try {
    return await response.json();
  } catch (error) {
    if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) throw error;
    throw new BadBodyError(options.url);
  }
}

/** Thrown when a 2xx reply is not JSON. It carries no part of the body, which could hold anything the server chose to send. */
export class BadBodyError extends Error {
  constructor(readonly url: string) {
    super(`the reply from ${url} was not JSON`);
    this.name = 'BadBodyError';
  }
}

/**
 * One plain sentence for any failure of an outgoing call, so a person never sees a parser message or a bare
 * "fetch failed". The result never contains a header, a key or any part of a response body.
 */
export function describeCallFailure(error: unknown): string {
  if (error instanceof HttpError) return `HTTP ${error.status}`;
  if (error instanceof BadBodyError) return 'the reply was not JSON (the address may point at a web page)';
  if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) return 'no complete answer before the time limit';
  if (error instanceof TypeError && error.message === 'fetch failed') return 'could not connect (check the address and that the server is running)';
  if (error instanceof Error && error.name === 'SyntaxError') return 'the reply was not JSON (the address may point at a web page)';
  return 'the request failed';
}

/**
 * Some hosted models refuse a `temperature` field with HTTP 400. Runs the call with it; on that 400 runs it once
 * more without, and tells the caller to stop sending it. Any other failure is passed on unchanged.
 */
export async function withTemperatureFallback<T>(sendTemperature: boolean, call: (includeTemperature: boolean) => Promise<T>): Promise<{ value: T; sendTemperature: boolean }> {
  try {
    return { value: await call(sendTemperature), sendTemperature };
  } catch (error) {
    if (!sendTemperature || !(error instanceof HttpError) || error.status !== 400) throw error;
    return { value: await call(false), sendTemperature: false };
  }
}
