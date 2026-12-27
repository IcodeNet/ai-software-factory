import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../config/env';
import { runCommand } from '../lib/run-command';
import { defaultPersonasDir } from '../personas/loader';
import { makeMockProposalVcs } from './__mocks__/makeMockProposalVcs.mock';
import { gitProposalVcs, openProposalPr, ProposalStoppedError, proposalBranch, type PersonaProposalInput, type WorkflowProposalInput } from './open-pr';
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

  it('should keep the opened definition pull request when the worktree cannot be removed', async () => {
    const fake = makeMockProposalVcs({ relativeFile: 'factory.json', baseFile: BASE });
    const result = await openProposalPr(input('factory.json'), { ...fake.vcs, remove: () => Promise.reject(new Error('worktree is locked')) });

    expect({ status: result.status, warned: 'cleanupWarning' in result }).toEqual({ status: 'opened', warned: true });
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
    body: (golden) => `body after ${golden.length} golden tickets`,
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

  it('should stop before the push and remove the worktree when the last check says a ticket started', async () => {
    const fake = makeMockProposalVcs({ relativeFile: 'personas/coder.md', baseFile: coder, baseDir: shipped() });

    await expect(openProposalPr(personaInput({ beforePush: () => false }), fake.vcs)).rejects.toBeInstanceOf(ProposalStoppedError);
    expect(fake.calls).toEqual([`find ${PERSONA_BRANCH}`, `create ${PERSONA_BRANCH}`, 'commit Factory improvement: lesson review-rejected-1 for the coder persona', 'remove', `delete ${PERSONA_BRANCH}`]);
  });

  it('should refuse before any push when the freshly fetched base shows the lesson was taken out', async () => {
    const fake = makeMockProposalVcs({ relativeFile: 'personas/coder.md', baseFile: coder, baseDir: shipped() });

    await expect(openProposalPr(personaInput({ historyProblem: () => Promise.resolve('lesson review-rejected-1 was in personas/coder.md on the base branch before and was taken out, so it is not proposed again') }), fake.vcs)).rejects.toThrow('refused: lesson review-rejected-1 was in personas/coder.md on the base branch before and was taken out');
    expect(fake.calls.some((call) => call.startsWith('push'))).toBe(false);
  });
});

