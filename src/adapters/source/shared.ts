import { createHash, createHmac } from 'node:crypto';
import { secretsMatch } from '../../lib/secret-compare';
import { z } from 'zod';
import { SourceAuthError, SourcePayloadError, type InboundRequest, type LabelledWorkEvent } from '../../ports/source';
import { workEventSchema } from '../../ports/work-event';

/** Node lower-cases header names; a repeated header arrives as an array and is refused, since only one value can be signed. */
export function singleHeader(request: InboundRequest, name: string): string | undefined {
  const value = request.headers[name.toLowerCase()];
  return typeof value === 'string' ? value : undefined;
}


export function hmacHex(key: string | Buffer, data: string | Buffer): string {
  return createHmac('sha256', key).update(data).digest('hex');
}

export function hmacBase64(key: Buffer, data: string | Buffer): string {
  return createHmac('sha256', key).update(data).digest('base64');
}

/** Checks `<prefix><hex HMAC-SHA256 of the raw body>` in one header; throws SourceAuthError when it is missing or wrong. */
export function requireHexSignature(source: string, request: InboundRequest, header: string, secret: string, prefix: string): void {
  const presented = singleHeader(request, header);
  if (presented === undefined) throw new SourceAuthError(source, `missing ${header} header`);
  if (!secretsMatch(presented.trim().toLowerCase(), `${prefix}${hmacHex(secret, request.rawBody)}`)) throw new SourceAuthError(source, `${header} does not match`);
}

/** Runs only after the signature passed, so a parse failure is a 400 and never a 401. */
export function parseJsonBody(source: string, request: InboundRequest): unknown {
  try {
    return JSON.parse(request.rawBody.toString('utf8'));
  } catch {
    throw new SourcePayloadError(source, ['body is not valid JSON']);
  }
}

export function zodIssues(error: z.ZodError): string[] {
  return error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`);
}

/** Lower-cased, digits collapsed to `#`, so `timeout after 3012ms` and `timeout after 2990ms` are one problem. */
export function normaliseTitle(title: string): string {
  return title.toLowerCase().replace(/\d+/g, '#').replace(/\s+/g, ' ').trim();
}

/** A stable hash, so the stored fingerprint never carries the words it was built from. */
export function hashFingerprint(source: string, parts: Array<string | undefined>): string {
  const digest = createHash('sha256')
    .update(parts.map((part) => part ?? '').join('\u0000'))
    .digest('hex')
    .slice(0, 32);
  return `${source}:${digest}`;
}

const SAFE_ID = /[^A-Za-z0-9._:-]/g;

/** Vendor ids come from outside, so only a narrow character set reaches event ids and run ids. */
export function safeId(value: string): string {
  return value.replace(SAFE_ID, '_').slice(0, 150);
}

/** Every adapter's last step: the neutral schema must accept what the mapping built. */
export function checkedEvent(source: string, event: LabelledWorkEvent): LabelledWorkEvent {
  const result = workEventSchema.safeParse(event);
  if (!result.success) throw new SourcePayloadError(source, zodIssues(result.error));
  return event;
}

export function nowIso(now: () => Date): string {
  return now().toISOString();
}
