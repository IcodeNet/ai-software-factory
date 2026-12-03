const MAX_PARTS = 5;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/** A ticket outcome that delivered something; a ticket sent straight to the pipeline returns this without a dispatch wrapper. */
function deliveredLine(outcome: Record<string, unknown>): string | undefined {
  const pullRequest = text(outcome.pullRequest);
  const branch = text(outcome.branch);
  if (outcome.status === 'pr_created' && pullRequest !== undefined) return `pull request ${pullRequest}`;
  if (outcome.status === 'branch_pushed' && branch !== undefined) return `branch ${branch} pushed (no pull request provider)`;
  if (outcome.status === 'no_changes') return 'no changes were needed';
  return undefined;
}

/** One finished run as one plain line, or nothing when the run produced nothing a person could follow. */
function lineFor(run: unknown): string | undefined {
  if (!isRecord(run)) return undefined;
  const status = text(run.status);
  const outputs = isRecord(run.outputs) ? run.outputs : {};
  if (status === 'completed') return isRecord(outputs.dispatch) ? deliveredLine(outputs.dispatch) : undefined;
  const delivered = deliveredLine(run);
  if (delivered !== undefined) return delivered;
  if (status === 'quarantined' || status === 'blocked') {
    const fault = isRecord(run.fault) ? text(run.fault.code) : undefined;
    const reason = text(run.reason)?.split('\n')[0];
    const kept = text(run.preserved) ?? text(run.branch);
    const parts = [`held${fault === undefined ? '' : ` (${fault})`}`, reason, kept === undefined ? undefined : `kept on ${kept}`];
    return parts.filter((part): part is string => part !== undefined).join(': ').replace(': kept on', '; kept on');
  }
  return undefined;
}

const CHANGE_LINE = /^(pull request \S|branch \S+ pushed)/;

/** True when a stored result line names a pull request or a pushed branch; "no changes" and holds are not a change. */
export function deliversChange(result: string | undefined): boolean {
  return result !== undefined && result.split(' | ').some((part) => CHANGE_LINE.test(part));
}

/** The one definition of delivered, for the Dashboard and the metrics summary: done, with a pull request or a pushed branch. */
export function isDeliveredJob(job: { state: string; result?: string | undefined }): boolean {
  return job.state === 'done' && deliversChange(job.result);
}

/** What to store in the ledger for a finished job. A dispatch outcome holds its runs in `results`. */
export function resultOf(outcome: unknown): string | undefined {
  const runs = isRecord(outcome) && Array.isArray(outcome.results) ? outcome.results : [outcome];
  const lines = runs.map(lineFor).filter((line): line is string => line !== undefined).slice(0, MAX_PARTS);
  return lines.length === 0 ? undefined : lines.join(' | ');
}
