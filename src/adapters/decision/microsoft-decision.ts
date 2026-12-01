import { bearer, type FetchLike } from '../../lib/http';
import { DecisionUnavailableError, type DecisionPort } from '../../ports/decision';
import { callSystemOne } from './systemone-protocol';

export type MicrosoftDecisionPreset = 'foundry' | 'openrouter';
export type MicrosoftDecisionAuth = 'bearer' | 'api-key';

export interface MicrosoftDecisionSettings {
  preset: MicrosoftDecisionPreset;
  /** foundry: the resource endpoint; openrouter: defaults to https://openrouter.ai. */
  baseUrl?: string;
  /** foundry: the DEPLOYMENT name, not the model name; openrouter: microsoft/microsoft-decision-1. */
  model?: string;
  auth: MicrosoftDecisionAuth;
  /** bearer: an Entra ID access token (scope https://cognitiveservices.azure.com) or an OpenRouter key; api-key: the Foundry key. */
  credential?: string;
  timeoutMs: number;
  fetchImpl?: FetchLike;
}

export const OPENROUTER_MODEL = 'microsoft/microsoft-decision-1';

/**
 * Microsoft-Decision-1: hosted only, paid (input tokens priced per million, output free), 32,768-token
 * context, text only, no rationale. Foundry path: <endpoint>/providers/microsoft/v1/systemone.
 * OpenRouter path: /api/alpha/decisions. Both take the same {model, state, questions} body.
 */
export function microsoftDecisionUrl(settings: Pick<MicrosoftDecisionSettings, 'preset' | 'baseUrl'>): string {
  if (settings.preset === 'openrouter') {
    return `${(settings.baseUrl ?? 'https://openrouter.ai').replace(/\/+$/, '')}/api/alpha/decisions`;
  }
  if (!settings.baseUrl) throw new DecisionUnavailableError('microsoft-decision', 'DECISION_URL (Foundry resource endpoint) is not set');
  return `${settings.baseUrl.replace(/\/+$/, '')}/providers/microsoft/v1/systemone`;
}

export function createMicrosoftDecisionAdapter(settings: MicrosoftDecisionSettings): DecisionPort {
  return {
    id: 'microsoft-decision',
    async decide(request, signal) {
      if (!settings.credential) throw new DecisionUnavailableError('microsoft-decision', 'DECISION_API_KEY is not set');
      const model = settings.model ?? (settings.preset === 'openrouter' ? OPENROUTER_MODEL : undefined);
      if (!model) throw new DecisionUnavailableError('microsoft-decision', 'DECISION_MODEL (deployment name) is not set');
      const headers = settings.auth === 'api-key' ? { 'api-key': settings.credential } : bearer(settings.credential);
      return callSystemOne(
        { providerId: 'microsoft-decision', url: microsoftDecisionUrl(settings), model, headers, timeoutMs: settings.timeoutMs, fetchImpl: settings.fetchImpl },
        request,
        signal,
      );
    },
  };
}
