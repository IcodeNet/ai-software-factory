# Soul

```text
┌────────────────────────────────────────────────────────────────────────┐
 │ [1. INGESTION]                                                         │
 │ Jira / ADO Webhook ──► Azure Container Apps (Node.js Gateway)          │
 └───────────────────────────────────┬────────────────────────────────────┘
                                     │
                                     ▼
 ┌────────────────────────────────────────────────────────────────────────┐
 │ [2. SEMANTIC FIREWALL]                                                 │
 │ Component: [Jev SystemOne]                                             │
 │ • Evaluates Ticket State via Noul & Choice questions                   │
 │ • Skip invalid / Non-code tasks ──► [Terminate early, 0 code tokens]   │
 └───────────────────────────────────┬────────────────────────────────────┘
                                     │ (Proceed)
                                     ▼
 ┌────────────────────────────────────────────────────────────────────────┐
 │ [3. EPISODIC RECALL]                                                   │
 │ Component: [SQLite FTS5 BM25 Engine]                                   │
 │ • Query past failures & patches matching ticket keywords               │
 │ • Injects top 2 "Lessons Learned" constraints into the prompt          │
 └───────────────────────────────────┬────────────────────────────────────┘
                                     │
                                     ▼
 ┌────────────────────────────────────────────────────────────────────────┐
 │ [4. WORKSPACE ISOLATION]                                               │
 │ Component: [Scion Hub + Docker Runner]                                 │
 │ • Creates isolated Git worktree: .scion/agents/${ticketId}             │
 │ • Injects surgical AST context via [Tree-sitter / Repomix]             │
 └───────────────────────────────────┬────────────────────────────────────┘
                                     │
                                     ▼
 ┌────────────────────────────────────────────────────────────────────────┐
 │ [5. CODE SYNTHESIS]                                                    │
 │ Components: [Serverless Hermes] (Low-complexity / Boilerplate)         │
 │          OR [Claude 3.5 Sonnet / Codex] (Complex logic)                │
 └───────────────────────────────────┬────────────────────────────────────┘
                                     │
                                     ▼
 ┌────────────────────────────────────────────────────────────────────────┐
 │ [6. DETERMINISTIC VERIFICATION]                                        │
 │ Component: Local Test Harness (vitest / tsc / dotnet test)             │
 └──────────────┬──────────────────────────────────────────┬──────────────┘
                │ [FAIL]                                   │ [PASS]
                ▼                                          ▼
 ┌───────────────────────────────┐        ┌───────────────────────────────┐
 │ [7. HEALING & REPAIR LOOP]    │        │ [8. ACCEPTANCE REVIEW GATE]   │
 │ Component: [Jev SystemOne]    │        │ Component: [Jev SystemOne]    │
 │ • Classifies error snippet    │        │ • Evaluates git diff vs.      │
 │ • Routes to:                  │        │   acceptance criteria         │
 │   - [Hermes] (Syntax/Lint)    │        └───────┬───────────────┬───────┘
 │   - [Claude] (Logic/State)    │                │ [PASS]        │ [REJECT]
 │ • Retries execution (N <= 3)  │                │               │
 └──────────────┬────────────────┘                │               ▼
                │                                 │      Back to [Step 5]
                ▼                                 │      Refinement Prompt
         Loop to [Step 6]                         │
                │                                 │
                ▼ (If N > 3)                      │
     Quarantine branch for human                  │
                                                  ▼
 ┌────────────────────────────────────────────────────────────────────────┐
 │ [9. DISTILLATION & AUDIT] (If healed during run)                       │
 │ Component: [Hermes] ──► Summarizes rule ──► Writes to [SQLite FTS5]    │
 └───────────────────────────────────┬────────────────────────────────────┘
                                     │
                                     ▼
 ┌────────────────────────────────────────────────────────────────────────┐
 │ [10. VCS DISPATCH]                                                     │
 │ Components: [gh CLI] / [az repos CLI]                                  │
 │ • Creates verified Pull Request with test run summary & Jev score      │
 └────────────────────────────────────────────────────────────────────────┘
```