describe('openProposalPr for a persona lesson, one proposal per persona at the push (review of #167)', () => {
  it('should refuse before the push when another proposal for the same persona reached the remote since the dry run', async () => {
    const coder = fs.readFileSync(path.join(defaultPersonasDir(), 'coder.md'), 'utf8');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'persona-base-'));
    fs.cpSync(defaultPersonasDir(), path.join(dir, 'personas'), { recursive: true });
    const fake = makeMockProposalVcs({ relativeFile: 'personas/coder.md', baseFile: coder, baseDir: dir });
    const input: PersonaProposalInput = {
      kind: 'persona',
      relativeFile: 'personas/coder.md',
      branch: 'factory-improve/persona-coder/review-rejected-1',
      lessonId: 'review-rejected-1',
      baseSha256: createHash('sha256').update(coder).digest('hex'),
      foldersIn: (worktree) => ({ defaultsDir: path.join(worktree, 'personas') }),
      goldenOutcomes: () => Promise.resolve(['gold-1: same']),
      beforePushProblem: () => Promise.resolve('a proposal branch for the coder persona is on the remote (factory-improve/persona-coder/verify-failing-1)'),
      title: 'Factory improvement: lesson review-rejected-1 for the coder persona',
      body: () => 'body',
    };

    await expect(openProposalPr(input, fake.vcs)).rejects.toThrow('refused: a proposal branch for the coder persona is on the remote (factory-improve/persona-coder/verify-failing-1)');
    expect(fake.calls.some((call) => call.startsWith('push'))).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('gitProposalVcs with real git', () => {
  it('should push the commit from a local branch of its own run and remove that branch', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'proposal-vcs-')));
    const env = { ...process.env, GIT_AUTHOR_NAME: 'Acme Bot', GIT_AUTHOR_EMAIL: 'bot@example.com', GIT_COMMITTER_NAME: 'Acme Bot', GIT_COMMITTER_EMAIL: 'bot@example.com' };
    const git = (args: string[], cwd: string) => execFileSync('git', args, { cwd, env, stdio: 'pipe' }).toString();
    const origin = path.join(root, 'origin.git');
    const work = path.join(root, 'work');
    git(['init', '--bare', '-b', 'main', origin], root);
    git(['clone', origin, work], root);
    fs.writeFileSync(path.join(work, 'factory.json'), BASE);
    git(['add', '.'], work);
    git(['commit', '-m', 'base'], work);
    git(['push', 'origin', 'main'], work);
    const config = loadConfig({ WEBHOOK_SECRET: 'test-not-a-real-webhook-value', VCS_PROVIDER: 'github', REPO_PATH: work, COMMIT_AUTHOR_NAME: 'Acme Bot', COMMIT_AUTHOR_EMAIL: 'bot@example.com' });
    const vcs = gitProposalVcs(config, 'github', work, runCommand);
    const worktree = path.join(root, 'proposal');
    await vcs.create(worktree, 'factory-improve/persona-coder/review-rejected-1');
    const localBranch = git(['rev-parse', '--abbrev-ref', 'HEAD'], worktree).trim();
    fs.writeFileSync(path.join(worktree, 'factory.json'), `${BASE}\n`);
    await vcs.commit(worktree, 'Factory improvement');
    await vcs.push(worktree, 'factory-improve/persona-coder/review-rejected-1');
    await vcs.remove(worktree);
    await vcs.deleteLocalBranch('factory-improve/persona-coder/review-rejected-1');

    expect({
      local: /^factory-improve\/persona-coder\/review-rejected-1-run-[0-9a-f]{8}$/.test(localBranch),
      remote: git(['ls-remote', '--heads', 'origin', 'refs/heads/factory-improve/*'], work).trim().split('\t')[1],
      leftLocal: git(['branch', '--list', 'factory-improve/*'], work).trim(),
    }).toEqual({ local: true, remote: 'refs/heads/factory-improve/persona-coder/review-rejected-1', leftLocal: '' });
    fs.rmSync(root, { recursive: true, force: true });
  });
});

