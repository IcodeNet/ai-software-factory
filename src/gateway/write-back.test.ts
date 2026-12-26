import { Writable } from 'node:stream';
import pino from 'pino';
import { describe, expect, it, vi } from 'vitest';
import { makeMockLogger } from '../logging/__mocks__/makeMockLogger.mock';
import type { LabelledWorkEvent } from '../ports/source';
import { TicketUnavailableError, type TicketPort } from '../ports/ticket';
import type { WorkItem } from '../ports/work-item';
import { writeBackText } from './job-result';
import { afterRun, buildWriteBacks, createWriteBack } from './write-back';

const EVENT: LabelledWorkEvent = {
  id: 'generic-json:ACME-7',
  kind: 'ticket',
  source: 'generic-json',
  receivedAt: '2026-12-01T10:00:00.000Z',
  title: 'Add a discount field to Acme Widgets checkout',
  body: 'Private ticket text that must never be posted back',
  links: [],
  fingerprint: 'generic-json:ACME-7',
  correlationId: 'generic-json:ACME-7',
  hops: 0,
  revision: 0,
  raw: undefined,
};
const PR = { trail: [], results: [{ status: 'completed', outputs: { dispatch: { status: 'pr_created', ticketId: 'ACME-7', attempts: 1, pullRequest: 'https://git.example.test/acme/widgets/pull/7' } } }] };
const HELD = { trail: [], results: [{ status: 'quarantined', reason: 'baseline check failed: $ npx tsc\nagent said secret things', fault: { code: 'BASELINE_RED', action: 'Fix the repository, then send the ticket again.' }, preserved: 'quarantine/acme-7' }] };

function makeCapturingLogger() {
  const lines: Array<Record<string, unknown>> = [];
  const sink = new Writable({ write: (chunk, _encoding, done) => (lines.push(JSON.parse(String(chunk)) as Record<string, unknown>), done()) });
  return { lines, logger: pino({ level: 'info' }, sink) };
}

const SITE = 'https://acme-widgets.tracker.example';
const JIRA_ON = { TICKET_WRITE_BACK: 'on' as const, TICKET_ADAPTER: 'jira' as const, TICKET_URL: SITE };
const ITEM: WorkItem = { id: 'SHOP-12', title: 'Add gift wrap', description: '', acceptanceCriteria: '', origin: `${SITE}/browse/SHOP-12` };
const NO_CHANGES = { status: 'no_changes', ticketId: 'SHOP-12' };
const CHAT_EVENT: LabelledWorkEvent = { ...EVENT, id: 'slack:Ev0SAMPLE0001', source: 'slack', links: [{ rel: 'origin', url: 'https://slack.com/archives/C0WIDGETS1/p1792659500000100' }] };

function makeTicket(comment: TicketPort['comment'] = vi.fn(async () => ({ commentId: 'c-1' }))): TicketPort {
  return { id: 'fake', create: vi.fn() as TicketPort['create'], update: vi.fn(), transition: vi.fn(), comment };
}

