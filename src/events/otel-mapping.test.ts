import { describe, expect, it } from 'vitest';
import { makeMockRunEventInput } from './__mocks__/makeMockRunEventInput.mock';
import { EVENT_MAPPING, FACTORY_ATTRIBUTES, MAX_NAME_LENGTH, OTEL_GENAI_CONVENTIONS, SPEC_ATTRIBUTES, identifier, isMapped, mapRunEvent } from './otel-mapping';
import { RUN_EVENT_TYPES, type RunEventInput } from '../ports/run-event';

const finished: RunEventInput = makeMockRunEventInput({ type: 'run.finished', step: undefined, outcome: 'succeeded' });

const sampleFor = (type: (typeof RUN_EVENT_TYPES)[number]): RunEventInput =>
  type === 'run.finished' ? finished : type === 'run.started' ? makeMockRunEventInput({ type, step: undefined }) : makeMockRunEventInput({ type, payload: { attempt: 1, maxAttempts: 3, cause: 'failed', gateId: 'gate-1' } });

describe('pinned conventions', () => {
  it('should record the commit read and the release when the module is loaded', () => {
    expect(OTEL_GENAI_CONVENTIONS.commit).toBe('2c35770e684f65ff2eb5f84328e7360cd824d8d3');
    expect(OTEL_GENAI_CONVENTIONS.release).toBe('v0.1.0');
    expect(OTEL_GENAI_CONVENTIONS.generalConventions).toBe('semantic-conventions v1.46.0');
  });

  it('should list the spec attributes read from the model files', () => {
    expect(SPEC_ATTRIBUTES).toEqual({ 'gen_ai.operation.name': 'development', 'gen_ai.agent.name': 'development', 'error.type': 'stable' });
  });
});

describe('EVENT_MAPPING', () => {
  it('should cover every run event type when the list of types grows', () => {
    expect(Object.keys(EVENT_MAPPING).sort()).toEqual([...RUN_EVENT_TYPES].sort());
  });

  it('should give a reason for every event type that is skipped on purpose', () => {
    for (const type of RUN_EVENT_TYPES) {
      const rule = EVENT_MAPPING[type];
      if (!isMapped(type)) expect('skip' in rule && rule.skip.length > 0).toBe(true);
    }
  });

  it('should map or skip each type and never return nothing for a mapped one', () => {
    for (const type of RUN_EVENT_TYPES) expect(mapRunEvent(sampleFor(type)) !== undefined).toBe(isMapped(type));
  });
});

describe('mapRunEvent names', () => {
  it('should open an invoke_workflow span when a run starts', () => {
    const mapped = mapRunEvent(makeMockRunEventInput({ type: 'run.started', step: undefined }));

    expect(mapped).toMatchObject({ signal: 'span.start', name: 'invoke_workflow ticket-to-pr', kind: 'internal', attributes: { 'gen_ai.operation.name': 'invoke_workflow', 'gen_ai.agent.name': 'ticket-to-pr', 'factory.run.id': 'run-1' } });
    expect(mapped?.status).toBeUndefined();
  });

  it('should end the run span with no error when the run succeeds', () => {
    const mapped = mapRunEvent(finished);

    expect(mapped).toMatchObject({ signal: 'span.end', name: 'invoke_workflow ticket-to-pr', attributes: { 'factory.run.outcome': 'succeeded' } });
    expect(mapped?.status).toBeUndefined();
    expect(mapped?.attributes['error.type']).toBeUndefined();
  });

  it.each(['failed', 'cancelled'] as const)('should mark the run span as an error when the outcome is %s', (outcome) => {
    expect(mapRunEvent({ ...finished, outcome })).toMatchObject({ status: 'error', attributes: { 'error.type': outcome } });
  });

  it('should open a factory step span when a step starts', () => {
    expect(mapRunEvent(makeMockRunEventInput({ payload: { attempt: 2, maxAttempts: 3 } }))).toMatchObject({
      signal: 'span.start',
      name: 'factory.step triage',
      correlation: { runId: 'run-1', step: 'triage' },
      attributes: { 'factory.step.name': 'triage', 'factory.step.attempt': 2, 'factory.step.max_attempts': 3 },
    });
  });

  it('should note a skipped step when step.finished says so', () => {
    expect(mapRunEvent(makeMockRunEventInput({ type: 'step.finished', payload: { skipped: true } }))?.attributes['factory.step.skipped']).toBe(true);
  });

  it('should leave factory.step.skipped off when step.finished does not say skipped', () => {
    for (const payload of [{}, { skipped: false }, { skipped: 'true' }]) {
      expect(mapRunEvent(makeMockRunEventInput({ type: 'step.finished', payload }))?.attributes).not.toHaveProperty('factory.step.skipped');
    }
    expect(mapRunEvent(makeMockRunEventInput({ type: 'step.started', payload: { skipped: true } }))?.attributes).not.toHaveProperty('factory.step.skipped');
  });

  it('should end the step span with error.type when a step fails', () => {
    expect(mapRunEvent(makeMockRunEventInput({ type: 'step.failed', payload: { cause: 'idle_timeout' } }))).toMatchObject({ signal: 'span.end', status: 'error', attributes: { 'error.type': 'idle_timeout' } });
  });

  it('should use _OTHER when the failure cause is not one the engine emits', () => {
    expect(mapRunEvent(makeMockRunEventInput({ type: 'step.failed', payload: { cause: 'something new' } }))?.attributes['error.type']).toBe('_OTHER');
  });

  it('should add a span event and pause the spans when a gate is waiting', () => {
    expect(mapRunEvent(makeMockRunEventInput({ type: 'gate.waiting', payload: { gateId: 'gate-7' } }))).toMatchObject({ signal: 'span.pause', name: 'factory.gate.waiting', attributes: { 'factory.gate.id': 'gate-7' } });
  });
});

