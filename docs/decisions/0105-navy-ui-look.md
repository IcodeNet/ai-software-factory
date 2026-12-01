# 0105. The local console uses the navy and blue look of the logo

- **Status:** accepted
- **Date:** 2026-10-28

## Context

The README pictures and the logo use deep navy, electric blue and bold coloured tiles. The real local console still used a dark green-grey theme from ADR 0081 and a small drawn logo, so it looked plain next to them. The user asked for every screen to match the README look and to carry the real logo.

## Decision

- New colours in `ui/static/tokens.css`, in both themes. Dark: navy background `#060f2e`, blue accent `#38bdf8`. Light: pale blue background `#f3f6fd`, deep blue accent `#0a5aa6`. The state colours (waiting, running, done, failed, needs a person) keep their meaning.
- Two new tokens: `--fx-glow` (a soft blue edge and shadow) and `--fx-backdrop` (a faint radial blue light behind the page).
- Every page section, table, form and tile sits on a rounded card (`--fx-radius` 0.75rem) with a blue edge. Headings and tile counts are bold. The primary button is a blue gradient.
- The sidebar and the browser tab use the real logo artwork, cut from `docs/images/logo-stacked.png` into `ui/static/logo-mark.png` and `favicon.png`. The drawn `logo.svg` and `favicon.svg` are removed.
- The layout, names, routes and behaviour are unchanged; only the look changed.

## Proved by running it

- `src/ui/tokens.test.ts` checks every text colour against its background at 4.5 to 1 or better, in both themes. The first light-theme accent and success colours failed the tinted-row check, so they were made darker until they passed.
- `npm run ui:check` (real browser, real gateway): 32 of 32 checks pass, including a new one. It checks that the five tiles are rounded, have five different edge colours and a bold count. Each screen's screenshot was opened and read in both themes. That review found two defects, both fixed: a checkbox group drawn as a card in the light theme, and pass marks in the Doctor table breaking onto two lines.
- The README screenshot `docs/images/ui-dashboard.png` was taken again from that run.

## Not covered

- The phone-width layout was not looked at again after this change.
