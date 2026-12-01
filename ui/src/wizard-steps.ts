export type StepId = 'tickets' | 'repo' | 'verify' | 'agent' | 'models' | 'pullrequests' | 'scans' | 'check';

export interface WizardStep {
  id: StepId;
  title: string;
  question: string;
  why: string;
  /** Needed before the factory can do any work. */
  required: boolean;
  keys: string[];
}

export const WIZARD_STEPS: WizardStep[] = [
  { id: 'tickets', title: 'Tickets', question: 'How will tickets reach the factory?', why: 'Your ticket system sends a signed message to the factory. The secret proves the message is really yours. A secret is never saved in a file: press How to set, run the line in your shell, then start this page again from that shell.', required: true, keys: ['WEBHOOK_SECRET', 'PORT'] },
  { id: 'repo', title: 'Repository', question: 'Which repository does it work in?', why: 'By default the factory works on its own code, so it can improve itself. To work on another project, point at a clone you already have, or give an address and it clones for you.', required: false, keys: ['REPO_PATH', 'REPO_URL', 'BASE_BRANCH'] },
  { id: 'verify', title: 'Checks', question: 'How does it prove a change is good?', why: 'After each change the factory runs your own commands, such as tests. A change that fails them is not delivered.', required: false, keys: ['VERIFY_COMMANDS', 'VERIFY_TIMEOUT_MS', 'MAX_ATTEMPTS'] },
  { id: 'agent', title: 'Agent', question: 'Which agent writes the code?', why: 'The agent is the program that edits files. Pick the one installed on this computer.', required: true, keys: ['AGENT_RUNNER', 'AGENT_RUNNER_SCRIPT_DIR', 'AGENT_TIMEOUT_MS'] },
  { id: 'models', title: 'Models', question: 'Which model helps it decide?', why: 'Models route and review tickets. You can skip this; the factory then uses simple keyword rules.', required: false, keys: ['DECISION_PROVIDER', 'MODEL_LOW_PROVIDER', 'MODEL_LOW_URL', 'MODEL_LOW_MODEL', 'MODEL_HIGH_PROVIDER', 'MODEL_HIGH_URL', 'MODEL_HIGH_MODEL'] },
  { id: 'pullrequests', title: 'Pull requests', question: 'Where do pull requests go?', why: 'Choose your code host so the factory can open a pull request. You can skip this and review the branch by hand.', required: false, keys: ['VCS_PROVIDER', 'VCS_TOKEN', 'VCS_ORG_URL', 'VCS_PROJECT', 'VCS_REPOSITORY'] },
  { id: 'scans', title: 'Scans', question: 'Should it look for gaps by itself?', why: 'A scan runs a tool you choose (for example a mutation test run) on a schedule and turns each gap into a ticket. It is off until you turn it on, and it only drafts tickets until you turn off the dry run.', required: false, keys: ['SCAN_ENABLED', 'SCAN_ADAPTERS', 'SCAN_COMMAND', 'SCAN_COMMAND_DIMENSION', 'SCAN_SCHEDULE', 'SCAN_DRY_RUN', 'SCAN_TICKET_PROJECT'] },
  { id: 'check', title: 'Final check', question: 'Is everything ready?', why: 'The check runs every rule the factory enforces at start-up and gives a fix for each problem.', required: true, keys: [] },
];

const AZURE_ONLY = ['VCS_ORG_URL', 'VCS_PROJECT', 'VCS_REPOSITORY'];

/**
 * The settings shown for a step. Fields that only matter for one choice appear once that choice is made,
 * so a person never sees a box that does not apply to them.
 */
export function keysForStep(step: WizardStep, valueOf: (key: string) => string | undefined): string[] {
  if (step.id === 'agent') return step.keys.filter((key) => key !== 'AGENT_RUNNER_SCRIPT_DIR' || valueOf('AGENT_RUNNER') === 'scripted');
  if (step.id === 'scans') return valueOf('SCAN_ENABLED') === 'true' ? step.keys : ['SCAN_ENABLED'];
  if (step.id === 'pullrequests') return step.keys.filter((key) => !AZURE_ONLY.includes(key) || valueOf('VCS_PROVIDER') === 'azure_devops');
  return step.keys;
}

export type StepState = 'done' | 'todo' | 'optional' | 'final';

/** A required step is done when its first setting that has no default is set; optional steps never block. */
export function stepState(step: WizardStep, isSet: (key: string) => boolean): StepState {
  if (step.id === 'check') return 'final';
  const anySet = step.keys.some((key) => isSet(key));
  if (step.id === 'repo') return isSet('REPO_PATH') || isSet('REPO_URL') ? 'done' : 'todo';
  if (step.id === 'agent') return isSet('AGENT_RUNNER') ? 'done' : 'todo';
  if (step.id === 'tickets') return isSet('WEBHOOK_SECRET') ? 'done' : 'todo';
  return anySet ? 'done' : 'optional';
}

export function nextStepIndex(current: number): number {
  return Math.min(current + 1, WIZARD_STEPS.length - 1);
}

export function previousStepIndex(current: number): number {
  return Math.max(current - 1, 0);
}
