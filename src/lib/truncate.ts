/** The marker left where bytes were cut, so a model (or a human) can see the input is partial. */
export function omittedMarker(bytes: number): string {
  return `[... ${bytes} bytes omitted ...]`;
}

/** UTF-8 continuation bytes look like 10xxxxxx; a cut must not land on one or the text decodes with a broken char. */
function isContinuationByte(byte: number | undefined): boolean {
  return byte !== undefined && (byte & 0xc0) === 0x80;
}

/**
 * Keeps the first and last parts of `text` within `maxBytes` (UTF-8) and puts a marker in the middle. Failures and
 * risky changes often sit at the end of a log or diff, so dropping the tail silently would hide them. Text that
 * already fits is returned unchanged; the marker itself is not counted against the budget.
 */
export function headTail(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= maxBytes) return text;
  let headEnd = Math.floor(maxBytes / 2);
  while (headEnd > 0 && isContinuationByte(bytes[headEnd])) headEnd--;
  let tailStart = bytes.length - (maxBytes - Math.floor(maxBytes / 2));
  while (tailStart < bytes.length && isContinuationByte(bytes[tailStart])) tailStart++;
  const head = bytes.subarray(0, headEnd).toString('utf8');
  const tail = bytes.subarray(tailStart).toString('utf8');
  return `${head}\n${omittedMarker(tailStart - headEnd)}\n${tail}`;
}
