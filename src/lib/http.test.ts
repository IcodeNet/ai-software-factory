import { describe, expect, it, vi } from 'vitest';
import { BadBodyError, describeCallFailure, HttpError, postJson, withTemperatureFallback } from './http';

const MARKER = 'sk-invented-marker-should-not-appear';

describe('describeCallFailure', () => {
  it('should name the status when the server answered with an error status', () => {
    expect(describeCallFailure(new HttpError(429, 'http://x'))).toBe('HTTP 429');
  });

  it('should say the reply was not JSON and hint at a web page when the body was not JSON', () => {
    expect(describeCallFailure(new BadBodyError('http://x'))).toBe('the reply was not JSON (the address may point at a web page)');
  });

  it('should say the reply was not JSON when a parser SyntaxError reaches it', () => {
    expect(describeCallFailure(new SyntaxError("Unexpected token '<'"))).toBe('the reply was not JSON (the address may point at a web page)');
  });

  it('should say there was no answer in time when the call timed out', () => {
    expect(describeCallFailure(new DOMException('timed out', 'TimeoutError'))).toBe('no complete answer before the time limit');
  });

  it('should say there was no answer in time when the call was aborted', () => {
    expect(describeCallFailure(new DOMException('aborted', 'AbortError'))).toBe('no complete answer before the time limit');
  });

  it('should tell the person to check the address when the connection failed', () => {
    expect(describeCallFailure(new TypeError('fetch failed'))).toBe('could not connect (check the address and that the server is running)');
  });

  it('should give a generic sentence and never the original text when the error is unknown', () => {
    expect(describeCallFailure(new Error(`boom ${MARKER}`))).toBe('the request failed');
  });

  it('should give a generic sentence when the thrown value is not an error', () => {
    expect(describeCallFailure(`oops ${MARKER}`)).toBe('the request failed');
  });
});

describe('postJson body handling', () => {
  const OPTIONS = { url: 'http://example.test/x', body: {}, headers: {}, timeoutMs: 1000 };

  it('should throw BadBodyError and not a SyntaxError when a 200 reply is not JSON', async () => {
    const fetchImpl = async () => new Response('<html>Sign in</html>', { status: 200 });

    await expect(postJson({ ...OPTIONS, fetchImpl })).rejects.toBeInstanceOf(BadBodyError);
  });

  it('should keep the body text out of the error when a 200 reply is not JSON', async () => {
    const fetchImpl = async () => new Response(`<html>${MARKER}</html>`, { status: 200 });

    const error = await postJson({ ...OPTIONS, fetchImpl }).catch((caught: unknown) => caught);

    expect(JSON.stringify([(error as Error).message, (error as Error).name])).not.toContain(MARKER);
  });

  it('should return the parsed value when the reply is JSON', async () => {
    const fetchImpl = async () => new Response('{"ok":true}', { status: 200 });

    await expect(postJson({ ...OPTIONS, fetchImpl })).resolves.toEqual({ ok: true });
  });

  it('should throw HttpError with the status when the server answers an error status', async () => {
    const fetchImpl = async () => new Response('nope', { status: 503 });

    await expect(postJson({ ...OPTIONS, fetchImpl })).rejects.toMatchObject({ name: 'HttpError', status: 503 });
  });
});

describe('withTemperatureFallback', () => {
  it('should send the temperature first and keep sending it when the call works', async () => {
    const call = vi.fn(async (_include: boolean) => 'ok');

    const result = await withTemperatureFallback(true, call);

    expect([result, call.mock.calls]).toEqual([{ value: 'ok', sendTemperature: true }, [[true]]]);
  });

  it('should retry once without it and stop sending it when the server answers 400', async () => {
    const call = vi.fn(async (include: boolean) => {
      if (include) throw new HttpError(400, 'http://x');
      return 'ok';
    });

    const result = await withTemperatureFallback(true, call);

    expect([result, call.mock.calls]).toEqual([{ value: 'ok', sendTemperature: false }, [[true], [false]]]);
  });

  it('should not retry when the temperature was already left out', async () => {
    const call = vi.fn(async (_include: boolean) => {
      throw new HttpError(400, 'http://x');
    });

    await expect(withTemperatureFallback(false, call)).rejects.toThrow('HTTP 400');
    expect(call).toHaveBeenCalledTimes(1);
  });

  it.each([401, 429, 500])('should not retry on HTTP %i', async (status) => {
    const call = vi.fn(async (_include: boolean) => {
      throw new HttpError(status, 'http://x');
    });

    await expect(withTemperatureFallback(true, call)).rejects.toThrow(`HTTP ${status}`);
    expect(call).toHaveBeenCalledTimes(1);
  });

  it('should not retry when the failure is not an HTTP status', async () => {
    const call = vi.fn(async (_include: boolean) => {
      throw new TypeError('fetch failed');
    });

    await expect(withTemperatureFallback(true, call)).rejects.toThrow('fetch failed');
    expect(call).toHaveBeenCalledTimes(1);
  });
});
