# 0020. Persona rules enforced in code; projects may only narrow

- **Status:** accepted
- **Date:** 2026-10-22

## Context

ADR 0012 made personas files that code enforces. It left two questions open: may a project widen a persona, and what happens to a bad file? A persona's `allowedTools` and `filePolicy` are the only things between a model and the repository. If a project file could widen them, then anyone who can write a file in the target repo could grant an agent more power. Prompt text alone cannot hold that line.

## Decision

- **Seven defaults shipped in `personas/`:** triager, planner, coder, tester, fixer, reviewer, release-writer. Each file is front matter plus a body; the body is the prompt. The default set changes from ADR 0012's list. The defect, routing and risk roles will come with the workflows that need them. ADR 0072 adds an eighth, `code-reviewer`.
- **Strict load.** `src/personas/loader.ts` parses each file and checks it with `personaSchema` from `src/ports/persona.ts`. Then it checks a few more rules. Unknown keys are refused. Every tool must be in `KNOWN_TOOLS`. `outputSchemaRef` must name a schema in `output-schemas.ts`. The file name must match the id. `write-file` needs at least one allow glob. Any failure throws `PersonaLoadError`, and startup stops.
- **Narrow only.** A project directory may hold files whose id matches a default. A project file may drop tools, remove allow globs or add deny globs. It may not add a tool, drop a default deny glob, use a negated allow glob, raise `low` to `high`, or change the output schema. A project file with a new id is refused. Each project allow glob must sit inside a default allow glob.
- **Both policies at run time.** The glob subset check at load time is only a guard; glob containment cannot be proved in general. At run time, `checkFile` tests a path against the default policy and the project policy, and both must allow it. So even a glob the load check misses cannot widen access.
- **Paths.** Absolute paths, drive letters, NUL bytes and `..` that leave the worktree are refused before any glob runs. Deny always wins over allow.
- **Guard.** `createPersonaGuard` refuses a tool call before it runs. It checks output against the named zod schema and rejects it, never repairs it. It also checks the list of changed files after a coding CLI has edited files itself.

## Consequences

- A project cannot give an agent more than the gateway's defaults. To widen a persona, change the default in this repo by pull request, where review sees it.
- A project that needs a truly new role must also add it here. That is slower, and it is the point.
- Some narrowings are refused: for example, an allow glob such as `src/**/*.test.ts` under a default `src/**` passes, but brace or extglob patterns may be judged wider than they are. The fix is to write the glob more plainly.
- The front-matter reader handles only the small subset the persona files use, so no YAML library was added. A file using other YAML features fails to load, loudly.
- Wired since: the persona id travels in the agent request and a guard wraps the runners when `PERSONAS_DIR` is set. See [ADR 0041](0041-persona-id-in-agent-request.md).

## Where it lives in code

- `personas/*.md`
- `src/personas/loader.ts`, `src/personas/policy.ts`, `src/personas/guard.ts`, `src/personas/output-schemas.ts`, `src/personas/front-matter.ts`
