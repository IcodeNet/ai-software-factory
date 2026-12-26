import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { defaultPersonasDir } from '../personas/loader';
import { makeMockProposalVcs } from './__mocks__/makeMockProposalVcs.mock';
import { openProposalPr, proposalBranch, type PersonaProposalInput } from './open-pr';
import type { Proposal } from './propose';

const proposal: Proposal = { repeated: [], rare: [], lessons: [], problems: [], localAdvice: [], changes: [{ field: 'agents.timeoutMs', label: 'agent time limit', plain: '15 minutes to 30 minutes', from: 900000, to: 1800000, cause: 'AGENT_TIMED_OUT', why: 'more time' }] };
const BASE = '{"schemaVersion":1,"name":"acme-widgets","agents":{"runner":"scripted"}}';
const BRANCH = proposalBranch(proposal);
const input = (relativeFile: string) => ({ relativeFile, proposal, title: 'Factory improvement', body: 'body' });

describe('openProposalPr', () => {
  it('should refuse before any push and remove the worktree when the base copy holds another value than the proposal started from', async () => {
    const fake = makeMockProposalVcs({ relativeFile: 'factory.json', baseFile: '{"schemaVersion":1,"name":"acme-widgets","agents":{"timeoutMs":3600000}}' });

    const outcome = await openProposalPr(input('factory.json'), fake.vcs).catch((error: unknown) => (error instanceof Error ? error.message : 'not an error'));

    expect({ outcome, calls: fake.calls }).toEqual({
      outcome: 'factory.json on the base branch has agents.timeoutMs 3600000, not the 900000 this proposal started from; run the report again',
      calls: [`find ${BRANCH}`, `create ${BRANCH}`, 'remove', `delete ${BRANCH}`],
    });
  });

  it('should write only the changed field, push and open a pull request when the base file is valid', async () => {
    const fake = makeMockProposalVcs({ relativeFile: 'config/factory.json', baseFile: BASE });

    const result = await openProposalPr(input('config/factory.json'), fake.vcs);

    expect({ result, calls: fake.calls, written: fake.written() }).toEqual({
      result: { status: 'opened', pullRequest: 'https://example.test/acme/widgets/pull/7' },
      calls: [`find ${BRANCH}`, `create ${BRANCH}`, 'commit Factory improvement', `push ${BRANCH}`, `open ${BRANCH}`, 'remove', `delete ${BRANCH}`],
      written: '{\n  "schemaVersion": 1,\n  "name": "acme-widgets",\n  "agents": {\n    "runner": "scripted",\n    "timeoutMs": 1800000\n  }\n}\n',
    });
  });

  it('should report already proposed and touch no branch when a pull request for the branch is open', async () => {
    const fake = makeMockProposalVcs({ relativeFile: 'factory.json', baseFile: BASE, openPullRequest: 'https://example.test/acme/widgets/pull/6' });

    const result = await openProposalPr(input('factory.json'), fake.vcs);

    expect({ result, calls: fake.calls }).toEqual({ result: { status: 'already_proposed', pullRequest: 'https://example.test/acme/widgets/pull/6' }, calls: [`find ${BRANCH}`] });
  });

  it('should refuse and push nothing when the branch is on the remote with no open pull request', async () => {
    const fake = makeMockProposalVcs({ relativeFile: 'factory.json', baseFile: BASE, remoteBranch: true });

    await expect(openProposalPr(input('factory.json'), fake.vcs)).rejects.toThrow(`branch ${BRANCH} is already on the remote with no open pull request`);
    expect(fake.calls).toEqual([`find ${BRANCH}`]);
  });

  it('should refuse and push nothing when another file changed', async () => {
    const fake = makeMockProposalVcs({ relativeFile: 'factory.json', baseFile: BASE, extraChanged: ['src/index.ts'] });

    await expect(openProposalPr(input('factory.json'), fake.vcs)).rejects.toThrow('refused: the change touches files other than factory.json: factory.json, src/index.ts');
    expect(fake.calls).toEqual([`find ${BRANCH}`, `create ${BRANCH}`, 'remove', `delete ${BRANCH}`]);
  });

  it('should refuse and push nothing when the base branch copy is not valid', async () => {
    const fake = makeMockProposalVcs({ relativeFile: 'factory.json', baseFile: '{"schemaVersion":1,"name":"acme widgets"}' });

    await expect(openProposalPr(input('factory.json'), fake.vcs)).rejects.toThrow('factory.json on the base branch is not a valid definition');
    expect(fake.calls).toEqual([`find ${BRANCH}`, `create ${BRANCH}`, 'remove', `delete ${BRANCH}`]);
  });

  it('should still remove the worktree when making it fails partway', async () => {
    const fake = makeMockProposalVcs({ relativeFile: 'factory.json', baseFile: BASE, createFails: true });

    await expect(openProposalPr(input('factory.json'), fake.vcs)).rejects.toThrow('worktree add failed');
    expect(fake.calls).toEqual([`find ${BRANCH}`, `create ${BRANCH}`, 'remove', `delete ${BRANCH}`]);
  });

  it('should name the branch factory-improve and eight hex characters when a proposal has changes', () => {
    expect(BRANCH).toMatch(/^factory-improve\/[0-9a-f]{8}$/);
  });
});

