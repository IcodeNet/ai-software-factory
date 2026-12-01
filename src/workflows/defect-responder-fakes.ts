import type { Completion, CompletionOptions, ModelPort } from '../ports/model';
import type { Notification, NotifyPort, NotifyResult } from '../ports/notify';
import type { RetrievalQuery, RetrievalResult, RetrievedItem, RetrieverPort } from '../ports/retriever';
import type { DryRunDraft, TicketDraft, TicketPort, TicketRef, TicketUpdate } from '../ports/ticket';

/** Keeps every notice in memory. Stands in for the notify adapters in tests and the offline sample. */
export class InMemoryNotify implements NotifyPort {
  readonly id = 'in-memory';
  readonly sent: Notification[] = [];

  async send(notification: Notification): Promise<NotifyResult> {
    this.sent.push(notification);
    return { provider: this.id, delivered: true, messageId: `msg-${this.sent.length}` };
  }
}

/** Records comments and created tickets; nothing leaves the process. */
export class InMemoryTicket implements TicketPort {
  readonly id = 'in-memory';
  readonly comments: { ref: string; body: string }[] = [];
  readonly created: TicketDraft[] = [];

  create(draft: TicketDraft, options: { dryRun: true }): Promise<DryRunDraft>;
  create(draft: TicketDraft, options?: { dryRun?: false }): Promise<TicketRef>;
  async create(draft: TicketDraft, options?: { dryRun?: boolean }): Promise<DryRunDraft | TicketRef> {
    if (options?.dryRun) return { mode: 'dry-run', draft, wouldSend: draft, warnings: [] };
    this.created.push(draft);
    const ref = `MEM-${this.created.length}`;
    return { ref, url: `https://tracker.example.test/${ref}` };
  }

  async update(ref: string, _change: TicketUpdate): Promise<TicketRef> {
    return { ref, url: `https://tracker.example.test/${ref}` };
  }

  async comment(ref: string, body: string): Promise<{ commentId: string }> {
    this.comments.push({ ref, body });
    return { commentId: `comment-${this.comments.length}` };
  }

  async transition(ref: string): Promise<TicketRef> {
    return { ref, url: `https://tracker.example.test/${ref}` };
  }
}

/** Returns the given replies in order, then repeats the last one; records each prompt it was sent. */
export class ScriptedModel implements ModelPort {
  readonly id = 'scripted';
  readonly prompts: string[] = [];

  constructor(private readonly replies: readonly string[]) {}

  async complete(prompt: string, _options: CompletionOptions): Promise<Completion> {
    this.prompts.push(prompt);
    const text = this.replies[Math.min(this.prompts.length - 1, this.replies.length - 1)] ?? '';
    return { text, provider: this.id, model: 'scripted' };
  }
}

/** Answers every query with the same hits. */
export class FixedRetriever implements RetrieverPort {
  readonly id = 'fixed';
  readonly queries: RetrievalQuery[] = [];

  constructor(private readonly items: readonly RetrievedItem[]) {}

  async query(query: RetrievalQuery): Promise<RetrievalResult> {
    this.queries.push(query);
    return { provider: this.id, items: [...this.items] };
  }
}
