/** Runs a coding agent in a prepared worktree. The agent only edits files; the gateway owns git. */
/** `plan` is a read-only planner run; it goes to the review runner. */
export const AGENT_ROLES = ['implement', 'repair', 'review', 'plan'] as const;
export type AgentRole = (typeof AGENT_ROLES)[number];

export interface AgentRequest {
  agentName: string;
  taskInstruction: string;
  workspacePath: string;
  tier: 'low' | 'high';
  /** What this run is for. A deployment may send each role to a different runner; unset means `implement`. */
  role?: AgentRole;
  /** Persona id from the workflow step. Runners ignore it unless the persona guard wraps them. */
  persona?: string;
  /** Persona tool ids, filled in by the persona guard from the registry; a runner maps them onto its own switch when it has one. */
  allowedTools?: readonly string[];
  /** Called on every chunk the agent prints, so an idle timer can tell a slow run from a hung one. */
  onOutput?: () => void;
  /** Aborted when the workflow abandons the step; a runner that owns a child process kills it. */
  signal?: AbortSignal;
  /** Keep one conversation across the first edit and its repairs. `resume: false` starts it under this id; `resume: true` continues it. A runner that cannot name its sessions ignores it. */
  session?: { id: string; resume: boolean };
  /** Ask for the agent's final text in the `ok` result; a reviewer needs it, an editing run does not. */
  captureOutput?: boolean;
}

/**
 * How an agent run ended. Expected failures come back here instead of throwing; a throw still means a bug or
 * broken infrastructure. `retryable: false` means another run cannot help, for example a missing agent binary.
 */
/** What a coding agent run used, as the agent reports it. Absent when the agent reports nothing. */
export interface AgentUsage {
  /** Which runner did the work, for the per-agent split on the Cost screen. */
  runner: string;
  /** The provider id the price list knows the model under, for example `anthropic` or `ollama`. */
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  /** Tokens written to or read from the provider's prompt cache. Counted at the plain input price, so this can overstate the bill. */
  cacheTokens: number;
  /** The agent's own cost figure in US dollars, at the list prices it knows. The real bill depends on the host contract. */
  reportedUsd?: number;
}

export type AgentRunResult =
  | { status: 'ok'; output?: string; usage?: AgentUsage }
  /** `notStarted` means the agent program itself could not be launched (missing or misconfigured), so it did no work. */
  | { status: 'failed'; reason: string; retryable: boolean; notStarted?: true }
  | { status: 'timed_out'; reason: string }
  | { status: 'policy_refused'; reason: string };

export type AgentRunnerPort = (request: AgentRequest) => Promise<AgentRunResult>;

export const AGENT_RUN_OK: AgentRunResult = { status: 'ok' };
