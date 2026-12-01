import { describe, expect, it } from 'vitest';
import { readError } from './api';

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

describe('readError', () => {
  it('should return the reason and the Fix line of the first problem when a command was refused', async () => {
    const response = jsonResponse(400, { command: 'config set', exitCode: 1, problems: [{ key: 'MAX_ATTEMPTS', message: 'MAX_ATTEMPTS: Too big: expected number to be <=3', fix: 'npm run factory -- config set MAX_ATTEMPTS=3' }] });

    expect(await readError(response)).toEqual({ status: 400, error: 'MAX_ATTEMPTS: Too big: expected number to be <=3', fix: 'npm run factory -- config set MAX_ATTEMPTS=3' });
  });

  it('should return only the reason when the first problem has an empty Fix line', async () => {
    const response = jsonResponse(400, { problems: [{ message: 'nothing to do', fix: '' }] });

    expect(await readError(response)).toEqual({ status: 400, error: 'nothing to do' });
  });

  it('should keep the error and fix fields when the body has an error string', async () => {
    const response = jsonResponse(502, { error: 'gateway did not answer', fix: 'npm run dev' });

    expect(await readError(response)).toEqual({ status: 502, error: 'gateway did not answer', fix: 'npm run dev' });
  });

  it('should fall back to the status line when the body is JSON with no known shape', async () => {
    expect(await readError(jsonResponse(500, { other: 1 }))).toEqual({ status: 500, error: 'HTTP 500' });
  });

  it('should return the plain text when the body is not JSON', async () => {
    expect(await readError(new Response('boom', { status: 500 }))).toEqual({ status: 500, error: 'boom' });
  });
});
