# 0092. The UI has a Docs screen

- **Status:** accepted
- **Date:** 2026-10-25

## Context

`factory ui` had a one-paragraph help for each screen and a shortcut list. A person who wanted to know what a term meant, or how a workflow behaved, had to leave the page and find the file in the repository.

## Decision

- A fifth sidebar item, **Docs**, reads the markdown pages in the repository's `docs/` folder. It is also in the Ctrl+K palette ("Go to Docs") and has its own `?` help.
- Three read-only routes behind the same token and host checks as every other `/api` call: `GET /api/docs` (page list with titles and sections), `GET /api/docs/page?path=...` and `GET /api/docs/search?q=...`.
- A page path must be letters, digits and `._/-`, end in `.md`, contain no `..`, and not start with a slash or a dash. The server also resolves symbolic links and refuses a file whose real path is outside the docs folder. Files over 1 MB are refused.
- The page is drawn from a small markdown reader (`ui/src/markdown.ts`) that returns plain data (headings, paragraphs, lists, tables, code, bold, inline code, links), and React builds the elements. Page text never becomes markup, so a page containing `<script>` shows it as text.
- A link to another `.md` page opens inside the screen, resolved against the page it is on and never above `docs/`. An `https` link opens in a new tab with `noopener`. Any other link (`javascript:`, `data:`, a source file) goes nowhere.
- Search needs every word, ranks a title match above a body match, and shows a one-line plain snippet.
- The docs folder ships with the repository, not with the container image (`.dockerignore` excludes it). Without it the screen says so and gives a Fix.

## Diagrams

- A `mermaid` code block is drawn by the Mermaid library (pinned, MIT licence), built into its own file `mermaid.js` (5 MB, 1.5 MB compressed). The page loads it only when a diagram is on screen, so other screens pay nothing.
- The library runs in `strict` mode with plain SVG text. Its output is parsed as HTML and only the `<svg>` element is kept.
- The page's content policy (`style-src 'self'`) blocks the inline style block and style attributes the library writes. The policy stays as it is: the style block becomes a constructed stylesheet and each style attribute is applied through the style API.
- A diagram is drawn at the size its text was laid out for and the figure scrolls sideways. Shrinking it to the column made the words unreadable.
- If a diagram cannot be drawn, the page says why and shows its text.

## Found by running it

1. Parsing the library's output as XML failed on its `<br>` tags, and the browser's own error page was counted as a diagram by my first check. The check now needs readable text, real size, several shapes and no error text.
2. Every shape was black because the content policy dropped the library's styles. Fixed as above.

## Consequences

- The documentation works offline and always matches the checkout the person is running.
- Images and raw HTML in a page are not drawn.
- Mermaid diagrams are drawn as pictures (see below).
- Not covered: reading files outside `docs/` (such as `README.md`), and diagrams other than Mermaid.
