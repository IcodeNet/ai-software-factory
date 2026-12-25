export type InboxKind = 'gate' | 'quarantined' | 'held-for-risk';

export interface InboxAction {
  label: string;
  method?: string;
  route?: string;
  token?: string;
  command?: string;
  guide?: string;
}

export interface InboxItem {
  id: string;
  kind: InboxKind;
  ticket: string;
  title: string;
  asks: string;
  since: string;
  actions: InboxAction[];
  branches?: string[];
  reason?: string;
  gateId?: string;
  /** `<workflow>/<step>` of a gate, such as `ticket-to-pr/plan`. */
  gateStep?: string;
  expiresAt?: string;
}

export interface InboxResponse {
  items: InboxItem[];
  notes: string[];
}

const KINDS: readonly InboxKind[] = ['gate', 'quarantined', 'held-for-risk'];

function isKind(value: unknown): value is InboxKind {
  return KINDS.some((kind) => kind === value);
}

export const KIND_LABEL: Record<InboxKind, string> = { gate: 'Decision', quarantined: 'Stopped', 'held-for-risk': 'Risky change' };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function optionalText(record: Record<string, unknown>, key: string): Record<string, string> {
  const value = record[key];
  return typeof value === 'string' ? { [key]: value } : {};
}

function toAction(value: unknown): InboxAction | undefined {
  if (!isRecord(value) || typeof value.label !== 'string') return undefined;
  return { label: value.label, ...optionalText(value, 'method'), ...optionalText(value, 'route'), ...optionalText(value, 'token'), ...optionalText(value, 'command'), ...optionalText(value, 'guide') };
}

function toItem(value: unknown): InboxItem | undefined {
  if (!isRecord(value)) return undefined;
  const { id, kind, ticket, title, asks, since, actions, branches } = value;
  if (typeof id !== 'string' || !isKind(kind) || typeof ticket !== 'string' || typeof title !== 'string' || typeof asks !== 'string' || typeof since !== 'string') return undefined;
  const parsed = Array.isArray(actions) ? actions.map(toAction).filter((action): action is InboxAction => action !== undefined) : [];
  const kept = Array.isArray(branches) ? branches.filter((branch): branch is string => typeof branch === 'string') : [];
  return { id, kind, ticket, title, asks, since, actions: parsed, ...(kept.length === 0 ? {} : { branches: kept }), ...optionalText(value, 'reason'), ...optionalText(value, 'gateId'), ...optionalText(value, 'gateStep'), ...optionalText(value, 'expiresAt') };
}

/** Reads the gateway answer defensively: a wrong shape gives an empty list, never a thrown error. */
export function inboxFromResponse(body: unknown): InboxResponse {
  if (!isRecord(body)) return { items: [], notes: [] };
  const items = Array.isArray(body.items) ? body.items.map(toItem).filter((item): item is InboxItem => item !== undefined) : [];
  const notes = Array.isArray(body.notes) ? body.notes.filter((note): note is string => typeof note === 'string') : [];
  return { items, notes };
}

/** The gateway call to make; a command or a guide has none. */
export function routeText(action: InboxAction): string | undefined {
  return action.route === undefined ? undefined : `${action.method ?? 'GET'} ${action.route}`;
}

/** Names the token by what it is for, with the setting that holds it. */
export function tokenText(token: string): string {
  return token === 'GATE_APPROVE_TOKEN' ? 'needs the gate approval token (setting GATE_APPROVE_TOKEN)' : `needs the token in setting ${token}`;
}
