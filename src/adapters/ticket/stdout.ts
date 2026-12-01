import { redactText } from '../../events/redact';
import { redactChange } from './redact-change';
import type { DryRunDraft, TicketDraft, TicketPort, TicketRef, TicketUpdate } from '../../ports/ticket';

export const STDOUT_TICKET_ID = 'stdout';

/** Where lines go; process.stdout in production, a recorder in tests. */
export interface LineWriter {
  write(line: string): unknown;
}

/** Prints one JSON line per call and keeps nothing. Useful for dry runs and piping into other tools. */
export class StdoutTicketAdapter implements TicketPort {
  readonly id = STDOUT_TICKET_ID;
  private count = 0;

  constructor(private readonly out: LineWriter = process.stdout) {}

  create(draft: TicketDraft, options: { dryRun: true }): Promise<DryRunDraft>;
  create(draft: TicketDraft, options?: { dryRun?: false }): Promise<TicketRef>;
  async create(draft: TicketDraft, options?: { dryRun?: boolean }): Promise<DryRunDraft | TicketRef> {
    const safe: TicketDraft = { ...draft, title: redactText(draft.title), body: redactText(draft.body) };
    if (options?.dryRun) return { mode: 'dry-run', draft: safe, wouldSend: safe, warnings: [] };
    this.count += 1;
    const ref = `STDOUT-${this.count}`;
    this.emit({ op: 'ticket.create', ref, draft: safe });
    return { ref, url: `stdout:${ref}` };
  }

  async update(ref: string, change: TicketUpdate): Promise<TicketRef> {
    this.emit({ op: 'ticket.update', ref, change: redactChange(change) });
    return { ref, url: `stdout:${ref}` };
  }

  async comment(ref: string, body: string): Promise<{ commentId: string }> {
    this.emit({ op: 'ticket.comment', ref, body: redactText(body) });
    return { commentId: `${ref}-comment` };
  }

  async transition(ref: string, toState: string, reason?: string): Promise<TicketRef> {
    this.emit({ op: 'ticket.transition', ref, toState, ...(reason === undefined ? {} : { reason: redactText(reason) }) });
    return { ref, url: `stdout:${ref}` };
  }

  private emit(record: Record<string, unknown>): void {
    this.out.write(`${JSON.stringify(record)}\n`);
  }
}
