import type { Logger } from '../logging/logger';
import type { WorkItem } from '../ports/work-item';
import { choiceConfidence, choiceOf, DecisionUnavailableError, probabilityOf, type DecisionPort } from '../ports/decision';


export type Routing = 'low' | 'high' | 'skip';

export interface TriageResult {
  needsCode: boolean;
  routing: Routing;
  confidence: number;
  provider: string;
  needsHuman: boolean;
}

export interface TriageThresholds {
  needsCode: number;
  minConfidence: number;
}

const ROUTES = ['low', 'high', 'skip'] as const;

/** Step 2. A low top-option probability is flagged for a human rather than trusted. */
export async function triageWorkItem(item: WorkItem, decision: DecisionPort, thresholds: TriageThresholds, logger: Logger): Promise<TriageResult> {
  try {
    const result = await decision.decide({
      task: 'triage',
      state: { ticket_id: item.id, title: item.title, description: item.description, acceptance_criteria: item.acceptanceCriteria },
      questions: {
        needs_code: { type: 'yesNo', instructions: 'Does this issue ask for a change to files in the repository (source code, tests, configuration or documentation)? Answer no for questions, meetings, access requests or manual testing.' },
        routing: {
          type: 'choice',
          instructions: 'Select the agent tier that fits the scope and risk of the work',
          options: {
            low: 'Typo fixes, documentation, small utility functions, or markdown updates',
            high: 'Core business logic, multi-file refactoring, API integration, or bug fixes',
            skip: 'Unclear specifications, administrative requests, or manual QA tasks',
          },
        },
      },
    });
    const needsCode = probabilityOf(result, 'needs_code') > thresholds.needsCode;
    const routing = choiceOf(result, 'routing', ROUTES);
    const confidence = choiceConfidence(result, 'routing');
    return { needsCode, routing: needsCode ? routing : 'skip', confidence, provider: result.provider, needsHuman: confidence < thresholds.minConfidence };
  } catch (error) {
    if (!(error instanceof DecisionUnavailableError)) throw error;
    logger.warn({ ticketId: item.id, reason: error.message }, 'triage unavailable; skipping ticket');
    return { needsCode: false, routing: 'skip', confidence: 0, provider: 'none', needsHuman: true };
  }
}