describe('writeBackText', () => {
  it('should give the pull request link when one was opened', () => {
    expect(writeBackText(PR)).toBe('Update from the software factory:\n\nResult: pull request https://git.example.test/acme/widgets/pull/7.');
  });

  it('should give the pushed branch when there is no pull request provider', () => {
    expect(writeBackText({ status: 'branch_pushed', ticketId: 'ACME-7', attempts: 2, branch: 'ai-factory/acme-7' })).toContain('Result: branch ai-factory/acme-7 pushed (no pull request provider).');
  });

  it('should say no changes were needed when the agent changed nothing', () => {
    expect(writeBackText({ status: 'no_changes', ticketId: 'ACME-7' })).toContain('Result: no changes were needed.');
  });

  it('should give the kept branch and a fixed sentence but not the reason, the code or the operator action when the run was held', () => {
    expect(writeBackText(HELD)).toBe('Update from the software factory:\n\nResult: held for a person to look at; the work is kept on branch quarantine/acme-7. A person on the team will look at it.');
  });

  it('should give the fixed sentence when a blocked run kept no branch', () => {
    expect(writeBackText({ status: 'blocked', ticketId: 'ACME-7', stepId: 'triage', reason: 'hook said no' })).toBe('Update from the software factory:\n\nResult: held for a person to look at. A person on the team will look at it.');
  });

  it('should give nothing when a routed run paused at a human gate', () => {
    expect(writeBackText({ trail: [], results: [{ status: 'paused', stepId: 'plan', gateId: 'g-1', outputs: {} }] })).toBeUndefined();
  });

  it('should give nothing when a ticket outside routing paused at a human gate', () => {
    expect(writeBackText({ status: 'blocked', ticketId: 'ACME-7', stepId: 'plan', reason: 'paused at gate g-1' })).toBeUndefined();
  });

  it('should give nothing when the ticket was ignored', () => {
    expect(writeBackText({ status: 'ignored', ticketId: 'ACME-7', needsHuman: false })).toBeUndefined();
  });
});

describe('createWriteBack', () => {
  it('should post one comment on the ticket the event came from when the job opened a pull request', async () => {
    const comment = vi.fn(async () => ({ commentId: 'c-1' }));
    const writeBack = createWriteBack({ ticket: makeTicket(comment), refFor: () => 'ACME-7', logger: makeMockLogger() });

    await writeBack(EVENT, PR);

    expect(comment).toHaveBeenCalledWith('ACME-7', 'Update from the software factory:\n\nResult: pull request https://git.example.test/acme/widgets/pull/7.');
  });

  it('should never post the ticket text when it writes back', async () => {
    const comment = vi.fn(async () => ({ commentId: 'c-1' }));
    const writeBack = createWriteBack({ ticket: makeTicket(comment), refFor: () => 'ACME-7', logger: makeMockLogger() });

    await writeBack(EVENT, HELD);

    expect(JSON.stringify(comment.mock.calls)).not.toContain('Private ticket text');
    expect(JSON.stringify(comment.mock.calls)).not.toContain('agent said');
  });

  it('should post only once when the same job finishes twice', async () => {
    const comment = vi.fn(async () => ({ commentId: 'c-1' }));
    const writeBack = createWriteBack({ ticket: makeTicket(comment), refFor: () => 'ACME-7', logger: makeMockLogger() });

    await writeBack(EVENT, PR);
    await writeBack(EVENT, PR);

    expect(comment).toHaveBeenCalledTimes(1);
  });

  it('should post nothing when the adapter cannot comment where the event came from', async () => {
    const comment = vi.fn(async () => ({ commentId: 'c-1' }));
    const writeBack = createWriteBack({ ticket: makeTicket(comment), refFor: () => undefined, logger: makeMockLogger() });

    await writeBack(EVENT, PR);

    expect(comment).not.toHaveBeenCalled();
  });

  it('should post nothing when the job produced no result', async () => {
    const comment = vi.fn(async () => ({ commentId: 'c-1' }));
    const writeBack = createWriteBack({ ticket: makeTicket(comment), refFor: () => 'ACME-7', logger: makeMockLogger() });

    await writeBack(EVENT, { trail: [], results: [] });

    expect(comment).not.toHaveBeenCalled();
  });

  it('should resolve without throwing when the tracker refuses the comment', async () => {
    const writeBack = createWriteBack({ ticket: makeTicket(async () => Promise.reject(new Error('tracker down'))), refFor: () => 'ACME-7', logger: makeMockLogger() });

    await expect(writeBack(EVENT, PR)).resolves.toBeUndefined();
  });

  it('should mask a secret when one appears in the result line', async () => {
    const comment = vi.fn(async () => ({ commentId: 'c-1' }));
    const writeBack = createWriteBack({ ticket: makeTicket(comment), refFor: () => 'ACME-7', logger: makeMockLogger() });

    await writeBack(EVENT, { status: 'branch_pushed', ticketId: 'ACME-7', attempts: 1, branch: 'ai-factory/sample_InventedKey0123456789' });

    expect(comment).toHaveBeenCalledWith('ACME-7', 'Update from the software factory:\n\nResult: branch ai-factory/[redacted] pushed (no pull request provider).');
  });

  it('should post on the tracker ticket when a legacy route work item finishes', async () => {
    const comment = vi.fn(async () => ({ commentId: 'c-1' }));
    const writeBack = createWriteBack<WorkItem>({ ticket: makeTicket(comment), refFor: (item) => item.id, logger: makeMockLogger() });

    await writeBack({ id: 'SHOP-12', title: 'Add gift wrap', description: '', acceptanceCriteria: '', origin: 'https://tracker.acme.example/browse/SHOP-12' }, { status: 'no_changes', ticketId: 'SHOP-12' });

    expect(comment).toHaveBeenCalledWith('SHOP-12', 'Update from the software factory:\n\nResult: no changes were needed.');
  });

  it('should post again when the same ticket is sent again as a new run', async () => {
    const comment = vi.fn(async () => ({ commentId: 'c-1' }));
    const writeBack = createWriteBack({ ticket: makeTicket(comment), refFor: () => 'ACME-7', logger: makeMockLogger() });

    await writeBack(EVENT, PR);
    await writeBack({ ...EVENT }, PR);

    expect(comment).toHaveBeenCalledTimes(2);
  });

  it('should log at info with the host when the ticket address is not under TICKET_URL', async () => {
    const { lines, logger } = makeCapturingLogger();
    const writeBack = createWriteBack({ ticket: makeTicket(), refFor: () => undefined, mismatchedHost: () => 'old-site.tracker.example', logger });

    await writeBack(EVENT, PR);

    expect(lines).toContainEqual(expect.objectContaining({ level: 30, ticketHost: 'old-site.tracker.example', msg: 'write-back skipped: the ticket address is not under TICKET_URL' }));
  });

  it('should log the HTTP status when the tracker refuses the comment', async () => {
    const { lines, logger } = makeCapturingLogger();
    const writeBack = createWriteBack({ ticket: makeTicket(async () => Promise.reject(new TicketUnavailableError('fake', 'HTTP 403', 403))), refFor: () => 'ACME-7', logger });

    await writeBack(EVENT, PR);

    expect(lines).toContainEqual(expect.objectContaining({ level: 40, status: 403, error: 'TicketUnavailableError' }));
  });
});

