import path from 'node:path';
import { ticketSlug } from '../../lib/ticket-slug';

/** Every agent gets its own worktree under .scion/agents, which is also where the scion runner expects them. */
export function workspacePathFor(repoPath: string, ticketId: string): string {
  return path.join(path.resolve(repoPath), '.scion', 'agents', ticketSlug(ticketId));
}
