import { parseDiffPaths } from '../lib/diff-paths';

export const RISK_TIERS = ['low', 'medium', 'high'] as const;
export type RiskTier = (typeof RISK_TIERS)[number];

/** Cut-offs for the blast radius. Each is the count above which the tier rises. */
export const BLAST_LIMITS = {
  medium: { files: 5, lines: 150, areas: 2 },
  high: { files: 15, lines: 600, areas: 3 },
} as const;

export interface ChangeRiskInput {
  diff: string;
  /** Path prefixes a change must not touch without a person looking, such as `infra/`. */
  protectedPrefixes: readonly string[];
  attempts: number;
  maxAttempts: number;
  /** Two verify failures in a row looked the same. */
  repeatedFailure: boolean;
}

export interface BlastRadius {
  files: number;
  lines: number;
  areas: number;
  protectedPathTouched: boolean;
  buildFileTouched: boolean;
  testDeleted: boolean;
  sourceWithoutTests: boolean;
  tier: RiskTier;
}

export interface VerificationComplexity {
  attempts: number;
  repeatedFailure: boolean;
  noTestsForSource: boolean;
  tier: RiskTier;
}

export interface ChangeRisk {
  blast: BlastRadius;
  complexity: VerificationComplexity;
  tier: RiskTier;
  /** Plain reasons behind a medium or high tier, for the PR body. */
  reasons: string[];
}

const TEST_FILE = /(^|\/)(test|tests|__tests__)\/|\.(test|spec)\.[a-z]+$/;
const SOURCE_FILE = /\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|cs|rb|php|kt|swift)$/;
const BUILD_FILE = /(^|\/)(package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|Dockerfile[^/]*|docker-compose[^/]*)$|^(\.github|pipelines)\//;

interface FileChange {
  /** The new path, or the only path of an add or delete. */
  path: string;
  /** Every path the section names, so a rename out of a folder counts against both. */
  paths: readonly string[];
  added: number;
  removed: number;
  deleted: boolean;
}

/** Stands in for a file whose name could not be read; it counts as protected, so an odd name cannot lower the risk. */
const UNREADABLE_PATH = '(unreadable path)';

/** Splits a unified diff into one entry per file, reading its paths, the +/- line counts and the deleted marker. */
function parseDiff(diff: string): FileChange[] {
  const blocks = diff.split(/^(?=diff --git )/m).filter((block) => block.startsWith('diff --git '));
  return blocks.flatMap((block) => {
    const read = parseDiffPaths(block);
    const paths = read.ok ? read.paths : [];
    const path = read.ok ? paths.at(-1) : UNREADABLE_PATH;
    if (path === undefined) return [];
    const lines = block.split('\n');
    const added = lines.filter((line) => line.startsWith('+') && !line.startsWith('+++')).length;
    const removed = lines.filter((line) => line.startsWith('-') && !line.startsWith('---')).length;
    return [{ path, paths, added, removed, deleted: /^deleted file mode /m.test(block) }];
  });
}

const rank = (tier: RiskTier): number => RISK_TIERS.indexOf(tier);
const higher = (a: RiskTier, b: RiskTier): RiskTier => (rank(a) >= rank(b) ? a : b);

function areaOf(file: string): string {
  const slash = file.indexOf('/');
  return slash === -1 ? '.' : file.slice(0, slash);
}

function blastTier(blast: Omit<BlastRadius, 'tier'>): RiskTier {
  const anyFlag = blast.protectedPathTouched || blast.buildFileTouched || blast.testDeleted || blast.sourceWithoutTests;
  const { high, medium } = BLAST_LIMITS;
  if (anyFlag || blast.files > high.files || blast.lines > high.lines || blast.areas > high.areas) return 'high';
  if (blast.files > medium.files || blast.lines > medium.lines || blast.areas > medium.areas) return 'medium';
  return 'low';
}

function complexityTier(complexity: Omit<VerificationComplexity, 'tier'>, maxAttempts: number): RiskTier {
  if (complexity.attempts >= maxAttempts || complexity.repeatedFailure || complexity.noTestsForSource) return 'high';
  return complexity.attempts > 1 ? 'medium' : 'low';
}

function reasonsFor(blast: BlastRadius, complexity: VerificationComplexity, maxAttempts: number): string[] {
  const reasons: string[] = [];
  if (blast.protectedPathTouched) reasons.push('touches a protected path');
  if (blast.buildFileTouched) reasons.push('changes a build, dependency or CI file');
  if (blast.testDeleted) reasons.push('deletes a test file');
  if (blast.sourceWithoutTests) reasons.push('changes source code but no test file');
  if (blast.tier !== 'low' && !reasons.length) reasons.push(`is large (${blast.files} files, ${blast.lines} lines, ${blast.areas} areas)`);
  if (complexity.attempts >= maxAttempts) reasons.push(`used all ${maxAttempts} verification attempts`);
  else if (complexity.attempts > 1) reasons.push(`needed ${complexity.attempts} verification attempts`);
  if (complexity.repeatedFailure) reasons.push('failed verification the same way twice in a row');
  return reasons;
}

/**
 * Measures a finished change from its real diff and verify history, with fixed rules and no model. The tier is the
 * higher of the blast radius (what could break) and the verification complexity (how hard it was to prove). A change
 * that touches no source code is not marked for lacking tests.
 */
export function measureChangeRisk(input: ChangeRiskInput): ChangeRisk {
  const changes = parseDiff(input.diff);
  const sourceChanged = changes.some((change) => SOURCE_FILE.test(change.path) && !TEST_FILE.test(change.path));
  const testChanged = changes.some((change) => TEST_FILE.test(change.path));
  const noTests = sourceChanged && !testChanged;
  const blastBase = {
    files: changes.length,
    lines: changes.reduce((sum, change) => sum + change.added + change.removed, 0),
    areas: new Set(changes.map((change) => areaOf(change.path))).size,
    protectedPathTouched: changes.some((change) => (change.path === UNREADABLE_PATH && input.protectedPrefixes.length > 0) || change.paths.some((file) => input.protectedPrefixes.some((prefix) => file.startsWith(prefix)))),
    buildFileTouched: changes.some((change) => BUILD_FILE.test(change.path)),
    testDeleted: changes.some((change) => change.deleted && TEST_FILE.test(change.path)),
    sourceWithoutTests: noTests,
  };
  const blast: BlastRadius = { ...blastBase, tier: blastTier(blastBase) };
  const complexityBase = { attempts: input.attempts, repeatedFailure: input.repeatedFailure, noTestsForSource: noTests };
  const complexity: VerificationComplexity = { ...complexityBase, tier: complexityTier(complexityBase, input.maxAttempts) };
  const tier = higher(blast.tier, complexity.tier);
  return { blast, complexity, tier, reasons: tier === 'low' ? [] : reasonsFor(blast, complexity, input.maxAttempts) };
}

/** One short block for a PR body. */
export function changeRiskNote(risk: ChangeRisk): string {
  const { blast, complexity } = risk;
  const lines = [
    `Change risk: ${risk.tier.toUpperCase()}`,
    `- Blast radius (${blast.tier}): ${blast.files} file(s), ${blast.lines} changed line(s), ${blast.areas} area(s)`,
    `- Verification complexity (${complexity.tier}): ${complexity.attempts} attempt(s)`,
  ];
  if (risk.reasons.length > 0) lines.push(`- Why: ${risk.reasons.join('; ')}`);
  return lines.join('\n');
}
