/**
 * Plays one fake ticket-to-pr run through the real event log and the real read-only HTTP stream, then prints
 * what a stream client received. No network beyond 127.0.0.1, no model, no tracker. The payloads hold an
 * invented token and email on purpose, so the output shows them redacted before they were stored.
 */
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { SqliteEventLog } from '../src/events/sqlite-event-log';
import { createApp } from '../src/gateway/app';
import { createLogger } from '../src/logging/logger';
import type { RunEventInput } from '../src/ports/run-event';

const READ_TOKEN = 'test-sample-events-read-token-x';
const RUN = { runId: 'run-sample-1', workflow: 'ticket-to-pr' };

const FAKE_RUN: RunEventInput[] = [
  { ...RUN, type: 'run.started', payload: { ticketId: 'SAMPLE-1', source: 'generic-json' } },
  { ...RUN, type: 'step.started', step: 'triage' },
  { ...RUN, type: 'step.finished', step: 'triage', payload: { routing: 'low', confidence: 0.82 } },
  { ...RUN, type: 'step.started', step: 'implement', payload: { attempt: 1 } },
  { ...RUN, type: 'step.failed', step: 'verify', payload: { attempt: 1, reason: 'check.js failed; retry with token=test-sample-retry-token-value' } },
  { ...RUN, type: 'step.started', step: 'implement', payload: { attempt: 2, reviewer: 'dana.reviewer@example.test' } },
  { ...RUN, type: 'step.finished', step: 'verify', payload: { attempt: 2, passed: true } },
  { ...RUN, type: 'gate.waiting', step: 'review', payload: { gateId: 'gate-sample-1', requiredRole: 'delivery-lead' } },
  { ...RUN, type: 'run.finished', outcome: 'succeeded', payload: { branch: 'ai-factory/sample-1' } },
];

/** Reads the stream until `count` frames arrive and returns the raw text a client would see. */
function capture(port: number, count: number, onOpen: () => void): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/events', headers: { Authorization: `Bearer ${READ_TOKEN}` } }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        body += chunk;
        if ((body.match(/^id: /gm) ?? []).length >= count) {
          req.destroy();
          resolve(body);
        }
      });
      onOpen();
    });
    req.on('error', reject);
  });
}

async function main(): Promise<void> {
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'factory-events-sample-'));
  const logger = createLogger(process.env.LOG_LEVEL ?? 'warn');
  const log = new SqliteEventLog(path.join(root, 'factory.db'), logger);
  const app = createApp({ logger, webhookSecret: 'test-sample-webhook-secret', bodyLimit: '64kb', isReady: () => true, submit: () => 'accepted', events: { reader: log, readToken: READ_TOKEN } });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const live = await capture(port, FAKE_RUN.length, () => {
      for (const event of FAKE_RUN) log.emit(event);
    });
    console.log('--- live stream (GET /events) ---');
    console.log(live.trim());

    const replay = await new Promise<string>((resolve, reject) => {
      const req = http.get({ host: '127.0.0.1', port, path: '/events', headers: { Authorization: `Bearer ${READ_TOKEN}`, 'Last-Event-ID': '7' } }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          body += chunk;
          if ((body.match(/^id: /gm) ?? []).length >= 2) {
            req.destroy();
            resolve(body);
          }
        });
      });
      req.on('error', reject);
    });
    console.log('\n--- replay after reconnect (Last-Event-ID: 7) ---');
    console.log(replay.trim());

    console.log('\n--- run history (GET /runs/run-sample-1 summary) ---');
    console.log(JSON.stringify(log.getRun(RUN.runId)?.summary, null, 2));

    const stored = Buffer.concat(fs.readdirSync(root).filter((name) => name.startsWith('factory.db')).map((name) => fs.readFileSync(path.join(root, name))));
    const leaked = ['test-sample-retry-token-value', 'dana.reviewer@example.test'].filter((secret) => stored.includes(secret));
    console.log(`\nsecrets found in the database file: ${leaked.length === 0 ? 'none' : leaked.join(', ')}`);
    if (leaked.length > 0) process.exitCode = 1;
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    log.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
