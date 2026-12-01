# 0012. Personas as files, enforced in code

- **Status:** accepted
- **Date:** 2026-10-22

## Context

Agent roles live in prompt strings inside `pipeline.ts` and `engine.ts`. A prompt that says "do not touch infra" is a request, not a control. Projects also need to tune roles without forking the gateway.

## Decision

Each role is a persona file: job, tone, tier, allowed tools, file policy (allow and deny globs), inputs, output schema id and prompt. Files are checked with `personaSchema` at startup. The runner enforces tools, file paths and output schema in code. A project may add an override directory; a file with the same id replaces the default, and the registry reports which one is in use. Seven defaults ship: triager, implementer, reviewer, diagnostician, router, risk-scorer, ticket-writer.

## Consequences

- Rules hold even when a model ignores its prompt.
- Roles can be reviewed as files in a pull request.
- External coding CLIs edit files themselves, so file policy needs a check after the run as well as before.

## Where it lives in code

- `src/ports/persona.ts` (types only). See [personas.md](../architecture/personas.md).

## Open questions

1. May a project override widen tools or file access, or only narrow them?
2. Where does the override directory live in a project repo?
