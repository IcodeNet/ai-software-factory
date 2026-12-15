/** Work-tracker port: create and change tickets in a tracker such as Jira, Azure Boards or GitHub Issues. */
export interface TicketDraft {
  project: string;
  title: string;
  body: string;
  /** Tracker type name, for example `Bug` or `Task`. */
  type: string;
  labels: string[];
  priority?: string;
  assignee?: string;
  parentRef?: string;
  /** Correlation id of the chain that produced the draft, so the ticket can be traced back. */
  correlationId: string;
}

/** A draft that was checked but not sent. Gates show this to a human before anything is created. */
export interface DryRunDraft {
  mode: 'dry-run';
  draft: TicketDraft;
  /** Tracker-specific request the adapter would send, after redaction. */
  wouldSend: unknown;
  warnings: string[];
}

/** `ref` is the tracker's own key (for example `PROJ-12`); `url` is its web page. */
export interface TicketRef {
  ref: string;
  url: string;
}

export interface TicketUpdate {
  title?: string;
  body?: string;
  labels?: string[];
  priority?: string;
  assignee?: string;
}

export interface TicketPort {
  readonly id: string;
  /** With `dryRun: true` nothing is written to the tracker and a DryRunDraft comes back. */
  create(draft: TicketDraft, options: { dryRun: true }): Promise<DryRunDraft>;
  create(draft: TicketDraft, options?: { dryRun?: false }): Promise<TicketRef>;
  update(ref: string, change: TicketUpdate): Promise<TicketRef>;
  comment(ref: string, body: string): Promise<{ commentId: string }>;
  /** Moves the ticket to a named state. Adapters map neutral names to the tracker's own states. */
  transition(ref: string, toState: string, reason?: string): Promise<TicketRef>;
}

export class TicketUnavailableError extends Error {
  constructor(
    readonly provider: string,
    reason: string,
    /** The HTTP status when the tracker answered with an error. */
    readonly status?: number,
  ) {
    super(`ticket provider ${provider} unavailable: ${reason}`);
    this.name = 'TicketUnavailableError';
  }
}
