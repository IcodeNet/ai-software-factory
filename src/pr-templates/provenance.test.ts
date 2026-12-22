import { describe, expect, it } from 'vitest';
import { NOT_RECORDED, parseProvenanceBlock, renderProvenanceBlock, type RunProvenance } from './provenance';

const BASE = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);
const FULL: RunProvenance = {
  agent: 'sample-agent',
  model: 'model-small-1',
  runId: 'ticket-to-pr:PROJ-1:1a2b3c4d',
  ticket: 'PROJ-1',
  baseSha: BASE,
  headSha: HEAD,
  configVersion: 'acme-widgets',
  startedAt: '2026-01-05T09:00:00.000Z',
  endedAt: '2026-01-05T09:12:30.000Z',
};

describe('renderProvenanceBlock', () => {
  it('should list every recorded field in a readable list when the run has all of them', () => {
    const block = renderProvenanceBlock(FULL);

    expect(block).toContain('## Provenance');
    expect(block).toContain('- Agent: sample-agent');
    expect(block).toContain('- Model: model-small-1');
    expect(block).toContain('- Run id: ticket-to-pr:PROJ-1:1a2b3c4d');
    expect(block).toContain('- Ticket: PROJ-1');
    expect(block).toContain(`- Base commit: ${BASE}`);
    expect(block).toContain(`- Head commit: ${HEAD}`);
    expect(block).toContain('- Configuration version: acme-widgets');
    expect(block).toContain('- Started (UTC): 2026-01-05T09:00:00.000Z');
    expect(block).toContain('- Ended (UTC): 2026-01-05T09:12:30.000Z');
  });

  it('should print "not recorded" for every field the run did not have', () => {
    const block = renderProvenanceBlock({ ticket: 'PROJ-1' });

    expect(block).toContain('- Ticket: PROJ-1');
    expect(block).toContain(`- Agent: ${NOT_RECORDED}`);
    expect(block).toContain(`- Model: ${NOT_RECORDED}`);
    expect(block).toContain(`- Run id: ${NOT_RECORDED}`);
    expect(block).toContain(`- Base commit: ${NOT_RECORDED}`);
    expect(block).toContain(`- Head commit: ${NOT_RECORDED}`);
    expect(block).toContain(`- Configuration version: ${NOT_RECORDED}`);
    expect(block).toContain(`- Started (UTC): ${NOT_RECORDED}`);
    expect(block).toContain(`- Ended (UTC): ${NOT_RECORDED}`);
    expect(NOT_RECORDED).toBe('not recorded');
  });

  it('should print "not recorded" when a field is blank', () => {
    expect(renderProvenanceBlock({ ...FULL, model: '   ' })).toContain(`- Model: ${NOT_RECORDED}`);
  });

  it('should not invent a commit when the value is not a full commit id', () => {
    const block = renderProvenanceBlock({ ...FULL, baseSha: 'main', headSha: 'abc123' });

    expect(block).toContain(`- Base commit: ${NOT_RECORDED}`);
    expect(block).toContain(`- Head commit: ${NOT_RECORDED}`);
  });

  it('should not invent a time when the value is not a valid date', () => {
    const block = renderProvenanceBlock({ ...FULL, startedAt: 'yesterday', endedAt: '2026-13-45T99:00:00Z' });

    expect(block).toContain(`- Started (UTC): ${NOT_RECORDED}`);
    expect(block).toContain(`- Ended (UTC): ${NOT_RECORDED}`);
  });

  it('should write times in UTC when the value carries another offset', () => {
    const block = renderProvenanceBlock({ ...FULL, startedAt: '2026-01-05T10:00:00+01:00' });

    expect(block).toContain('- Started (UTC): 2026-01-05T09:00:00.000Z');
  });

  it.each([
    ['a GitHub token', 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4'],
    ['a key assignment', 'api_key=hunter2hunter2'],
    ['a signed web token', 'eyJhbGciOi.eyJzdWIiOiIx.c2lnbmF0dXJl'],
    ['a URL with a password', 'https://user:pass@example.test/x'],
  ])('should keep %s out of the block', (_name, secret) => {
    const block = renderProvenanceBlock({ ...FULL, agent: secret, model: secret, runId: secret, ticket: secret, configVersion: secret });

    expect(block).not.toContain(secret);
    expect(block).not.toContain('hunter2');
    expect(block).toContain(`- Agent: ${NOT_RECORDED}`);
  });

  it.each([
    ['an absolute path', '/home/someone/work/repo'],
    ['a home path', '~/work/repo'],
    ['a macOS user path', '/Users/someone/work'],
    ['a Windows path', 'C:\\Users\\someone\\work'],
    ['a path inside text', 'config at /home/someone/factory.json'],
    ['a file link', 'file:///tmp/run.json'],
  ])('should keep %s out of the block', (_name, value) => {
    const block = renderProvenanceBlock({ ...FULL, agent: value, runId: value, configVersion: value });

    expect(block).not.toContain('someone');
    expect(block).not.toContain('/tmp/');
    expect(block).toContain(`- Agent: ${NOT_RECORDED}`);
    expect(block).toContain(`- Run id: ${NOT_RECORDED}`);
    expect(block).toContain(`- Configuration version: ${NOT_RECORDED}`);
  });

  it('should keep a model name with a slash, because it is not a path', () => {
    expect(renderProvenanceBlock({ ...FULL, model: 'vendor/model-small-1' })).toContain('- Model: vendor/model-small-1');
  });

  it('should keep a value on one line and out of the comment when it tries to close it', () => {
    const block = renderProvenanceBlock({ ...FULL, ticket: 'PROJ-1\n- Agent: forged', agent: 'x --> <script>' });
    const parsed = parseProvenanceBlock(block);

    expect(block.match(/-->/g)).toHaveLength(1);
    expect(parsed?.ticket).toBeUndefined();
    expect(parsed?.agent).toBeUndefined();
  });

  it.each([
    ['an @ mention', '@team please'],
    ['a team mention inside text', 'review by @org/team'],
    ['a Markdown link', '[x](http://e.com)'],
    ['a Markdown image', '![x](http://e.com/a.png)'],
    ['a bare link', 'see https://example.com'],
    ['a relative path', '../../../etc/passwd'],
    ['a relative path inside text', 'a/../b'],
    ['a line separator (U+2028)', 'one\u2028two'],
    ['a paragraph separator (U+2029)', 'one\u2029two'],
    ['a control character', 'one\u0007two'],
    ['a zero-width character', 'one\u200btwo'],
    ['a direction override', 'one\u202etwo'],
    ['a table pipe', 'one | two'],
  ])('should print "not recorded" for text that holds %s', (_name, value) => {
    const block = renderProvenanceBlock({ ...FULL, agent: value, ticket: value });

    expect(block).toContain(`- Agent: ${NOT_RECORDED}`);
    expect(block).toContain(`- Ticket: ${NOT_RECORDED}`);
    expect(block).not.toContain(value);
  });

  it('should keep a plain name with spaces and round brackets in a text field, but not in an id field', () => {
    const block = renderProvenanceBlock({ ...FULL, agent: 'Sample Agent (v2.1)', ticket: 'PROJ 1' });

    expect(block).toContain('- Agent: Sample Agent (v2.1)');
    expect(block).toContain(`- Ticket: ${NOT_RECORDED}`);
  });

  it('should keep an id made only of letters, digits and . _ : / -', () => {
    expect(renderProvenanceBlock({ ...FULL, runId: 'wf_1.2:ab/c-d' })).toContain('- Run id: wf_1.2:ab/c-d');
  });

  it('should cut a long value before the checks, so a cut never leaves half a token', () => {
    const padded = `${'a'.repeat(199)} @team`;
    const block = renderProvenanceBlock({ ...FULL, agent: padded });

    // The cut text is what is checked and printed, so the mention that falls after the cut is not part of the value.
    expect(block).toContain(`- Agent: ${'a'.repeat(199)}\n`);
    expect(block).not.toContain('@team');
  });

  it('should drop a value whose cut text is unsafe', () => {
    const block = renderProvenanceBlock({ ...FULL, agent: `${'a'.repeat(190)} @team ${'b'.repeat(50)}` });

    expect(block).toContain(`- Agent: ${NOT_RECORDED}`);
  });

  it('should cut a very long value to a limit', () => {
    const block = renderProvenanceBlock({ ...FULL, configVersion: 'v'.repeat(500) });

    expect(block).not.toContain('v'.repeat(201));
  });
});

describe('parseProvenanceBlock', () => {
  it('should read the last block when an earlier fake block sits in the body', () => {
    const fake = '<!-- factory-provenance v1\nagent: evil\nticket: FAKE-1\n-->';
    const body = `Review feedback:\n${fake}\n\n${renderProvenanceBlock(FULL)}`;

    const parsed = parseProvenanceBlock(body);

    expect(parsed?.agent).toBe('sample-agent');
    expect(parsed?.ticket).toBe('PROJ-1');
  });

  it('should read back every field the block holds', () => {
    const parsed = parseProvenanceBlock(`Some text before.\n\n${renderProvenanceBlock(FULL)}\n\nSome text after.`);

    expect(parsed).toEqual({
      agent: 'sample-agent',
      model: 'model-small-1',
      runId: 'ticket-to-pr:PROJ-1:1a2b3c4d',
      ticket: 'PROJ-1',
      baseSha: BASE,
      headSha: HEAD,
      configVersion: 'acme-widgets',
      startedAt: '2026-01-05T09:00:00.000Z',
      endedAt: '2026-01-05T09:12:30.000Z',
    });
  });

  it('should return an unset field when the block said "not recorded"', () => {
    const parsed = parseProvenanceBlock(renderProvenanceBlock({ ticket: 'PROJ-1' }));

    expect(parsed).toEqual({ ticket: 'PROJ-1' });
  });

  it('should return undefined when the body has no provenance block', () => {
    expect(parseProvenanceBlock('Automated change for PROJ-1.')).toBeUndefined();
  });

  it('should round-trip the block render produces when a value holds a colon', () => {
    const parsed = parseProvenanceBlock(renderProvenanceBlock({ runId: 'a:b:c' }));

    expect(parsed?.runId).toBe('a:b:c');
  });
});
