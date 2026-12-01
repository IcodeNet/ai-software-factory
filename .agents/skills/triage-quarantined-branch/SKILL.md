---
name: triage-quarantined-branch
description: Use when a ticket ended on a quarantine/<ticket> branch and someone must decide whether to fix, retry or drop it.
---

# Triage a quarantined branch

`processTicket` (`src/gateway/pipeline.ts`) pushes to `quarantine/<ticket>` when verification failed 3 times or a failure was classed `unfixable`. The last commit is `wip(<ticket>): quarantined after N attempt(s)`. No PR exists. The full runbook is [docs/runbooks/quarantined-branch-triage.md](../../../docs/runbooks/quarantined-branch-triage.md).

## Steps

1. Find the reason in the gateway logs for the ticket id. The messages, in order:
   - `verification attempt` (one per attempt)
   - `verification failed` with `tier` (`low_fix`, `high_fix` or `unfixable`)
   - `review gate rejected the change` (tests passed, criteria not met)
   - `ticket quarantined for human review` with `reason`
2. Check out the branch.
   ```sh
   git fetch origin quarantine/<ticket>
   git switch -c fix/<ticket> origin/quarantine/<ticket>
   git log -1 --format=%s
   git diff --stat origin/main...HEAD
   ```
3. Run the same checks the factory ran: the target repo's `VERIFY_COMMANDS` (default `npm test`, then `npm run build`).
4. Decide, using the table in the runbook: fix by hand and open a PR, improve the ticket and resend the webhook, fix the environment, or close the ticket.
5. Clean up.
   ```sh
   git push origin --delete quarantine/<ticket>
   ```

## Practise offline

`npm run sample:ticket` shows a healed run. To see a quarantine, copy `scripts/sample-ticket.ts` to a scratch folder, delete the `writeFiles(path.join(scriptDir, '2'), ...)` line so every attempt stays wrong, and run it with `npx tsx`. It prints `"status":"quarantined"` and the temp folder holds `origin.git` with `quarantine/sample-1`.

## Pitfalls

- Resending the webhook reruns `worktree add -B` and pushes with `--force-with-lease` to `ai-factory/<ticket>`. If you opened a PR from that branch name, the rerun can overwrite it. Use `fix/<ticket>` for hand fixes.
- `unfixable` means permissions, disk, network or a missing secret. Fix that first; a retry will fail the same way.
- Lessons are written only by healed runs. There is no command to add one by hand.
