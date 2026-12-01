import { bearer, type FetchLike } from '../../lib/http';
import { DecisionUnavailableError, type DecisionPort } from '../../ports/decision';
import { callSystemOne } from './systemone-protocol';

export interface JevSettings {
  url?: string;
  apiKey?: string;
  model?: string;
  timeoutMs: number;
  fetchImpl?: FetchLike;
}

export const JEV_DEFAULT_URL = 'https://thejevai.com/v1/systemone';
export const JEV_DEFAULT_MODEL = 'typesafe/jev-1.13';

/** Jev SystemOne: hosted, paid. Uses the shared system-one wire shape; never run against the live service. */
export function createJevAdapter(settings: JevSettings): DecisionPort {
  return {
    id: 'jev',
    async decide(request, signal) {
      if (!settings.apiKey) throw new DecisionUnavailableError('jev', 'DECISION_API_KEY is not set');
      return callSystemOne(
        {
          providerId: 'jev',
          url: settings.url ?? JEV_DEFAULT_URL,
          model: settings.model ?? JEV_DEFAULT_MODEL,
          headers: bearer(settings.apiKey),
          timeoutMs: settings.timeoutMs,
          fetchImpl: settings.fetchImpl,
        },
        request,
        signal,
      );
    },
  };
}
