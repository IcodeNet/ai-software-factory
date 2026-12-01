# Triage a quarantined branch

A `quarantine/<ticket>` branch means the factory gave up. Either verification failed 3 times, or one failure was classified `unfixable`. The branch holds the agent's last state, committed as `wip(<ticket>): quarantined after N attempt(s)`. No PR was opened.

## Find out why

1. Search the logs for the ticket id. Look for:
   - `verification failed` with `tier`: the error class on each attempt.
   - `review gate rejected the change`: tests passed, but the diff did not meet the criteria.
   - `ticket quarantined for human review` with `reason`: the final reason.
2. Check out the branch.
   ```sh
   git fetch origin quarantine/<ticket>
   git switch -c fix/<ticket> origin/quarantine/<ticket>
   git diff origin/main...HEAD
   ```
3. Run the same checks the factory ran (default `npm test`, then `npm run build`).

## Decide

| Finding | Action |
| --- | --- |
| Close to done; a small fix is needed | Fix it on `fix/<ticket>`, open a PR by hand, delete the quarantine branch. |
| Wrong approach | Delete the branch. Improve the ticket's acceptance criteria. Resend the webhook. |
| `unfixable`: missing secret, permissions, network | Fix the environment first, then resend the webhook. |
| The ticket was never code | Close the ticket. Note it so the triage rules can improve. |

## Clean up

```sh
git push origin --delete quarantine/<ticket>
```

If you fixed it by hand, think about adding a lesson so the next run avoids the same trap. There is no command for that yet. Lessons are written only by healed runs.
