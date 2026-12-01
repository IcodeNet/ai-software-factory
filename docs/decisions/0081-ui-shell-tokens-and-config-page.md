# 0081. The ui gets a shell, design tokens and a Config page

- **Status:** accepted
- **Date:** 2026-10-24

## Context

`factory ui` has a 16-line stylesheet with hard-coded colours, three tabs in a top bar, and one long Setup page of 99 settings in tables. A person cannot find a setting, cannot see how many there are in a group, and cannot switch to a light theme. The user chose the direction (decision 27): dark by default with a light switch, our own token names, a sidebar and top bar, and a Config page with sections, counts and search.

## Decision

- Colours, spacing, radius and type sizes are named values in `ui/static/tokens.css`, all starting `--fx-`. Three base colours (`--fx-background`, `--fx-foreground`, `--fx-accent`) drive the rest, mixed with `color-mix`. A theme is those three colours.
- Two themes: dark (default) and light. The choice is stored in the browser (`localStorage`, key `fx-theme`) and set on `<html data-theme="...">` before the page paints, so there is no flash. With nothing stored, the person's system setting wins.
- System fonts only. No font files and no third-party brand assets.
- Layout: a fixed left sidebar (brand, nav, a live status block) and a slim top bar (page title, theme switch). The nav keeps the three existing routes: Setup, Doctor, Monitor.
- The Setup page becomes the Config page: a sections list with a count per section, a search box that filters across all settings (name and description), and the fields of the chosen section. Search results show the section each match belongs to.
- Pure logic stays out of the page code and is unit tested: grouping and counting (`ui/src/config-view.ts`), theme choice (`ui/src/theme.ts`).
- No behaviour changes in the API. The same endpoints and the same refusals.

## First-time setup: the view of a developer who is new here

Measured from `src/cli/settings.ts`: 99 settings in 17 groups. Exactly one is required (`WEBHOOK_SECRET`). Seven more become required only when a choice is made (the scripted agent, Azure DevOps, GitHub Issues tickets, a risk taxonomy, protected-path hooks). Everything else has a safe default.

A new developer does not need 99 rows. They need to answer a few plain questions in order. The Setup page becomes a wizard, one question per screen, with Back and Next, a progress list, and a final check. The full 99-row table stays, as "All settings", for people who already know what they want.

| Step | Question | Settings it sets | Required? |
|---|---|---|---|
| 1 | How will tickets reach the factory? | `WEBHOOK_SECRET` (made for you, 40+ characters), `PORT` | Yes |
| 2 | Which repository does it work in? | `REPO_PATH` or `REPO_URL`, `BASE_BRANCH` | Yes, to do any work |
| 3 | How does it prove a change is good? | `VERIFY_COMMANDS`, `MAX_ATTEMPTS` | Recommended |
| 4 | Which agent writes the code? | `AGENT_RUNNER` (and `AGENT_RUNNER_SCRIPT_DIR` if scripted) | Yes, to do any work |
| 5 | Which model helps it decide? | `DECISION_PROVIDER`, `MODEL_LOW_*`, `MODEL_HIGH_*` | Optional |
| 6 | Where do pull requests go? | `VCS_PROVIDER` and its fields | Optional (default: no pull request) |
| 7 | Check everything | runs the Doctor and shows each fix | Final |

Rules for the wizard:

- Every answer is saved at once through the same API, with the same refusals. The wizard adds no new validation.
- A step that is optional says so and offers Skip.
- Secrets are never typed into the page; the step shows the env-file line to add.
- The last step runs the Doctor. It cannot say "done" while a required check fails.
- Pages are reachable by number from the progress list, so a person who knows what they want can jump.

## Brand, icons and help

- Logo: an original SVG mark drawn for this project (a factory roofline), in `ui/static/logo.svg`, plus a favicon. No third-party brand assets.
- Icons: one simple line icon per wizard step and nav item, drawn as inline SVG in `ui/src/icons.tsx` on a shared 24-unit grid with a 1.75 stroke, so they match.
- Help: `?` opens help for the current screen. `Ctrl+K` (`Cmd+K` on Mac) opens a palette with the shortcuts and a jump list. Help text lives in one file per screen so it is easy to edit and test.

## Consequences

- The look can change by editing one file of tokens.
- A page crash still shows the menu (ADR 0081 builds on the error boundary of ask 66).
- Checked in a real browser in both themes, with real settings from the stand-in kit (ADR 0082). Contrast of text on both backgrounds is checked with a script, not by eye.
- Not in this change: queue and ticket dashboard pages, scheduled scans (asks 44 and 45). They get their own ADRs and use the same shell.
