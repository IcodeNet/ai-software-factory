import pino, { type Logger } from 'pino';

export type { Logger };

export const REDACTED_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-factory-token"]',
  'req.headers["x-hub-signature"]',
  'req.headers["x-hub-signature-256"]',
  'res.headers["set-cookie"]',
  '*.apiKey',
  '*.authorization',
  '*.Authorization',
];

export function createLogger(level: string): Logger {
  return pino({
    level,
    base: { service: 'ai-software-factory' },
    redact: { paths: REDACTED_PATHS, censor: '[redacted]' },
  });
}
