import { z } from 'zod';

/**
 * Neutral work event. Every source (tracker, error monitor, chat export) is turned into this one shape,
 * so the router and workflows never read vendor payloads.
 */
export const WORK_EVENT_KINDS = ['ticket', 'defect', 'alert', 'change', 'signal'] as const;

/** ticket: a work item. defect: a reported bug. alert: a monitor firing. change: a deploy or config change. signal: raw text that may hold a risk. */
export type WorkEventKind = (typeof WORK_EVENT_KINDS)[number];

/** Ordered lowest to highest so routing rules can compare against a threshold. */
export const SEVERITIES = ['info', 'low', 'medium', 'high', 'critical'] as const;

export type Severity = (typeof SEVERITIES)[number];

export const LINK_RELATIONS = ['origin', 'related', 'duplicate', 'parent', 'evidence'] as const;

/** A link the source supplied: the original ticket, an error page, a dashboard. */
export interface WorkEventLink {
  rel: (typeof LINK_RELATIONS)[number];
  url: string;
  title?: string;
}

export interface WorkEvent {
  /** Unique per event, set by the source adapter. */
  id: string;
  kind: WorkEventKind;
  /** Source adapter id, for example `generic-json`. */
  source: string;
  /** ISO-8601 time the gateway received the event. */
  receivedAt: string;
  title: string;
  body: string;
  severity?: Severity;
  links: WorkEventLink[];
  /** Deployment environment the event came from, for example `production`. */
  environment?: string;
  /** Service or component the event is about. */
  service?: string;
  /** Stable hash of the parts that make two events "the same problem"; repeats inside a TTL window are dropped. */
  fingerprint: string;
  /** Shared by every event in one chain, so logs and audit entries can be joined. */
  correlationId: string;
  /** Id of the event that caused this one when a workflow hands off to another. */
  parentId?: string;
  /** Hand-offs that led here; 0 for an event from an outside source. */
  hops: number;
  /** Bumped when the source sends an update to the same item. */
  revision: number;
  /** The source payload as received. Never sent to a model or a hook; use RedactedWorkEvent there. */
  raw: unknown;
}

/** What models, hooks and logs may see: secrets and personal data masked, and no raw payload. */
export type RedactedWorkEvent = Omit<WorkEvent, 'raw'> & { readonly redacted: true };

/** Checks events built by adapters before they reach the router. Limits match the existing webhook parser's spirit. */
export const workEventSchema = z.object({
  id: z.string().min(1).max(200),
  kind: z.enum(WORK_EVENT_KINDS),
  source: z.string().min(1).max(100),
  receivedAt: z.iso.datetime(),
  title: z.string().max(1000),
  body: z.string().max(100_000),
  severity: z.enum(SEVERITIES).optional(),
  links: z.array(z.object({ rel: z.enum(LINK_RELATIONS), url: z.url(), title: z.string().max(500).optional() })),
  environment: z.string().max(100).optional(),
  service: z.string().max(200).optional(),
  fingerprint: z.string().min(1).max(200),
  correlationId: z.string().min(1).max(200),
  parentId: z.string().max(200).optional(),
  hops: z.number().int().min(0),
  revision: z.number().int().min(0),
  raw: z.unknown(),
});
