import path from 'node:path';
import { parseAeepDispatch, type AeepReceiptLedger, type Dispatch } from './aeep-receipt';
import type { GitWorkspace } from '../vcs/git-workspace';

/** Trusted, current authority for this exact job and commit. An AEEP fence
 * observation alone is not permission to publish an arbitrary commit. */
export interface AeepPublicationAuthority {
  permits(dispatch: Dispatch, jobId: string, headSha: string, signal?: AbortSignal): Promise<boolean>;
}

/** Isolated publication boundary; never called by the existing queue or HTTP router.
 * No merge or PR opening. An occupied/uncertain result needs read-only reconciliation. */
export class AeepPublication {
  private readonly scope: Readonly<{ repository: string; workspacePath: string }>;
  constructor(private readonly ledger: Pick<AeepReceiptLedger, 'lookupAeepDispatch'>,
    private readonly workspace: Pick<GitWorkspace, 'publishAeepCreateOnly'>,
    private readonly authority: AeepPublicationAuthority, scope: Readonly<{ repository: string; workspacePath: string }>) {
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(scope.repository) || !path.isAbsolute(scope.workspacePath))
      throw new Error('Invalid publication workspace scope');
    this.scope = Object.freeze({ ...scope });
  }
  async publish(input: unknown, jobId: string, headSha: string, signal?: AbortSignal) {
    try {
      const request = parseAeepDispatch(input);
      if (signal?.aborted || request.order.repository !== this.scope.repository || typeof jobId !== 'string' || !jobId.trim() || jobId.length > 256 ||
          !/^[a-f0-9]{40}$/.test(headSha)) return 'denied' as const;
      const bound = () => {
        const receipt = this.ledger.lookupAeepDispatch(request.key);
        return receipt?.state === 'quarantined' && receipt.jobId === jobId &&
          receipt.dispatchKey === request.key && receipt.payloadSha256 === request.payloadSha256;
      };
      const permits = async () => {
        if (signal?.aborted || !bound()) return false;
        return await this.authority.permits(request, jobId, headSha, signal) === true && !signal?.aborted && bound();
      };
      if (!bound()) return 'denied' as const;
      return await this.workspace.publishAeepCreateOnly(this.scope.workspacePath, request.key, request.order.baseSha, headSha, permits, signal);
    } catch { return 'uncertain' as const; }
  }
}
