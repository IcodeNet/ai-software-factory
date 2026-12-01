import { SOURCE_ADAPTER_IDS } from '../../config/env';
import type { Logger } from '../../logging/logger';
import type { SourcePort } from '../../ports/source';
import { createFileSource, FILE_SOURCE_ID } from './file';
import { createGenericJsonSource, GENERIC_JSON_ID } from './generic-json';
import { createGithubIssuesSource, GITHUB_ISSUES_ID } from './github-issues';
import { createIncidentIoSource, INCIDENT_IO_ID } from './incident-io';
import { createSentrySource, SENTRY_ID } from './sentry';
import { AZURE_DEVOPS_BOARDS_ID, createAzureDevOpsBoardsSource, createJiraSource, JIRA_ID } from './trackers';

export type SourceId = (typeof SOURCE_ADAPTER_IDS)[number];

export interface SourceSettings {
  SOURCE_ADAPTERS: SourceId[];
  WEBHOOK_SECRET: string;
  /** Per-source secret; a source with no entry uses WEBHOOK_SECRET. */
  SOURCE_SECRETS: Partial<Record<SourceId, string>>;
  SOURCE_DROP_DIR: string;
  SOURCE_PROJECTS: string[];
}

export function buildSource(id: SourceId, settings: SourceSettings, logger: Logger): SourcePort {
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
