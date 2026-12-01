# 0090. A Fix is shown in a popup with a Copy button

- **Status:** accepted
- **Date:** 2026-10-25

## Context

The pages printed a Fix as a raw command in a box that scrolled sideways. A person had to guess what had gone wrong, where to run the line, and what to do after. The Save button also sat directly under its input, so it looked like part of another row.

## Decision

- Every place that showed a Fix now shows an `Issue`: the message, one plain sentence under it, and a round (i) button.
- The sentence says what to do in words: "Run one command in a terminal." plus the line's own note, or "Two ways to fix this" when the line offers an alternative.
- The (i) button opens a native `<dialog>`. It holds what went wrong, numbered steps (open a terminal in the factory folder, press Copy, any note from the Fix line, come back and press Refresh), the command, and a Copy button for each command. A Fix line of the form `command   # note` is split at the gap-and-hash; one with `# or <label>: <command>` becomes two copyable commands.
- Copy uses the clipboard API and falls back to a hidden text box when the page is not allowed to use it. The button says `Copied` for two seconds, and a hidden status line announces it.
- In the Doctor table, the Detail column already states the problem, so the Fix column shows "Needs a fix", the sentence and the (i) button.
- Parsing is a pure, tested module (`ui/src/fix-help.ts`). The component is `ui/src/fix-popup.tsx`.
- Setting rows put the input and its Save button on one line with a 0.75 rem gap, and wrap on a narrow screen.

## Consequences

- The Fix text itself is unchanged, so the CLI and the API still print the same lines.
- Text is shown as plain text, never as markup.
- `npm run ui:check` now opens the popup, presses Copy and reads what reached the clipboard.
