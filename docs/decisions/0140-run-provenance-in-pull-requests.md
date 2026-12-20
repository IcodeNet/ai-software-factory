# 0140. A provenance section in every pull request body

- **Status:** accepted
- **Date:** 2026-12-20

## Context

A reviewer who opens a factory pull request cannot tell from the body which agent and model made it, which run, or which commits it sits between. Supply-chain practice (build provenance, for example SLSA) asks for that record. Signed attestations need repository and workflow changes and are a later step. A plain-text block needs neither.

## Decision

1. **One section, `## Provenance`,** added at the end of every body the factory builds: the built-in body (`pullRequestBody`), a company template, and the shipped `pr-templates/standard.md`. Template text is not changed.
2. **Fields:** agent, model, run id, ticket, base commit, head commit, configuration version, start and end time in UTC.
3. **Only recorded data.** The agent and model come from the coding agent's usage report for its implement or repair run. The run id comes from the workflow engine. The commits come from `GitWorkspace.commitIds` (the merge base with the base branch, and HEAD). The configuration version is the loaded factory definition name. A missing value prints `not recorded`.
4. **Safe values.** Each text field has an allow-list: ids hold only letters, digits and `. _ : / -`, and agent and model names may add spaces, `+`, `,` and round brackets. A commit id must be a full id and a time a valid ISO 8601 date. Anything else prints as `not recorded`: a `@` mention, a Markdown link or image, a link, a `..` path step, a hidden or control character, a line or paragraph separator, a comment end, a value the redactor would change, or a path (absolute, home, drive or file link). Values are cut at 200 characters before these checks run, so a cut cannot split a token.
5. **Machine-readable.** The same fields appear as `key: value` lines in an HTML comment that starts `factory-provenance v1`. `parseProvenanceBlock` reads them back, taking the last such block in the body because the real one is always appended last.

## Consequences

- Pull request bodies grow by about a dozen lines.
- The block is plain text and can be edited, so it is not proof. A signed attestation later can reuse the same fields.
- `StepContext` gains `runId`. `Workspace.commitIds` is optional, so a workspace without it reads `not recorded` for the commits.

## Where it lives in code

- `src/pr-templates/provenance.ts`: `renderProvenanceBlock`, `parseProvenanceBlock`.
- `src/workflows/ticket-to-pr.ts`: `pullRequestBody`, `runProvenance`.
- `src/vcs/git-workspace.ts`: `commitIds`.
