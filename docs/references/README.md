# References and ideas catalog

Outside articles we read, with the ideas we took from them. Each entry lists the source, what we read, and the ideas checked against our code. An idea here is not a decision: decisions go in `docs/decisions/`.

## AI SRE: what is it, how could it change on-call, and does it work?

- Source: https://newsletter.pragmaticengineer.com/p/ai-sre (Gergely Orosz and Jessica Salmon, The Pragmatic Engineer, October 2026).
- In short: AI incident helpers mostly speed up investigation. The useful patterns are a context layer the system gives the agent, several investigators in parallel, an independent verifier against self-confirmation, memory of past incidents, evals and backtesting, quiet-by-default chat updates, and staged autonomy (suggest, then fix, then merge).

Ideas for the factory, checked against the code on 28 October 2026:

| # | Idea | Today | Change |
|---|---|---|---|
| 1 | Resources the factory gives each agent, not chosen by the model | The first prompt holds only the ticket and lessons (`initialPrompt` in `src/workflows/ticket-to-pr.ts`). A persona's `inputs` list is read from its file and used nowhere. The doc index (`RETRIEVAL_DOCS_DIR`) feeds only the defect workflow. | A resource pack per persona, picked by its `inputs`: listed files (AGENTS.md, the ADR index, the glossary) plus the best-matching doc sections for the ticket, each cited by path and line, size-capped. |
| 2 | Independent verifier | Reviewers in `REVIEW_PANEL` all read the same diff. | A verifier persona that must try to break an approval with a concrete failing case, ideally on another model. |
| 3 | Evals and backtesting | Golden replay checks outcomes, not review quality. | Finish the review catch-rate check, then replay real past held tickets. |
| 4 | Memory used everywhere | Lessons go into the first prompt only. | Also give lessons to the repair and review prompts; score which lessons helped. |
| 5 | Triage buckets | Triage routes `low`, `high` or `skip`. | Add "now / can wait / noise" for defect signals, with the reason logged. |
| 6 | Quiet by default | Notices post on every outcome. | Post only when a run is held, a question waits, or "fixed" has no passing check behind it. |
| 7 | Every claim has evidence | Verify and review must pass; ADR 0108 pins the pushed diff. | The pull request links the exact check output that passed. |
| 8 | Cache hit rate | Agent runs record cache tokens. | Show cache hit rate per runner on the Cost screen. |
| 9 | Several investigators for a defect | The defect workflow runs one diagnosis. | Several read-only hypothesis runs in parallel, inside the spending limit, then the verifier picks. |
| 10 | Steering a running ticket | A run can be stopped; a pull request can be answered. | A steer message added to the next repair prompt. |

A second, independent list of 30 asks was written by a helper given only the article (no knowledge of this project). Its ideas that are new to the table above: a never-silence-without-a-safety-net rule, context freshness checks, fan-out limits, memory quarantine for bad lessons, scripts before model judgement for known steps, a rollback plan before any fix, and a bot-down drill.