describe('openProposalPr for a persona lesson (ADR 0147, step 4)', () => {
  const PERSONA_BRANCH = 'factory-improve/persona-coder/review-rejected-1';
  const LINE = '- [review-rejected-1] Before you finish, compare your change with each acceptance criterion, and name in your summary the part of the change that meets it.';
  const coder = fs.readFileSync(path.join(defaultPersonasDir(), 'coder.md'), 'utf8');
  const coderSha = createHash('sha256').update(coder).digest('hex');
  /** A worktree holding the shipped personas, as the base branch would. */
  const shipped = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'persona-base-'));
    fs.cpSync(defaultPersonasDir(), path.join(dir, 'personas'), { recursive: true });
    return dir;
  };
  const personaInput = (overrides: Partial<PersonaProposalInput> = {}): PersonaProposalInput => ({
    kind: 'persona',
    relativeFile: 'personas/coder.md',
    branch: PERSONA_BRANCH,
    lessonId: 'review-rejected-1',
    baseSha256: coderSha,
    foldersIn: (worktree) => ({ defaultsDir: path.join(worktree, 'personas') }),
    goldenOutcomes: () => Promise.resolve(['gold-1: same']),
    title: 'Factory improvement: lesson review-rejected-1 for the coder persona',
    body: 'body',
    ...overrides,
  });

  it('should add only the table line, push the persona branch and open a pull request when every check passes', async () => {
    const fake = makeMockProposalVcs({ relativeFile: 'personas/coder.md', baseFile: coder, baseDir: shipped() });
    const result = await openProposalPr(personaInput(), fake.vcs);

    expect({ result, calls: fake.calls, tail: fake.written()?.slice(coder.trimEnd().length) }).toEqual({
      result: { status: 'opened', pullRequest: 'https://example.test/acme/widgets/pull/7' },
      calls: [`find ${PERSONA_BRANCH}`, `create ${PERSONA_BRANCH}`, 'commit Factory improvement: lesson review-rejected-1 for the coder persona', `push ${PERSONA_BRANCH}`, `open ${PERSONA_BRANCH}`, 'remove', `delete ${PERSONA_BRANCH}`],
      tail: `\n\n## Lessons from failures\n\nThese lines were added through reviewed pull requests from the improvement report (ADR 0147). Each starts with its lesson id.\n\n${LINE}\n`,
    });
  });

  it('should refuse before any push when the base copy is not the bytes the proposal was built on', async () => {
    const fake = makeMockProposalVcs({ relativeFile: 'personas/coder.md', baseFile: `${coder}\nA line a person added since.\n`, baseDir: shipped() });

    await expect(openProposalPr(personaInput(), fake.vcs)).rejects.toThrow('personas/coder.md on the base branch is not the file this proposal was built on');
    expect(fake.calls).toEqual([`find ${PERSONA_BRANCH}`, `create ${PERSONA_BRANCH}`, 'remove', `delete ${PERSONA_BRANCH}`]);
  });

  it('should refuse before any push when another file changed', async () => {
    const fake = makeMockProposalVcs({ relativeFile: 'personas/coder.md', baseFile: coder, baseDir: shipped(), extraChanged: ['personas/fixer.md'] });

    await expect(openProposalPr(personaInput(), fake.vcs)).rejects.toThrow('refused: the change touches files other than personas/coder.md: personas/coder.md, personas/fixer.md');
    expect(fake.calls.some((call) => call.startsWith('push'))).toBe(false);
  });

  it('should refuse before any push when the golden replay gives another outcome with the new line', async () => {
    const fake = makeMockProposalVcs({ relativeFile: 'personas/coder.md', baseFile: coder, baseDir: shipped() });
    const outcomes = ['gold-1: same', 'gold-1: different'];

    await expect(openProposalPr(personaInput({ goldenOutcomes: () => Promise.resolve([outcomes.shift() ?? '']) }), fake.vcs)).rejects.toThrow('refused: the golden replay gave other outcomes with the new line: gold-1: different');
    expect(fake.calls).toEqual([`find ${PERSONA_BRANCH}`, `create ${PERSONA_BRANCH}`, 'remove', `delete ${PERSONA_BRANCH}`]);
  });

  it('should refuse before any push when the persona folders would not load', async () => {
    const fake = makeMockProposalVcs({ relativeFile: 'personas/coder.md', baseFile: coder });

    await expect(openProposalPr(personaInput(), fake.vcs)).rejects.toThrow('refused: the persona folders would not load');
    expect(fake.calls.some((call) => call.startsWith('push'))).toBe(false);
  });

  it('should refuse a lesson the file already holds', async () => {
    const withLine = `${coder.trimEnd()}\n\n## Lessons from failures\n\n${LINE}\n`;
    const fake = makeMockProposalVcs({ relativeFile: 'personas/coder.md', baseFile: withLine, baseDir: shipped() });

    await expect(openProposalPr(personaInput({ baseSha256: createHash('sha256').update(withLine).digest('hex') }), fake.vcs)).rejects.toThrow('refused: personas/coder.md already has lesson review-rejected-1');
  });

  it('should report already proposed and make nothing when the persona branch has an open pull request', async () => {
    const fake = makeMockProposalVcs({ relativeFile: 'personas/coder.md', baseFile: coder, openPullRequest: '42' });

    expect({ result: await openProposalPr(personaInput(), fake.vcs), calls: fake.calls }).toEqual({ result: { status: 'already_proposed', pullRequest: '42' }, calls: [`find ${PERSONA_BRANCH}`] });
  });

  it('should refuse a declined proposal whose branch is left on the remote', async () => {
    const fake = makeMockProposalVcs({ relativeFile: 'personas/coder.md', baseFile: coder, remoteBranch: true });

    await expect(openProposalPr(personaInput(), fake.vcs)).rejects.toThrow(`branch ${PERSONA_BRANCH} is already on the remote with no open pull request`);
  });
});