describe('afterRun', () => {
  it('should return the run outcome and post it when write-back is set', async () => {
    const comment = vi.fn(async () => ({ commentId: 'c-1' }));
    const run = afterRun(async (_item: WorkItem) => NO_CHANGES, createWriteBack<WorkItem>({ ticket: makeTicket(comment), refFor: (item) => item.id, logger: makeMockLogger() }));

    await expect(run(ITEM)).resolves.toEqual(NO_CHANGES);
    expect(comment).toHaveBeenCalledWith('SHOP-12', 'Update from the software factory:\n\nResult: no changes were needed.');
  });

  it('should only run the job when write-back is off', async () => {
    await expect(afterRun(async (_item: WorkItem) => NO_CHANGES, undefined)(ITEM)).resolves.toEqual(NO_CHANGES);
  });
});

describe('buildWriteBacks', () => {
  it('should build nothing when TICKET_WRITE_BACK is off', () => {
    expect(buildWriteBacks({ ...JIRA_ON, TICKET_WRITE_BACK: 'off' }, makeTicket(), makeMockLogger())).toEqual({});
  });

  it('should post on the configured site when a legacy route item links there', async () => {
    const comment = vi.fn(async () => ({ commentId: 'c-1' }));

    await buildWriteBacks(JIRA_ON, makeTicket(comment), makeMockLogger()).workItem?.(ITEM, NO_CHANGES);

    expect(comment).toHaveBeenCalledWith('SHOP-12', 'Update from the software factory:\n\nResult: no changes were needed.');
  });

  it('should log the other host and post nothing when the item links to another site', async () => {
    const comment = vi.fn(async () => ({ commentId: 'c-1' }));
    const { lines, logger } = makeCapturingLogger();

    await buildWriteBacks(JIRA_ON, makeTicket(comment), logger).workItem?.({ ...ITEM, origin: 'https://old-site.tracker.example/browse/SHOP-12' }, NO_CHANGES);

    expect(comment).not.toHaveBeenCalled();
    expect(lines).toContainEqual(expect.objectContaining({ ticketHost: 'old-site.tracker.example' }));
  });

  it('should post a chat ticket only in its own thread when a chat reply token is set', async () => {
    const fetchImpl = vi.fn(async (_url: string, _init: RequestInit) => new Response(JSON.stringify({ ok: true, ts: '1792659700.000300' })));
    vi.stubGlobal('fetch', fetchImpl);
    const comment = vi.fn(async () => ({ commentId: 'c-1' }));
    const settings = { TICKET_WRITE_BACK: 'on' as const, TICKET_ADAPTER: 'stdout' as const, SOURCE_ADAPTERS: ['slack' as const], CHAT_REPLY_TOKEN: 'test-chat-reply-token' };

    await buildWriteBacks(settings, makeTicket(comment), makeMockLogger()).event?.(CHAT_EVENT, NO_CHANGES);
    vi.unstubAllGlobals();

    expect(comment).not.toHaveBeenCalled();
    expect(fetchImpl.mock.calls[0]?.[0]).toBe('https://slack.com/api/chat.postMessage');
    expect(JSON.parse(String(fetchImpl.mock.calls[0]?.[1].body))).toMatchObject({ channel: 'C0WIDGETS1', thread_ts: '1792659500.000100', text: 'Update from the software factory:\n\nResult: no changes were needed.' });
  });

  it('should never send a chat ticket to the tracker when no chat reply is set', async () => {
    const comment = vi.fn(async () => ({ commentId: 'c-1' }));

    await buildWriteBacks({ TICKET_WRITE_BACK: 'on', TICKET_ADAPTER: 'stdout' }, makeTicket(comment), makeMockLogger()).event?.(CHAT_EVENT, NO_CHANGES);

    expect(comment).not.toHaveBeenCalled();
  });

  it('should never send a teams ticket to the tracker or a chat reply when it carries a tracker link', async () => {
    const fetchImpl = vi.fn(async () => new Response('{"ok":true}'));
    vi.stubGlobal('fetch', fetchImpl);
    const comment = vi.fn(async () => ({ commentId: 'c-1' }));
    const teamsEvent: LabelledWorkEvent = { ...EVENT, id: 'teams:1792659500100', source: 'teams', links: [{ rel: 'origin', url: `${SITE}/browse/SHOP-12` }] };
    const settings = { ...JIRA_ON, SOURCE_ADAPTERS: ['teams' as const], CHAT_REPLY_TOKEN: 'test-chat-reply-token' };

    await buildWriteBacks(settings, makeTicket(comment), makeMockLogger()).event?.(teamsEvent, NO_CHANGES);
    vi.unstubAllGlobals();

    expect(comment).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('should post nothing when the chat ticket link names another host', async () => {
    const fetchImpl = vi.fn(async () => new Response('{"ok":true}'));
    vi.stubGlobal('fetch', fetchImpl);
    const settings = { TICKET_WRITE_BACK: 'on' as const, TICKET_ADAPTER: 'file' as const, SOURCE_ADAPTERS: ['slack' as const], CHAT_REPLY_TOKEN: 'test-chat-reply-token' };

    await buildWriteBacks(settings, makeTicket(), makeMockLogger()).event?.({ ...CHAT_EVENT, links: [{ rel: 'origin', url: 'https://hooks.attacker.example/archives/C0WIDGETS1/p1792659500000100' }] }, NO_CHANGES);
    vi.unstubAllGlobals();

    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
