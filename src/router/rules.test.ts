import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_ROUTING_RULES, loadRoutingRules, parseRoutingRules, route, RoutingRulesError } from './rules';
import { makeMockLabelledWorkEvent } from './__mocks__/makeMockLabelledWorkEvent.mock';

const RULES_JSON = JSON.stringify({
  version: 1,
  rules: [
    { id: 'prod-errors', match: { kinds: ['defect', 'alert'], environment: 'production', minSeverity: 'medium' }, workflow: 'defect-responder' },
    { id: 'checkout-signals', match: { kinds: ['signal'], labels: ['checkout'] }, workflow: 'risk-capture' },
    { id: 'tickets', match: { kinds: ['ticket'] }, workflow: 'ticket-to-pr' },
    { id: 'fallback', match: {}, workflow: 'log-only', default: true },
  ],
});

const rules = parseRoutingRules(RULES_JSON, 'rules.json');

describe('route', () => {
  it('should pick the first matching rule when several could match', () => {
    expect(route(rules, makeMockLabelledWorkEvent())).toEqual({ ruleId: 'prod-errors', workflow: 'defect-responder' });
  });

  it('should fall through to the default when severity is below the threshold', () => {
    expect(route(rules, makeMockLabelledWorkEvent({ severity: 'low' }))).toEqual({ ruleId: 'fallback', workflow: 'log-only' });
  });

  it('should match on labels when every listed label is present', () => {
    expect(route(rules, makeMockLabelledWorkEvent({ kind: 'signal' }))).toEqual({ ruleId: 'checkout-signals', workflow: 'risk-capture' });
  });

  it('should skip a label rule when the event has no labels', () => {
    expect(route(rules, makeMockLabelledWorkEvent({ kind: 'signal', labels: undefined }))).toEqual({ ruleId: 'fallback', workflow: 'log-only' });
  });

  it('should send tickets to ticket-to-pr when the built-in rules are used', () => {
    expect(route(DEFAULT_ROUTING_RULES, makeMockLabelledWorkEvent({ kind: 'ticket' }))).toEqual({ ruleId: 'tickets', workflow: 'ticket-to-pr' });
  });
});

describe('parseRoutingRules escalate', () => {
  it('should refuse escalate on a rule that already runs a workflow', () => {
    const file = { version: 1, rules: [{ id: 'd', match: { kinds: ['defect'] }, workflow: 'triage-defect', escalate: { after: 2, workflow: 'open-ticket' } }, { id: 'f', match: {}, workflow: 'log-only', default: true }] };

    expect(() => parseRoutingRules(JSON.stringify(file), 'rules.json')).toThrow(/escalate only applies to a log-only rule/);
  });

  it('should refuse an escalation workflow that does not exist when the known workflows are given', () => {
    const file = { version: 1, rules: [{ id: 'f', match: {}, workflow: 'log-only', default: true, escalate: { after: 2, workflow: 'triage-defekt' } }] };

    expect(() => parseRoutingRules(JSON.stringify(file), 'rules.json', ['triage-defect'])).toThrow(/rules\.0\.escalate\.workflow: no workflow named triage-defekt/);
  });

  it('should refuse an escalation that only logs again', () => {
    const file = { version: 1, rules: [{ id: 'f', match: {}, workflow: 'log-only', default: true, escalate: { after: 2, workflow: 'log-only' } }] };

    expect(() => parseRoutingRules(JSON.stringify(file), 'rules.json')).toThrow(/escalate must name a workflow that does something/);
  });
});

describe('route triage buckets', () => {
  const bucketed = parseRoutingRules(
    JSON.stringify({
      version: 1,
      rules: [
        { id: 'prod-now', bucket: 'now', description: 'production errors need a person now', match: { kinds: ['defect'], environment: 'production' }, workflow: 'defect-responder' },
        { id: 'flaky-noise', bucket: 'noise', description: 'known flaky check', match: { kinds: ['alert'] }, workflow: 'log-only' },
        { id: 'fallback', match: {}, workflow: 'log-only', default: true },
      ],
    }),
    'rules.json',
  );

  it('should return the bucket and the description as the reason when the rule names a bucket', () => {
    expect(route(bucketed, makeMockLabelledWorkEvent())).toEqual({ ruleId: 'prod-now', workflow: 'defect-responder', bucket: 'now', reason: 'production errors need a person now' });
  });

  it('should send noise to log-only with its reason', () => {
    expect(route(bucketed, makeMockLabelledWorkEvent({ kind: 'alert' }))).toEqual({ ruleId: 'flaky-noise', workflow: 'log-only', bucket: 'noise', reason: 'known flaky check' });
  });

  it('should refuse a bucket that is not now, later or noise', () => {
    expect(() => parseRoutingRules(JSON.stringify({ version: 1, rules: [{ id: 'x', bucket: 'urgent', match: {}, workflow: 'log-only', default: true }] }), 'rules.json')).toThrow(RoutingRulesError);
  });
});

describe('parseRoutingRules', () => {
  it('should name the parse problem when the file is not JSON', () => {
    expect(() => parseRoutingRules('{', 'rules.json')).toThrow(/routing rules in rules.json are invalid:\n {2}- not valid JSON/);
  });

  it('should demand a closing default when the last rule is not one', () => {
    const text = JSON.stringify({ version: 1, rules: [{ id: 'tickets', match: { kinds: ['ticket'] }, workflow: 'ticket-to-pr' }] });

    expect(() => parseRoutingRules(text, 'rules.json')).toThrow('rules.0: the last rule must have "default": true so every event goes somewhere');
  });

  it('should refuse a default rule when it is not last', () => {
    const text = JSON.stringify({ version: 1, rules: [{ id: 'a', match: {}, workflow: 'log-only', default: true }, { id: 'b', match: {}, workflow: 'log-only', default: true }] });

    expect(() => parseRoutingRules(text, 'rules.json')).toThrow('rules.0.default: only the last rule may be the default');
  });

  it('should refuse a duplicate rule id when two rules share one', () => {
    const text = JSON.stringify({ version: 1, rules: [{ id: 'a', match: { kinds: ['ticket'] }, workflow: 'x' }, { id: 'a', match: {}, workflow: 'log-only', default: true }] });

    expect(() => parseRoutingRules(text, 'rules.json')).toThrow('rules.1.id: duplicate rule id a');
  });

  it('should name an unknown match key when the rule has a typo', () => {
    const text = JSON.stringify({ version: 1, rules: [{ id: 'a', match: { kind: ['ticket'] }, workflow: 'x' }, { id: 'z', match: {}, workflow: 'log-only', default: true }] });

    expect(() => parseRoutingRules(text, 'rules.json')).toThrow(/rules\.0\.match/);
  });

  it('should refuse a workflow name when no workflow has it', () => {
    expect(() => parseRoutingRules(RULES_JSON, 'rules.json', ['ticket-to-pr', 'defect-responder'])).toThrow('rules.1.workflow: no workflow named risk-capture; known: ticket-to-pr, defect-responder, log-only');
  });
});

describe('loadRoutingRules', () => {
  it('should report a missing file when the path does not exist', () => {
    expect(() => loadRoutingRules('/nowhere/rules.json')).toThrow(RoutingRulesError);
  });

  it('should load the rules when the file is valid', () => {
    const dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'rules-'));
    fs.writeFileSync(path.join(dir, 'rules.json'), RULES_JSON);

    expect(loadRoutingRules(path.join(dir, 'rules.json')).rules).toHaveLength(4);
  });
});
