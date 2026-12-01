import { describe, expect, it } from 'vitest';
import { parseClaudeJson, parseClaudeStream, parseCodexJsonl, parseHermesUsage } from './agent-usage';

/** The shape and numbers `claude -p --output-format json` printed in a real run on 26 Oct, with the long fields shortened. */
const REAL = JSON.stringify({
  type: 'result',
  subtype: 'success',
  is_error: false,
  duration_ms: 1838,
  num_turns: 1,
  result: 'pong',
  total_cost_usd: 0.208983,
  usage: { input_tokens: 2, cache_creation_input_tokens: 41779, cache_read_input_tokens: 0, output_tokens: 4 },
  modelUsage: { 'claude-haiku-5-5': { inputTokens: 2, outputTokens: 4 } },
});

describe('parseClaudeJson', () => {
  it('should return the final text and the usage of a real run', () => {
    expect(parseClaudeJson(REAL)).toEqual({
      text: 'pong',
      usage: { model: 'claude-haiku-5-5', inputTokens: 2, outputTokens: 4, cacheTokens: 41779, reportedUsd: 0.208983 },
    });
  });

  it('should add cache reads and cache writes together', () => {
    const json = JSON.stringify({ result: 'x', usage: { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 10, cache_read_input_tokens: 5 } });

    expect(parseClaudeJson(json).usage?.cacheTokens).toBe(15);
  });

  it('should leave the reported cost out when the agent gives none', () => {
    const json = JSON.stringify({ result: 'x', usage: { input_tokens: 1, output_tokens: 1 } });

    expect(parseClaudeJson(json).usage).toEqual({ model: 'unknown', inputTokens: 1, outputTokens: 1, cacheTokens: 0 });
  });

  it('should give the text back with no usage when the result has no usage block', () => {
    expect(parseClaudeJson(JSON.stringify({ result: 'only text' }))).toEqual({ text: 'only text' });
  });

  it.each([['plain words from an older agent'], [''], ['{"not":"a result"}'], ['[1,2]'], ['null'], ['{"result":5,"usage":{}}']])('should return %j unchanged as text with no usage', (stdout) => {
    expect(parseClaudeJson(stdout)).toEqual({ text: stdout });
  });

  it.each([[-5], [Number.NaN], ['12'], [null]])('should count a bad token value %j as zero', (bad) => {
    const json = JSON.stringify({ result: 'x', usage: { input_tokens: bad, output_tokens: bad } });

    expect(parseClaudeJson(json).usage).toMatchObject({ inputTokens: 0, outputTokens: 0 });
  });
});

/** Shape and numbers of a real `claude -p --output-format stream-json --verbose` run on 28 Oct, long fields cut. */
const REAL_STREAM = [
  JSON.stringify({ type: 'system', subtype: 'init' }),
  JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'OK' }] } }),
  JSON.stringify({ type: 'result', subtype: 'success', result: 'OK', total_cost_usd: 0.0089102, usage: { input_tokens: 2, cache_creation_input_tokens: 0, cache_read_input_tokens: 44331, output_tokens: 4 }, modelUsage: { 'claude-sonnet-5[1m]': {} } }),
].join('\n');

describe('parseClaudeStream', () => {
  it('should read the final result line of a real stream run', () => {
    expect(parseClaudeStream(REAL_STREAM)).toEqual({ text: 'OK', usage: { model: 'claude-sonnet-5[1m]', inputTokens: 2, outputTokens: 4, cacheTokens: 44331, reportedUsd: 0.0089102 } });
  });

  it('should give the text back with no usage when there is no result line', () => {
    expect(parseClaudeStream('{"type":"system"}')).toEqual({ text: '{"type":"system"}' });
  });
});

/** Event shapes from the codex exec --json docs; codex 0.150.1 on this machine names the same usage fields. */
const CODEX_RUN = [
  JSON.stringify({ type: 'thread.started', thread_id: 't-1' }),
  JSON.stringify({ type: 'item.completed', item: { id: 'item_1', type: 'agent_message', text: 'Done.' } }),
  JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 24763, cached_input_tokens: 24448, cache_write_input_tokens: 0, output_tokens: 122, reasoning_output_tokens: 64 } }),
].join('\n');

describe('parseCodexJsonl', () => {
  it('should take the cached part out of the input count and keep reasoning inside the output count', () => {
    expect(parseCodexJsonl(CODEX_RUN, 'qwen2.5-coder')).toEqual({ text: 'Done.', usage: { model: 'qwen2.5-coder', inputTokens: 315, outputTokens: 122, cacheTokens: 24448 } });
  });

  it('should keep the last total when a run has more than one turn', () => {
    const twoTurns = `${CODEX_RUN}\n${JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 30000, cached_input_tokens: 0, output_tokens: 200 } })}`;

    expect(parseCodexJsonl(twoTurns, 'm').usage).toEqual({ model: 'm', inputTokens: 30000, outputTokens: 200, cacheTokens: 0 });
  });

  it('should report no usage when the turn failed', () => {
    const failed = [JSON.stringify({ type: 'turn.failed', error: { message: '401 Unauthorized' } })].join('\n');

    expect(parseCodexJsonl(failed, 'm')).toEqual({ text: failed });
  });
});

/** The report a real `hermes -z ... --usage-file` run wrote on 28 Oct, with the session id and unused fields cut. */
const HERMES_REPORT = JSON.stringify({
  estimated_cost_usd: 0.128001,
  cost_status: 'estimated',
  input_tokens: 25161,
  output_tokens: 110,
  cache_read_tokens: 0,
  cache_write_tokens: 25157,
  model: 'claude-opus-5-5',
  provider: 'anthropic',
  total_including_auxiliary: { estimated_cost_usd: 0.128001, total_tokens: 25271, api_calls: 1 },
});

describe('parseHermesUsage', () => {
  it('should read the tokens, model, provider and cost of a real report', () => {
    expect(parseHermesUsage(HERMES_REPORT)).toEqual({ model: 'claude-opus-5-5', provider: 'anthropic', inputTokens: 4, outputTokens: 110, cacheTokens: 25157, reportedUsd: 0.128001 });
  });

  it('should count side calls in the cost when the report has them', () => {
    const withSide = JSON.stringify({ ...JSON.parse(HERMES_REPORT), total_including_auxiliary: { estimated_cost_usd: 0.2 } });

    expect(parseHermesUsage(withSide)?.reportedUsd).toBe(0.2);
  });

  it('should return nothing when the file is not a usage report', () => {
    expect(parseHermesUsage('not json')).toBeUndefined();
  });
});
