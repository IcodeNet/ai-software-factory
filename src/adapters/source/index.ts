import { SOURCE_ADAPTER_IDS } from '../../config/env';
import type { Logger } from '../../logging/logger';
import type { SourcePort } from '../../ports/source';
import { createFileSource, FILE_SOURCE_ID } from './file';
import { createGenericJsonSource, GENERIC_JSON_ID } from './generic-json';
import { createGithubIssuesSource, GITHUB_ISSUES_ID } from './github-issues';
import { createIncidentIoSource, INCIDENT_IO_ID } from './incident-io';
import { createSentrySource, SENTRY_ID } from './sentry';
import { createSlackSource, createSlackThreadReply, SLACK_ID, slackThreadRefOf } from './slack';
import { createTeamsSource, TEAMS_ID } from './teams';
import type { FetchLike } from '../../lib/http';
import type { TicketPort } from '../../ports/ticket';
import type { WorkEvent } from '../../ports/work-event';
import { AZURE_DEVOPS_BOARDS_ID, createAzureDevOpsBoardsSource, createJiraSource, JIRA_ID } from './trackers';

export type SourceId = (typeof SOURCE_ADAPTER_IDS)[number];

export interface SourceSettings {
  SOURCE_ADAPTERS: SourceId[];
  WEBHOOK_SECRET: string;
  /** Per-source secret; a source with no entry uses WEBHOOK_SECRET. */
  SOURCE_SECRETS: Partial<Record<SourceId, string>>;
  SOURCE_DROP_DIR: string;
  SOURCE_PROJECTS: string[];
  CHAT_ALLOWED_WORKSPACES: string[];
  CHAT_ALLOWED_TENANTS: string[];
}

/** Chat sources answer in the chat (teams only in its webhook response), so the tracker write-back never takes their tickets. */
export const CHAT_SOURCE_IDS: readonly string[] = [SLACK_ID, TEAMS_ID];

export function buildSource(id: SourceId, settings: SourceSettings, logger: Logger): SourcePort {
  if (id === SLACK_ID) {
    const own = settings.SOURCE_SECRETS[SLACK_ID];
    if (own === undefined) throw new Error('the slack source needs its own SOURCE_SECRETS entry');
    return createSlackSource({ secret: own, workspaces: settings.CHAT_ALLOWED_WORKSPACES, logger });
  }
  if (id === TEAMS_ID) {
    const own = settings.SOURCE_SECRETS[TEAMS_ID];
    if (own === undefined) throw new Error('the teams source needs its own SOURCE_SECRETS entry');
    return createTeamsSource({ secret: own, tenants: settings.CHAT_ALLOWED_TENANTS, logger });
  }
  const secret = settings.SOURCE_SECRETS[id] ?? settings.WEBHOOK_SECRET;
  if (id === GENERIC_JSON_ID) return createGenericJsonSource({ secret });
  if (id === FILE_SOURCE_ID) return createFileSource({ dir: settings.SOURCE_DROP_DIR, projects: settings.SOURCE_PROJECTS, logger });
  if (id === GITHUB_ISSUES_ID) return createGithubIssuesSource({ secret });
  if (id === SENTRY_ID) return createSentrySource({ secret });
  if (id === INCIDENT_IO_ID) return createIncidentIoSource({ secret });
  if (id === JIRA_ID) return createJiraSource({ secret });
  if (id === AZURE_DEVOPS_BOARDS_ID) return createAzureDevOpsBoardsSource({ secret });
  throw new Error(`no source adapter for ${String(id satisfies never)}`);
}

/** Keyed by id, so the gateway can mount `/sources/:id` and look the adapter up by path. */
export function buildSources(settings: SourceSettings, logger: Logger): Map<SourceId, SourcePort> {
  return new Map(settings.SOURCE_ADAPTERS.map((id) => [id, buildSource(id, settings, logger)]));
}

/** Set-up that starts but leaves people without a way to see their result; logged once at start-up. */
export function chatStartupWarnings(settings: { SOURCE_ADAPTERS: readonly SourceId[]; EVENTS_READ_TOKEN?: string | undefined }): Array<{ message: string; fix: string }> {
  if (!settings.SOURCE_ADAPTERS.includes(TEAMS_ID) || settings.EVENTS_READ_TOKEN !== undefined) return [];
  return [{ message: 'the teams source answers only "queued" in the channel, and EVENTS_READ_TOKEN is not set, so the monitor pages cannot show the result', fix: 'set EVENTS_READ_TOKEN in the shells of the gateway and the console, as in docs/guide/start-the-factory.md' }];
}

/** Where a chat source's result is posted: the thread the ticket came from. */
export interface ChatReply {
  port: Pick<TicketPort, 'id' | 'comment'>;
  refFor: (event: Pick<WorkEvent, 'kind' | 'source' | 'links'>) => string | undefined;
}

/** Undefined unless a chat source is listed and CHAT_REPLY_TOKEN is set. */
export function buildChatReply(settings: { SOURCE_ADAPTERS?: SourceId[]; CHAT_REPLY_TOKEN?: string }, fetchImpl?: FetchLike): ChatReply | undefined {
  if (!(settings.SOURCE_ADAPTERS ?? []).includes(SLACK_ID) || !settings.CHAT_REPLY_TOKEN) return undefined;
  return { port: createSlackThreadReply({ token: settings.CHAT_REPLY_TOKEN, ...(fetchImpl === undefined ? {} : { fetchImpl }) }), refFor: slackThreadRefOf };
}
