import { CLI } from '../cli/types';
import type { FactoryDefinition } from './schema';

/** The plan stage as `factory.json` switches it on; absent means off. */
export interface PlanStageSettings {
  /** Planner runs per round, 1 to 3. */
  maxAttempts: number;
  /** How many times a person may ask for changes, 0 to 2. */
  maxRevisions: number;
  /** Hours until the plan gate expires; unset falls back to GATE_EXPIRY_HOURS. */
  expiryHours?: number;
}

/** Only `enabled: true` switches the stage on, so no section and `enabled: false` both leave every run as before. */
export function planStageFrom(definition: Pick<FactoryDefinition, 'workflows'>): PlanStageSettings | undefined {
  const plan = definition.workflows?.ticketToPr?.plan;
  if (plan?.enabled !== true) return undefined;
  const expiryHours = plan.gate?.expiryHours;
  return { maxAttempts: plan.maxAttempts ?? 1, maxRevisions: plan.maxRevisions ?? 1, ...(expiryHours === undefined ? {} : { expiryHours }) };
}

/** Makes the token once, keeps it in a file only the owner can read, and reads it back in every later shell. */
const TOKEN_FIX = 'mkdir -p ~/.config/ai-software-factory && { [ -s ~/.config/ai-software-factory/gate_approve_token ] || (umask 077 && openssl rand -hex 32 > ~/.config/ai-software-factory/gate_approve_token); } && export GATE_APPROVE_TOKEN="$(cat ~/.config/ai-software-factory/gate_approve_token)"   # in the shell that starts the gateway; a person approving a plan sends the same value';

/**
 * A plan gate no one can approve, or a confirmed plan whose resume a restart could lose, must not start. Without
 * GATE_APPROVE_TOKEN the gate router has no routes; without the job ledger a queued resume does not survive a restart.
 */
export function planStageStartupProblems(config: { GATE_APPROVE_TOKEN?: string | undefined; JOB_LEDGER_ENABLED: boolean }, plan: PlanStageSettings | undefined): string[] {
  if (plan === undefined) return [];
  const problems: string[] = [];
  if (config.GATE_APPROVE_TOKEN === undefined) problems.push(`workflows.ticketToPr.plan.enabled is true in factory.json, but GATE_APPROVE_TOKEN is not set, so no one could approve a plan. Fix: ${TOKEN_FIX}`);
  if (!config.JOB_LEDGER_ENABLED) problems.push(`workflows.ticketToPr.plan.enabled is true in factory.json, but JOB_LEDGER_ENABLED is not true, so a confirmed plan could be lost in a restart. Fix: ${CLI} config set JOB_LEDGER_ENABLED=true`);
  return problems;
}
