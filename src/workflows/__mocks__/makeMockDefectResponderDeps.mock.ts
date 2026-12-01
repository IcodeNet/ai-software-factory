import { makeMockLogger } from '../../logging/__mocks__/makeMockLogger.mock';
import type { RetrievedItem } from '../../ports/retriever';
import type { WorkEvent } from '../../ports/work-event';
import type { DefectResponderDeps } from '../defect-responder';
import { FixedRetriever, InMemoryNotify, ScriptedModel } from '../defect-responder-fakes';

export const MOCK_HITS: RetrievedItem[] = [
  { citation: { kind: 'runbook', ref: 'runbooks/cache.md', lineRange: { start: 10, end: 39 } }, text: 'Stale prices mean the cache key misses the region.', score: 4.2 },
  { citation: { kind: 'lesson', ref: 'ep-7' }, text: 'cache key: region missing. Remedy: add region to the key', score: 3.1 },
];

export const CITED_DIAGNOSIS = JSON.stringify({
  summary: 'The price cache key ignores the region.',
  claims: [
    { text: 'The cache key misses the region', citations: [1, 2], hypothesis: false },
    { text: 'The bug started with the last deploy', citations: [], hypothesis: true },
  ],
  proposal: 'Add the region to the cache key in src/cache/key.ts',
  files: ['src/cache/key.ts'],
  confidence: 0.9,
});

/** The cited diagnosis, but below the 0.8 fix threshold the default deps use. */
export const UNSURE_CITED_DIAGNOSIS = JSON.stringify({ ...JSON.parse(CITED_DIAGNOSIS), confidence: 0.5 });

export const UNCITED_DIAGNOSIS = JSON.stringify({
  summary: 'Something is off.',
  claims: [{ text: 'The database is slow', citations: [], hypothesis: false }],
  proposal: 'Restart it',
  files: [],
  confidence: 0.4,
});

/** A defect event with invented content. */
export function makeMockDefectEvent(overrides: Partial<WorkEvent> = {}): WorkEvent {
  return {
    id: 'DEF-1',
    kind: 'defect',
    source: 'generic-json',
    receivedAt: '2026-10-22T09:00:00.000Z',
    title: 'Stale prices shown after region switch',
    body: 'Customers in the north region see south region prices from the cache.',
    severity: 'high',
    service: 'pricing',
    links: [],
    fingerprint: 'generic-json:DEF-1',
    correlationId: 'DEF-1',
    hops: 0,
    revision: 0,
    raw: { secretField: 'never-seen' },
    ...overrides,
  };
}

/** Defaults: cited diagnosis, a static owner, in-memory notify, suggest-only (no gate store, no fix). */
export function makeMockDefectResponderDeps(overrides: Partial<DefectResponderDeps> = {}): DefectResponderDeps {
  return {
    logger: makeMockLogger(),
    model: new ScriptedModel([CITED_DIAGNOSIS]),
    retriever: new FixedRetriever(MOCK_HITS),
    owners: [{ id: 'static', suggest: async () => [{ owner: '@example-org/pricing', confidence: 0.85, evidence: [{ kind: 'rule', detail: 'static map pattern src/cache/ matches src/cache/key.ts' }] }] }],
    notify: new InMemoryNotify(),
    gateExpiryHours: 24,
    fixConfidence: 0.8,
    ...overrides,
  };
}