describe('openProposalPr for a workflow field (ADR 0147, step 5)', () => {
  const WORKFLOW_BRANCH = 'factory-improve/workflow-w2-144';
  const PLAN = '{"schemaVersion":1,"name":"acme-widgets","workflows":{"ticketToPr":{"plan":{"enabled":true}}}}\n';
  const planSha = createHash('sha256').update(PLAN).digest('hex');
  const workflowInput = (overrides: Partial<WorkflowProposalInput> = {}): WorkflowProposalInput => ({
    kind: 'workflow',
    relativeFile: 'factory.json',
    branch: WORKFLOW_BRANCH,
    field: 'workflows.ticketToPr.plan.gate.expiryHours',
    to: 144,
    baseSha256: planSha,
    title: 'Factory improvement: plan gate waits 144 hours instead of 72 (rule W2)',
    body: 'body',
    ...overrides,
  });

  it('should write only the one field, push the workflow branch and open a pull request', async () => {
    const fake = makeMockProposalVcs({ relativeFile: 'factory.json', baseFile: PLAN });

    expect({ result: await openProposalPr(workflowInput(), fake.vcs), written: fake.written(), pushed: fake.calls.filter((call) => call.startsWith('push')) }).toEqual({
      result: { status: 'opened', pullRequest: 'https://example.test/acme/widgets/pull/7' },
      written: '{\n  "schemaVersion": 1,\n  "name": "acme-widgets",\n  "workflows": {\n    "ticketToPr": {\n      "plan": {\n        "enabled": true,\n        "gate": {\n          "expiryHours": 144\n        }\n      }\n    }\n  }\n}\n',
      pushed: [`push ${WORKFLOW_BRANCH}`],
    });
  });

  it('should refuse before any push when the base copy is not the bytes the proposal was built on', async () => {
    const fake = makeMockProposalVcs({ relativeFile: 'factory.json', baseFile: PLAN.replace('acme-widgets', 'acme-gadgets') });

    await expect(openProposalPr(workflowInput(), fake.vcs)).rejects.toThrow('factory.json on the base branch is not the file this proposal was built on');
    expect(fake.calls).toEqual([`find ${WORKFLOW_BRANCH}`, `create ${WORKFLOW_BRANCH}`, 'remove', `delete ${WORKFLOW_BRANCH}`]);
  });

  it('should refuse before any push when the change would shorten the expiry', async () => {
    const longer = '{"schemaVersion":1,"name":"acme-widgets","workflows":{"ticketToPr":{"plan":{"enabled":true,"gate":{"expiryHours":160}}}}}\n';
    const fake = makeMockProposalVcs({ relativeFile: 'factory.json', baseFile: longer });

    await expect(openProposalPr(workflowInput({ baseSha256: createHash('sha256').update(longer).digest('hex') }), fake.vcs)).rejects.toThrow('refused: workflows.ticketToPr.plan.gate.expiryHours may only move towards more care');
    expect(fake.calls.some((call) => call.startsWith('push'))).toBe(false);
  });

  it('should refuse before any push when the freshly fetched base is still in its cool-down', async () => {
    const fake = makeMockProposalVcs({ relativeFile: 'factory.json', baseFile: PLAN });

    await expect(openProposalPr(workflowInput({ historyProblem: () => Promise.resolve('factory.json last changed on the base branch at 2026-12-10T00:00:00.000Z') }), fake.vcs)).rejects.toThrow('refused: factory.json last changed on the base branch at 2026-12-10T00:00:00.000Z');
    expect(fake.calls.some((call) => call.startsWith('push'))).toBe(false);
  });

  it('should refuse a value no longer than the one in effect through the fallbacks, and accept a longer one', async () => {
    const tooShort = makeMockProposalVcs({ relativeFile: 'factory.json', baseFile: PLAN });
    const longer = makeMockProposalVcs({ relativeFile: 'factory.json', baseFile: PLAN });
    const fallback = () => 120;

    await expect(openProposalPr(workflowInput({ to: 48, branch: 'factory-improve/workflow-w2-48', effectiveBefore: fallback }), tooShort.vcs)).rejects.toThrow('refused: workflows.ticketToPr.plan.gate.expiryHours is 120 on the base branch with its fallbacks, and 48 would not be longer');
    expect({ shortPushed: tooShort.calls.some((call) => call.startsWith('push')), longer: (await openProposalPr(workflowInput({ to: 168, branch: 'factory-improve/workflow-w2-168', effectiveBefore: fallback }), longer.vcs)).status }).toEqual({ shortPushed: false, longer: 'opened' });
  });

  it('should refuse before the push when another factory.json proposal reached the remote since the dry run', async () => {
    const fake = makeMockProposalVcs({ relativeFile: 'factory.json', baseFile: PLAN });

    await expect(openProposalPr(workflowInput({ beforePushProblem: () => Promise.resolve('a factory.json proposal branch is on the remote (factory-improve/1a2b3c4d)') }), fake.vcs)).rejects.toThrow('refused: a factory.json proposal branch is on the remote (factory-improve/1a2b3c4d)');
    expect(fake.calls.some((call) => call.startsWith('push'))).toBe(false);
  });

  it('should keep the opened pull request and give a warning when the worktree cannot be removed', async () => {
    const fake = makeMockProposalVcs({ relativeFile: 'factory.json', baseFile: PLAN });
    const vcs = { ...fake.vcs, remove: () => Promise.reject(new Error('worktree is locked')) };
    const result = await openProposalPr(workflowInput(), vcs);

    expect({ status: result.status, pullRequest: result.pullRequest, warned: 'cleanupWarning' in result && (result.cleanupWarning ?? '').endsWith('could not be removed (worktree is locked); remove it by hand') }).toEqual({ status: 'opened', pullRequest: 'https://example.test/acme/widgets/pull/7', warned: true });
  });

  it('should stop before the push when the last check says a ticket started', async () => {
    const fake = makeMockProposalVcs({ relativeFile: 'factory.json', baseFile: PLAN });

    await expect(openProposalPr(workflowInput({ beforePush: () => false }), fake.vcs)).rejects.toBeInstanceOf(ProposalStoppedError);
    expect(fake.calls.some((call) => call.startsWith('push'))).toBe(false);
  });
});
