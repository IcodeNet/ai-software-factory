import { describe, expect, it } from 'vitest';
import { makeMockProposalVcs } from './__mocks__/makeMockProposalVcs.mock';
import { openProposalPr, proposalBranch } from './open-pr';
import type { Proposal } from './propose';

const proposal: Proposal = { repeated: [], rare: [], lessons: [], problems: [], localAdvice: [], changes: [{ field: 'agents.timeoutMs', label: 'agent time limit', plain: '15 minutes to 30 minutes', from: 900000, to: 1800000, cause: 'AGENT_TIMED_OUT', why: 'more time' }] };
const BASE = '{"schemaVersion":1,"name":"acme-widgets","agents":{"runner":"scripted"}}';

describe('openProposalPr', () => {
  it('should write only the changed field, push and open a pull request when the base file is valid', async () => {
    const fake = makeMockProposalVcs({ relativeFile: 'config/factory.json', baseFile: BASE });

    const url = await openProposalPr({ relativeFile: 'config/factory.json', proposal, title: 'Factory improvement', body: 'body' }, fake.vcs);

    expect({ url, calls: fake.calls, written: fake.written() }).toEqual({
      url: 'https://example.test/acme/widgets/pull/7',
      calls: [`create ${proposalBranch(proposal)}`, 'commit Factory improvement', `push ${proposalBranch(proposal)}`, `open ${proposalBranch(proposal)}`, 'remove'],
      written: '{\n  "schemaVersion": 1,\n  "name": "acme-widgets",\n  "agents": {\n    "runner": "scripted",\n    "timeoutMs": 1800000\n  }\n}\n',
    });
  });

  it('should refuse and push nothing when another file changed', async () => {
    const fake = makeMockProposalVcs({ relativeFile: 'factory.json', baseFile: BASE, extraChanged: ['src/index.ts'] });

    await expect(openProposalPr({ relativeFile: 'factory.json', proposal, title: 'Factory improvement', body: 'body' }, fake.vcs)).rejects.toThrow('refused: the change touches files other than factory.json: factory.json, src/index.ts');
    expect(fake.calls).toEqual([`create ${proposalBranch(proposal)}`, 'remove']);
  });

  it('should refuse and push nothing when the base branch copy is not valid', async () => {
    const fake = makeMockProposalVcs({ relativeFile: 'factory.json', baseFile: '{"schemaVersion":1,"name":"acme widgets"}' });

    await expect(openProposalPr({ relativeFile: 'factory.json', proposal, title: 'Factory improvement', body: 'body' }, fake.vcs)).rejects.toThrow('factory.json on the base branch is not a valid definition');
    expect(fake.calls).toEqual([`create ${proposalBranch(proposal)}`, 'remove']);
  });

  it('should name the branch factory-improve and eight hex characters when a proposal has changes', () => {
    expect(proposalBranch(proposal)).toMatch(/^factory-improve\/[0-9a-f]{8}$/);
  });
});
