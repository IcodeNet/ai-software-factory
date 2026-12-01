import fs from 'node:fs';
import path from 'node:path';
import { redactText } from '../../events/redact';
import { redactChange } from './redact-change';
import type { DryRunDraft, TicketDraft, TicketPort, TicketRef, TicketUpdate } from '../../ports/ticket';
import { TicketUnavailableError } from '../../ports/ticket';

export const FILE_TICKET_ID = 'file';

const REF_PATTERN = /^TKT-\d{4,9}$/;

/** What the file holds. Text is redacted before it is written, so the folder never keeps a secret. */
export interface StoredTicket {
  ref: string;
  state: string;
  draft: TicketDraft;
  comments: Array<{ commentId: string; body: string; at: string }>;
  history: Array<{ at: string; change: string }>;
}

export interface FileTicketOptions {
  dir: string;
  now?: () => Date;
}

function redactDraft(draft: TicketDraft): TicketDraft {
  return { ...draft, title: redactText(draft.title), body: redactText(draft.body) };
}

function markdownOf(ticket: StoredTicket): string {
  const { draft } = ticket;
  const meta = [`- **Ref:** ${ticket.ref}`, `- **State:** ${ticket.state}`, `- **Type:** ${draft.type}`, `- **Project:** ${draft.project}`, `- **Labels:** ${draft.labels.join(', ') || 'none'}`, `- **Correlation:** ${draft.correlationId}`];
  const comments = ticket.comments.map((comment) => `### ${comment.commentId} (${comment.at})\n\n${comment.body}`);
  return [`# ${draft.title}`, meta.join('\n'), draft.body, ...(comments.length > 0 ? ['## Comments', ...comments] : [])].join('\n\n') + '\n';
}

/** The free default tracker: one JSON file and one markdown file per ticket in a folder. */
export class FileTicketAdapter implements TicketPort {
  readonly id = FILE_TICKET_ID;
  private readonly dir: string;
  private readonly now: () => Date;

  constructor(options: FileTicketOptions) {
    this.dir = path.resolve(options.dir);
    this.now = options.now ?? (() => new Date());
  }

  create(draft: TicketDraft, options: { dryRun: true }): Promise<DryRunDraft>;
  create(draft: TicketDraft, options?: { dryRun?: false }): Promise<TicketRef>;
  async create(draft: TicketDraft, options?: { dryRun?: boolean }): Promise<DryRunDraft | TicketRef> {
    const safe = redactDraft(draft);
    if (options?.dryRun) return { mode: 'dry-run', draft: safe, wouldSend: { file: 'TKT-<next>.json', draft: safe }, warnings: [] };
    fs.mkdirSync(this.dir, { recursive: true });
    const ticket: StoredTicket = { ref: this.nextRef(), state: 'open', draft: safe, comments: [], history: [{ at: this.now().toISOString(), change: 'created' }] };
    this.write(ticket);
    return this.refOf(ticket.ref);
  }

  async update(ref: string, change: TicketUpdate): Promise<TicketRef> {
    const ticket = this.read(ref);
    const draft: TicketDraft = { ...ticket.draft, ...redactChange(change) };
    this.write({ ...ticket, draft, history: [...ticket.history, { at: this.now().toISOString(), change: `updated ${Object.keys(change).join(', ')}` }] });
    return this.refOf(ref);
  }

  async comment(ref: string, body: string): Promise<{ commentId: string }> {
    const ticket = this.read(ref);
    const commentId = `${ref}-c${ticket.comments.length + 1}`;
    this.write({ ...ticket, comments: [...ticket.comments, { commentId, body: redactText(body), at: this.now().toISOString() }] });
    return { commentId };
  }

  async transition(ref: string, toState: string, reason?: string): Promise<TicketRef> {
    const ticket = this.read(ref);
    const note = reason === undefined ? `moved to ${toState}` : `moved to ${toState}: ${redactText(reason)}`;
    this.write({ ...ticket, state: toState, history: [...ticket.history, { at: this.now().toISOString(), change: note }] });
    return this.refOf(ref);
  }

  private refOf(ref: string): TicketRef {
    return { ref, url: `file://${path.join(this.dir, `${ref}.md`)}` };
  }

  private nextRef(): string {
    const numbers = fs
      .readdirSync(this.dir)
      .map((name) => /^TKT-(\d+)\.json$/.exec(name)?.[1])
      .filter((value): value is string => value !== undefined)
      .map(Number);
    return `TKT-${String(Math.max(0, ...numbers) + 1).padStart(4, '0')}`;
  }

  /** The ref is checked against a strict pattern first, so it can never name a path outside the folder. */
  private read(ref: string): StoredTicket {
    if (!REF_PATTERN.test(ref)) throw new TicketUnavailableError(FILE_TICKET_ID, `ref ${ref.slice(0, 40)} is not a file ticket ref`);
    const file = path.join(this.dir, `${ref}.json`);
    if (!fs.existsSync(file)) throw new TicketUnavailableError(FILE_TICKET_ID, `no ticket ${ref}`);
    return JSON.parse(fs.readFileSync(file, 'utf8')) as StoredTicket;
  }

  private write(ticket: StoredTicket): void {
    fs.writeFileSync(path.join(this.dir, `${ticket.ref}.json`), `${JSON.stringify(ticket, null, 2)}\n`);
    fs.writeFileSync(path.join(this.dir, `${ticket.ref}.md`), markdownOf(ticket));
  }
}