describe('mapRunEvent attribute names', () => {
  it('should use only pinned spec names or the factory prefix when any event is mapped', () => {
    const allowed = new Set<string>([...Object.keys(SPEC_ATTRIBUTES), ...FACTORY_ATTRIBUTES]);
    for (const type of RUN_EVENT_TYPES) {
      for (const name of Object.keys(mapRunEvent(sampleFor(type))?.attributes ?? {})) expect(allowed.has(name)).toBe(true);
    }
  });

  it('should keep every factory name under the factory prefix', () => {
    for (const name of FACTORY_ATTRIBUTES) expect(name.startsWith('factory.')).toBe(true);
  });
});

describe('mapRunEvent redaction', () => {
  const token = `ghp_${'a1B2'.repeat(6)}`;

  it('should not pass a secret-like value from ids, names or the payload when an event is mapped', () => {
    const events = RUN_EVENT_TYPES.map((type) => ({ ...sampleFor(type), runId: `run-${token}`, workflow: `wf-${token}`, step: type.startsWith('run.') ? undefined : `st-${token}`, payload: { gateId: token, cause: token, attempt: 1 } }));

    for (const event of events) expect(JSON.stringify(mapRunEvent(event))).not.toContain(token);
  });

  it('should drop prompts, diffs and file contents when the payload carries them', () => {
    const mapped = mapRunEvent(makeMockRunEventInput({ type: 'step.failed', payload: { cause: 'failed', prompt: 'Summarise the customer file', diff: '--- a/x\n+++ b/x', fileContent: 'export const x = 1', token: 'abc' } }));
    const json = JSON.stringify(mapped);

    expect(json).not.toContain('Summarise');
    expect(json).not.toContain('+++ b/x');
    expect(json).not.toContain('export const');
  });

  it('should mask an email address when it sits in a gate id', () => {
    const mapped = mapRunEvent(makeMockRunEventInput({ type: 'gate.waiting', payload: { gateId: 'owner@acme.example' } }));

    expect(JSON.stringify(mapped)).not.toContain('owner@acme.example');
  });

  it('should mask a signed web token (JWT) in a gate id', () => {
    // A fake signed web token, built from its three parts so that secret scanners
    // do not flag this file.
    const jwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiJ1c2VyLTEyMyJ9', 'c2lnbmF0dXJlLXZhbHVl'].join('.');

    expect(JSON.stringify(mapRunEvent(makeMockRunEventInput({ type: 'gate.waiting', payload: { gateId: jwt } })))).not.toContain('eyJ');
    expect(JSON.stringify(mapRunEvent(makeMockRunEventInput({ step: `s-${jwt}` })))).not.toContain('eyJ');
  });

  it('should not pass a file path put in a gate id, a step name or a workflow name', () => {
    const path = '/home/someone/private-project/secrets.txt';
    const gate = JSON.stringify(mapRunEvent(makeMockRunEventInput({ type: 'gate.waiting', payload: { gateId: path } })));
    const step = JSON.stringify(mapRunEvent(makeMockRunEventInput({ step: path })));
    const workflow = JSON.stringify(mapRunEvent(makeMockRunEventInput({ workflow: path })));

    for (const json of [gate, step, workflow]) expect(json).not.toContain('/home/');
  });
});

describe('identifier', () => {
  it('should keep an ordinary id as it is', () => {
    expect(identifier('gate-7.a:b_c')).toBe('gate-7.a:b_c');
  });

  it('should replace spaces, slashes and other characters outside the allowed set with an underscore', () => {
    expect(identifier('fix the bug in /etc/passwd')).toBe('fix_the_bug_in__etc_passwd');
  });

  it('should cut a long value to the limit', () => {
    expect(identifier('a'.repeat(500))).toHaveLength(MAX_NAME_LENGTH);
    expect(identifier('a'.repeat(500), 200)).toHaveLength(200);
  });

  it('should keep the masked marker readable', () => {
    expect(identifier(`ghp_${'a1B2'.repeat(6)}`)).toBe('[redacted]');
  });

  it('should limit a long gate id when an event is mapped', () => {
    const mapped = mapRunEvent(makeMockRunEventInput({ type: 'gate.waiting', payload: { gateId: 'g'.repeat(400) } }));

    expect(String(mapped?.attributes['factory.gate.id'])).toHaveLength(MAX_NAME_LENGTH);
  });
});
