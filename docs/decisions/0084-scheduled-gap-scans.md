# 0084. Scheduled gap scans create tickets the factory can work

- **Status:** accepted
- **Date:** 2026-10-24

## Context

The factory only works on tickets people send it. The team also wants it to look for gaps on its own: a mutation test run that shows tests which do not catch changes (for example Stryker), a security check, a design check (SOLID rules, house standards). Each gap should become a ticket. The factory then takes the ticket to a pull request like any other.

This must be safe to leave running overnight: it must not flood the tracker, must not repeat itself, must not run a tool the team did not choose, and must do nothing until a person turns it on.

## Decision

**A scanner is a small port.** `src/ports/scanner.ts` defines `ScannerPort`: an `id`, a `dimension` (`testing`, `security`, `design`, or `other`), and `scan(repoPath, signal)` that returns findings. A finding has a stable `fingerprint` (the same gap gives the same text every run), a `title`, a plain `body`, a `severity` (`low`, `medium`, `high`), and the file it concerns. Scanners never write to the repository or the tracker.

**Scanners are chosen by name, from a registry.** `SCAN_ADAPTERS` is a list of ids (`stryker`, `command`). Unknown ids fail at start-up. `command` runs a command the team wrote in `SCAN_COMMAND` and reads one JSON line per finding from its output, so any tool can be added without new code. Defaults: none.

**A schedule runs scans.** `SCAN_SCHEDULE` is a list of dimension and interval pairs, such as `testing=weekly`. Intervals are `daily`, `weekly` or `monthly`. A run time is remembered in the existing SQLite file (`scan_runs`), so a restart does not run a scan twice and a missed run is not made up in a burst. `factory scan run --dimension testing` runs one by hand.

**Findings become tickets through what exists.** A finding is hashed into the dedupe store (`src/dedupe`), so a gap already ticketed is not ticketed again. New findings are sent to the configured `TICKET_ADAPTER` as drafts. A cap, `SCAN_MAX_TICKETS_PER_RUN` (default 3), stops a noisy scanner flooding the tracker; the rest are kept and shown, not lost. Findings below `SCAN_MIN_SEVERITY` are listed but not ticketed.

**Defaults are off and safe.** `SCAN_ENABLED` is false. With it off, no scanner runs, no ticket is made and the page says how to turn it on. With `SCAN_DRY_RUN` true (the default when first enabled) findings are written to the report and the ticket drafts are shown, but nothing is sent to the tracker.

**Config and view.** Every `SCAN_*` setting appears in `config set`, `config show`, the Setup page (a "Scans" section) and the Doctor (unknown adapter, missing command, no ticket adapter). The Dashboard gains a Scans panel: last run per dimension, findings, tickets made, tickets held back by the cap.

**The agent that works the ticket is the existing one.** A scan ticket has the same shape as any other, so `ticket-to-pr` handles it. Scan tickets carry the label `factory-scan` and the scanner id, so a person can tell them apart.

## Consequences

- A team can add a scanner (any command that prints JSON lines) without changing the factory.
- A scanner that crashes or hangs is stopped by a timeout (`SCAN_TIMEOUT_MS`) and recorded as a failed run; it never blocks tickets from people.
- Findings contain file paths and short text from the repository. They go through the same masking as other data before they are stored or sent.
- Not in this change: a scanner for dependency vulnerabilities, auto-closing tickets when a gap is fixed, and per-directory scan scopes.

## Build order

1. Port, registry, `command` scanner, tests (fakes only).
2. Findings to ticket drafts through dedupe, cap, severity, dry run, tests.
3. Schedule and `scan_runs`, `factory scan run`, tests with a fixed clock.
4. Settings, Doctor checks, Setup section, Dashboard panel, ui:check.
5. The `stryker` scanner, proven against a small real project.

Later: ADR 0107 adds an `agent` scanner, an `hourly` interval, the idle rule and `SELF_IMPROVE_MODE`.
