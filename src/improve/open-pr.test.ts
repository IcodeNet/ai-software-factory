import { describe, expect, it } from 'vitest';
import { makeMockProposalVcs } from './__mocks__/makeMockProposalVcs.mock';
import { openProposalPr, proposalBranch } from './open-pr';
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
