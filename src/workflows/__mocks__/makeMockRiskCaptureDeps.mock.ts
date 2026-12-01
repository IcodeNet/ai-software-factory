import { makeMockLogger } from '../../logging/__mocks__/makeMockLogger.mock';
import type { CollectQuery, LabelledWorkEvent, SourcePort } from '../../ports/source';
import type { TicketTemplate } from '../../ports/ticket-template';
import { RiskSignalStore } from '../../risk/signal-store';
import { parseTaxonomy, type RiskTaxonomy } from '../../risk/taxonomy';
import { SqliteGateStore } from '../../gate/sqlite-gate-store';
import { InMemoryTicket, ScriptedModel } from '../defect-responder-fakes';
import type { RiskCaptureDeps } from '../risk-capture';

export const MOCK_TAXONOMY_JSON = JSON.stringify({
  version: 1,
  categories: [
    { id: 'supplier', label: 'Supplier', hints: ['vendor delay'] },
    { id: 'people', label: 'People', hints: ['single expert'] },
  ],
  scales: { likelihood: ['rare', 'unlikely', 'possible', 'likely', 'almost_certain'], impact: ['minimal', 'minor', 'moderate', 'major', 'severe'] },
  priority: {
    bands: [
      { name: 'low', min: 1, max: 4 },
      { name: 'medium', min: 5, max: 11 },
      { name: 'high', min: 12, max: 25 },
    ],
  },
  scoringHints: ['Never guess.'],
  minConfidence: 0.6,
});

export function makeMockTaxonomy(): RiskTaxonomy {
  const parsed = parseTaxonomy(MOCK_TAXONOMY_JSON);
  if (!parsed.ok) throw new Error(parsed.issues.join('; '));
  return parsed.taxonomy;
}

export const MOCK_RISK_TEMPLATE: TicketTemplate = {
  kind: 'ticket',
  version: 1,
  workItemTypes: ['Risk'],
  fields: [
    { name: 'summary', required: true, from: 'title', minLength: 8 },
    { name: 'category', required: true, marker: 'Category' },
    { name: 'priority', required: true, marker: 'Priority', allowed: ['low', 'medium', 'high'] },
    { name: 'evidence', required: true, marker: 'Evidence', minLength: 10 },
  ],
  acceptanceCriteria: { required: true, marker: 'Acceptance criteria', format: 'checklist', minItems: 1 },
};

export const SUPPLIER_SCORE = JSON.stringify({ category: 'supplier', likelihood: 'likely', impact: 'major', confidence: 0.8, rationale: 'The supplier has already named a three week slip.' });
export const LOW_SCORE = JSON.stringify({ category: 'people', likelihood: 'rare', impact: 'minor', confidence: 0.9, rationale: 'A small and unlikely gap.' });
export const UNCLEAR_SCORE = JSON.stringify({ category: 'people', likelihood: 'possible', impact: 'moderate', confidence: 0.3, rationale: 'The note does not say what would happen.' });

/** A signal event with invented content, as a pull source returns it. */
export function makeMockSignalEvent(overrides: Partial<LabelledWorkEvent> = {}): LabelledWorkEvent {
  return {
    id: 'sig-1',
    kind: 'signal',
    source: 'file',
    receivedAt: '2026-10-14T09:00:00.000Z',
    title: 'Casing supplier delay',
    body: 'The casing supplier for Acme Widgets ships three weeks late. Call +44 20 7946 0958 or ops@supplier.example.test.',
    links: [],
    fingerprint: 'file:sig-1',
    correlationId: 'sig-1',
    hops: 0,
    revision: 0,
    raw: { phone: '+44 20 7946 0958' },
    ...overrides,
  };
}

/** Returns the same events for every allowed query and records each query it was asked. */
export class FixedPullSource implements Pick<SourcePort, 'id' | 'collect'> {
  readonly id = 'fixed-pull';
  readonly queries: CollectQuery[] = [];

  constructor(private readonly events: readonly LabelledWorkEvent[]) {}

  async collect(query: CollectQuery): Promise<LabelledWorkEvent[]> {
    this.queries.push(query);
    return [...this.events];
  }
}

/** Defaults: in-memory gate and risk stores, two signals, a model that scores both as supplier risks, one allowed project. */
export function makeMockRiskCaptureDeps(overrides: Partial<RiskCaptureDeps> = {}): RiskCaptureDeps {
  return {
    logger: makeMockLogger(),
    sources: [new FixedPullSource([makeMockSignalEvent(), makeMockSignalEvent({ id: 'sig-2', title: 'Second casing note', body: 'The casing batch is late again.' })])],
    projects: ['acme-widgets'],
    store: new RiskSignalStore(':memory:', { now: () => new Date('2026-10-14T10:00:00.000Z') }),
    gates: new SqliteGateStore(':memory:', { now: () => new Date('2026-10-14T10:00:00.000Z') }),
    gateExpiryHours: 72,
    model: new ScriptedModel([SUPPLIER_SCORE]),
    taxonomy: makeMockTaxonomy(),
    minScore: 1,
    ticket: new InMemoryTicket(),
    template: MOCK_RISK_TEMPLATE,
    ticketProject: 'AWD',
    ticketType: 'Risk',
    ...overrides,
  };
}
