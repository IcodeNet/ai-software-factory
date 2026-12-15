import { describe, expect, it } from 'vitest';
import { MOCK_SECRET_VALUE, makeMockCliContext } from '../cli/__mocks__/makeMockCliContext.mock';
import { makeMockDefinitionFile } from '../cli/__mocks__/makeMockDefinitionFile.mock';
import { makeMockFetch, makeMockMcpClient } from './__mocks__/makeMockMcpClient.mock';
import { createFactoryMcpServer, matchesJob } from './factory-mcp';

const GATEWAY = 'http://127.0.0.1:3000';

async function connect(fetchImpl: typeof fetch, env: NodeJS.ProcessEnv = { EVENTS_READ_TOKEN: MOCK_SECRET_VALUE }) {
  const context = makeMockCliContext({ env });
  return { context, client: await makeMockMcpClient(createFactoryMcpServer({ context, gatewayUrl: GATEWAY, fetchImpl }, '0.0.0-test')) };
}

const textOf = (result: Awaited<ReturnType<Awaited<ReturnType<typeof connect>>['client']['callTool']>>) => (result.content as { text: string }[])[0]?.text ?? '';

describe('factory MCP server', () => {
  it('should offer only the four read-only tools when a client lists them', async () => {
    const { client } = await connect(makeMockFetch({}));

    const { tools } = await client.listTools();

    expect(tools.map((tool) => [tool.name, tool.annotations?.readOnlyHint])).toEqual([['waiting_on_you', true], ['metrics_summary', true], ['job_status', true], ['definition_validate', true]]);
  });

  it('should return the inbox and send the read token as a bearer header when waiting_on_you is called', async () => {
    const fetchImpl = makeMockFetch({ items: [], counts: { gate: 0 }, notes: [] });
    const { client } = await connect(fetchImpl);

    const result = await client.callTool({ name: 'waiting_on_you', arguments: {} });

    expect([fetchImpl.calls[0]?.url, (fetchImpl.calls[0]?.init?.headers as Record<string, string> | undefined)?.authorization, JSON.parse(textOf(result))]).toEqual([`${GATEWAY}/inbox`, `Bearer ${MOCK_SECRET_VALUE}`, { items: [], counts: { gate: 0 }, notes: [] }]);
  });

  it('should fail with a Fix line and call nothing when EVENTS_READ_TOKEN is not set', async () => {
    const fetchImpl = makeMockFetch({});
    const { client } = await connect(fetchImpl, {});

    const result = await client.callTool({ name: 'waiting_on_you', arguments: {} });

    expect([result.isError, textOf(result).split('\n')[0], textOf(result).includes('Fix: mkdir -p'), fetchImpl.calls.length]).toEqual([true, 'EVENTS_READ_TOKEN is not set in .env or the shell that started this server, so it cannot read the gateway.', true, 0]);
  });

  it('should say the tokens differ and never print the token when the gateway answers 401', async () => {
    const { client } = await connect(makeMockFetch({ error: 'unauthorized' }, 401));

    const result = await client.callTool({ name: 'waiting_on_you', arguments: {} });

    expect([result.isError, textOf(result).split('\n')[0], textOf(result).includes(MOCK_SECRET_VALUE)]).toEqual([true, 'The gateway refused the read token (401): this server and the gateway hold different EVENTS_READ_TOKEN values.', false]);
  });

  it('should say the read routes are off when the gateway answers 404', async () => {
    const { client } = await connect(makeMockFetch({ error: 'not found' }, 404));

    const result = await client.callTool({ name: 'metrics_summary', arguments: {} });

    expect(textOf(result).split('\n')[0]).toBe('The gateway does not serve its read routes (404): EVENTS_READ_TOKEN is not set where the gateway was started.');
  });

  it('should say how to start the gateway when it does not answer', async () => {
    const refused: typeof fetch = () => Promise.reject(new Error('connect ECONNREFUSED'));
    const { client } = await connect(refused);

    const result = await client.callTool({ name: 'waiting_on_you', arguments: {} });

    expect(textOf(result)).toBe('The gateway at http://127.0.0.1:3000 did not answer.\nFix: npm run dev   # starts the gateway; or set GATEWAY_URL to where it listens');
  });

  it('should ask the gateway for the given window when metrics_summary gets days', async () => {
    const fetchImpl = makeMockFetch({ window: { days: 7 } });
    const { client } = await connect(fetchImpl);

    await client.callTool({ name: 'metrics_summary', arguments: { days: 7 } });

    expect(fetchImpl.calls[0]?.url).toBe(`${GATEWAY}/metrics/summary?days=7`);
  });

  it('should refuse the call and read nothing when days is out of range', async () => {
    const fetchImpl = makeMockFetch({});
    const { client } = await connect(fetchImpl);

    const result = await client.callTool({ name: 'metrics_summary', arguments: { days: 0 } });

    expect([result.isError, fetchImpl.calls.length]).toEqual([true, 0]);
  });

  it('should return only the matching jobs when job_status is given a ticket key', async () => {
    const jobs = [{ id: 'job-1', key: 'tracker:ACME-42', state: 'done', result: 'pull request #7' }, { id: 'job-2', key: 'tracker:ACME-420', state: 'running' }];
    const fetchImpl = makeMockFetch({ enabled: true, jobs });
    const { client } = await connect(fetchImpl);

    const result = await client.callTool({ name: 'job_status', arguments: { ticket: 'ACME-42' } });

    expect([fetchImpl.calls[0]?.url, JSON.parse(textOf(result))]).toEqual([`${GATEWAY}/jobs?limit=200`, { jobs: [{ id: 'job-1', key: 'tracker:ACME-42', state: 'done', result: 'pull request #7' }] }]);
  });

  it('should say nothing matched when job_status finds no job', async () => {
    const { client } = await connect(makeMockFetch({ enabled: true, jobs: [] }));

    const result = await client.callTool({ name: 'job_status', arguments: { ticket: 'ACME-9' } });

    expect(textOf(result)).toBe('No job matches "ACME-9" among the newest 200 jobs. If the job ledger is off (JOB_LEDGER_ENABLED=0), no jobs are recorded at all.');
  });

  it('should check the local file without calling the gateway when definition_validate is called', async () => {
    const fetchImpl = makeMockFetch({});
    const { context, client } = await connect(fetchImpl);
    const file = makeMockDefinitionFile(context.cwd);

    const result = await client.callTool({ name: 'definition_validate', arguments: {} });

    expect([result.isError, textOf(result), fetchImpl.calls.length]).toEqual([undefined, `${file} is a valid factory definition (acme-widgets). Set FACTORY_DEFINITION to it for the gateway to read it.`, 0]);
  });

  it('should return each problem with a Fix line when the definition is not valid', async () => {
    const { context, client } = await connect(makeMockFetch({}));
    makeMockDefinitionFile(context.cwd, '{"schemaVersion":1}', 'broken.json');

    const result = await client.callTool({ name: 'definition_validate', arguments: { file: 'broken.json' } });

    expect([result.isError, textOf(result).includes('\nFix: ')]).toEqual([true, true]);
  });
});

describe('matchesJob', () => {
  it.each([
    ['ACME-42', true],
    ['tracker:ACME-42', true],
    ['job-1', true],
    ['ACME-4', false],
    ['CME-42', false],
  ])('should match %s as %s when the job key is tracker:ACME-42', (wanted, expected) => {
    expect(matchesJob({ id: 'job-1', key: 'tracker:ACME-42' }, wanted)).toBe(expected);
  });
});
