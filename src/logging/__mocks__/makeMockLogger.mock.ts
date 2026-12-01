import pino from 'pino';
import type { Logger } from '../logger';

export function makeMockLogger(): Logger {
  return pino({ level: 'silent' });
}
