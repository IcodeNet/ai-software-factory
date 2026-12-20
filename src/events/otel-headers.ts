/**
 * Reads `OTEL_EXPORTER_OTLP_HEADERS`: `name=value` pairs separated by commas, the form the OpenTelemetry exporter settings use
 * (W3C Baggage list, no `;` properties). Values may be percent-encoded. Returns undefined when any pair is malformed, so the
 * caller can reject the setting without printing it.
 */
const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,100}$/;

/** Headers the exporter sets itself, so a setting cannot change what is sent or how. */
const RESERVED = new Set(['content-type', 'content-length', 'host', 'transfer-encoding', 'connection']);

export function parseOtlpHeaders(raw: string | undefined): Record<string, string> | undefined {
  if (raw === undefined || raw.trim() === '') return {};
  const headers: Record<string, string> = {};
  for (const pair of raw.split(',')) {
    const at = pair.indexOf('=');
    if (at < 1) return undefined;
    const name = pair.slice(0, at).trim();
    let value: string;
    try {
      value = decodeURIComponent(pair.slice(at + 1).trim());
    } catch {
      return undefined;
    }
    if (!HEADER_NAME.test(name) || RESERVED.has(name.toLowerCase()) || /[\r\n\0]/.test(value)) return undefined;
    headers[name] = value;
  }
  return headers;
}
