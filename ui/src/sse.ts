export interface SseFrame {
  id?: string;
  event?: string;
  data: string;
}

/**
 * Incremental SSE parser. Bytes arrive in arbitrary chunks, so partial lines are kept until the next push.
 * Comment lines (`:`) and unknown fields are ignored, as the spec says.
 */
export class SseParser {
  private buffer = '';
  private id: string | undefined;
  private event: string | undefined;
  private data: string[] = [];

  push(chunk: string): SseFrame[] {
    this.buffer += chunk.replace(/\r\n/g, '\n');
    const frames: SseFrame[] = [];
    let newline = this.buffer.indexOf('\n');
    while (newline !== -1) {
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      const frame = this.line(line);
      if (frame !== undefined) frames.push(frame);
      newline = this.buffer.indexOf('\n');
    }
    return frames;
  }

  private line(line: string): SseFrame | undefined {
    if (line === '') return this.flush();
    if (line.startsWith(':')) return undefined;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'data') this.data.push(value);
    else if (field === 'event') this.event = value;
    else if (field === 'id' && !value.includes('\0')) this.id = value;
    return undefined;
  }

  private flush(): SseFrame | undefined {
    if (this.data.length === 0) {
      this.event = undefined;
      return undefined;
    }
    const frame: SseFrame = { data: this.data.join('\n') };
    if (this.id !== undefined) frame.id = this.id;
    if (this.event !== undefined) frame.event = this.event;
    this.data = [];
    this.event = undefined;
    return frame;
  }
}

/** Reconnect delay in ms, doubling per failed attempt up to 30 s. */
export function backoffMs(attempt: number): number {
  return Math.min(30_000, 1000 * 2 ** Math.max(0, Math.min(attempt, 5)));
}
