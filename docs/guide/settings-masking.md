# How setting values are shown: user names, passwords and tokens as `***`

Wherever the factory shows a setting value, it hides the parts of an address where a password or token is often written.

## What it is for

`config show`, what `config set` prints, and the console's Setup page show the value of each setting that is not a secret. A value can still hold a password or a token inside an address, such as `https://user:password@host` or `https://host/v1?token=…`. Those parts are shown as `***`, so the screen can be shared or pasted. The settings file itself is never changed by this.

## How to turn it on

It is always on. Nothing needs to be set.

## What happens, step by step

1. **A setting of type `url`** (`DECISION_URL`, `MODEL_LOW_URL`, `MODEL_HIGH_URL`, `AGENT_HUB_URL`, `VCS_ORG_URL`, `OTEL_EXPORTER_OTLP_ENDPOINT` and `TICKET_URL`) is read whole as one web address, the way the factory itself sends requests to it. The scheme (`https:`), the host and the path are shown as written. The user name and password show as `***@`, and everything after the first `?` (the query) or `#` (the fragment) shows as `?***` or `#***`. `https://u:p@host/v1?token=…#part` shows as `https://***@host/v1?***#***`.
2. **Any other setting** (a command, a list, plain text) can hold several addresses:
   - **Where an address starts.** At a scheme, or at `//`, anywhere in the value, also behind a flag, a key, quotes or brackets (`--url=https://…`, `url=https://…`, `"https://…"`, `(https://…)`).
   - **What is hidden.** Its user name and password show as `***`, and its query and fragment as `***` up to the next address that has a host and starts a new item: at the start of a list item or word, or behind a flag or a quote (`--url=`, `"`). So a list of plain or quoted addresses still reads as a list.
   - **An address inside a query.** A `redirect_uri=https://…` inside a query is hidden with the rest of that query, also when a `;`, `,` or space in the path stands before the `?` (`https://host/a;jsessionid=1?redirect_uri=https://…&client_secret=…` shows as `https://host/a;jsessionid=1?***`). An item behind a bracket or a key (`(https://…)`, `url=https://…`) that follows a query with text in it is hidden with that query, which hides more.
   - **An address after a query.** An address that starts a new item after a query or fragment with text in it shows only its scheme, user part as `***`, host and first `/`. A reader of the whole value reads it as part of that query, so its path is hidden as well as its own query and fragment, and so is the path of every address after it (`https://h/?a=1, https://y/cb;sig=…` shows as `https://h/?***, https://y/***;***`). A bare `?` or `#` followed by a list separator (a space, `,` or `;`) counts as a query with text in it, because `new URL()` reads the separator as part of the query: `https://h/?; https://y/cb?t=…` shows as `https://h/?; https://y/***?***`, so the next address can still be read. Only a tab or a line break after the `?` or `#` is different: `new URL()` drops those, so the next address is read as the query itself and is hidden whole (`https://h/?<tab>***`).
   - **An address with no scheme.** One written with `//` (`//host/?token=…`) is read as an address too, also at the start of the value or of an item, so it shows as `//host/?***`. So is one that starts with any other pair of slashes and backslashes (`/\host/?t=…`, `\/host/?t=…`, or a Windows share such as `\\server\share?x=…`), or with a longer run of slashes that holds a backslash (`/\/host/?t=…`, `///\host/?t=…`), since a browser reads that pair or run as `//`: `/\host/?t=…` shows as `/\host/?***`, and `/\u:p@host/` as `/\***@host/`. One that starts a new item after a query with text in it is hidden with that query.
3. **A password that holds `#` or `?`** is hidden whole. Git and database clients read the user part up to the last `@` before the first `/` after `://`, so `https://admin:pa#ss@host/x` shows as `https://***`. This can hide the host too, which is safe.
4. **When an address cannot be read** as a web address, everything after its first `?` or `#` is hidden when anything other than list separators and `?` or `#` marks follows it, since its parts cannot be told apart. An address that can be read keeps a `?` or `#` as written when the query or fragment is empty, and, in a setting that is not of type `url`, also when it holds only list separators, since separators in a hidden query are shown so a list still reads as a list: `https://host/?`, `https://host/?;` and `https://host/#,` stay, while `https://host/??` shows as `https://host/?***`. In a setting of type `url`, a `?` or `#` followed only by list separators is hidden like any other query or fragment: `https://host/?;` shows as `https://host/?***` and `https://host/#,` as `https://host/#***`. After a SQL Server scheme (`jdbc:sqlserver:`, `jdbc:jtds:sqlserver:` or `mssql:`), everything after the first `;` is hidden too, since `;password=…` is written there.
5. **Each rule only adds to what is hidden.** Every rule marks what it would hide on the value as written, and all the marked parts are hidden together. So no rule can undo another, and when there is doubt, more is hidden, never less. A value that was already shown reads the same when it is shown again, in all but rare cases of jumbled text.
6. **Text that is not an address stays as written**: `why?`, `issue #42`, `#ff0000`, a cron line such as `0 0 12 ? * MON`, an email address such as `bot@acme-widgets.example`, a git address such as `git@host:org/repo.git`, and file paths such as `C:/work/a?b#c` and `///work/a?b`. Text that starts with `//`, `/\`, `\/` or `\\` and a name (`//server/share?x`, `\\server\share?x`) is read as an address, so its query is hidden, which hides more. A lone `\`, a `\\` on its own and a Windows path with a drive letter (`C:\work\a?b`, `C:\\work\\a?b`) stay as written, also behind a flag, a key or a quote (`--dir=C:\\work\\a?b`, `dir=C:/work/a?b`, `"C:\work\a?b"`): after a drive letter, its slashes and backslashes are read as the path, not as the start of an address, though a scheme after it still starts one. Behind a flag, a key or a quote, a drive letter followed by `//` and a name is still read as an address, because a browser finds a host there (`--dir=C://h.example/?t=…` shows `--dir=C://h.example/?***`), and so is an address inside the drive path's own query or fragment (`--dir=C:/a?next=//h/?t=…` shows `?next=//h/?***`). With nothing in front, a value that starts with a drive letter is read as a file path, so `C://h.example/?t=…` and `C:/a?next=//h/?t=…` are not hidden yet (issue 84). A run of three or more forward slashes (`///work/a?b`) stays as written too, but a run of slashes that holds a backslash (`/\/host/?t=…`, `///\host/?t=…`) is read as an address, since a browser reads it as `//`. A `\/` or `\\` inside a word also starts an address, so text such as JSON with escaped slashes (`"x\/y?z=1"`), a regular expression or a Windows long path (`\\?\C:\x`) has its part after the next `?` hidden, which hides more.

## Where you see the result

- `npm run factory -- config show`, in the value column.
- The line that `npm run factory -- config set NAME=value` prints.
- The console's Setup page.

Saving a shown value back unchanged, on the Setup page or with `config set`, writes nothing when the shown value holds `***`: the stored user name, password and query are kept. This holds whether the value in use comes from the settings file, the shell or the factory definition. When the value sent is the shown form of the settings file line while the shell sets another value, `config set` prints `unchanged` and adds that the file is left as it is and names the value in use, as described next. When a value is written to the settings file while the shell sets another value (an empty one too), `config set` prints `set` (or `unchanged`, when the file already held it) and adds what is in use until you run `unset NAME` in that shell, since the line written has no effect until then. The line names the same source as the FROM column of `config show`: the value set in the shell; the shell value together with the factory definition's hooks, for `HOOKS_ENABLED` (FROM `shell+definition`); the factory definition's value, when the shell's value is empty and the definition fills the setting; or the built-in default, when the shell's value is empty and nothing fills it (FROM `default`). A value with nothing hidden, such as `PORT=4000` copied from the shell, is written like any other value. A changed value that still holds `***` is refused only while the current value (in use or stored) has hidden parts; when nothing is hidden, a `***` is plain text and is written. A refusal's Fix line says where the value in use is set (the settings file, the shell or the factory definition); when the `***` comes from the settings file line while the shell sets the value in use, it adds the same clause, naming what is in use until you run `unset NAME` in that shell. Type the whole value to change it.

## How to turn it off

It cannot be turned off. To see a full value, read the settings file itself.

## What is not hidden

Only the user part, the query and the fragment of an address are hidden. These are shown as written, so keep tokens out of command settings such as `VERIFY_COMMANDS`, `PREPARE_COMMANDS` and `SCAN_COMMAND`, and pass them to the command from the shell instead:

- A header: `curl -H "Authorization: Bearer …"`.
- A user name and password given as a flag: `curl -u user:password …`.
- A password in a variable: `PGPASSWORD=… psql …`.
- A token in the path of an address: `https://host/hooks/TOKEN/send`, `https://host/cb;sig=…`.
- An address with no scheme (nothing such as `https://` in front of it), in four shapes:
  - a user part with no `:` or `/` in it: `TOKEN@host/x`;
  - a password that holds a space, `;`, `,` or tab, since the value is cut into list items there: `u:a;SECRET@host/x`;
  - the query: `host/warm?token=…`;
  - the fragment: `host/x#…`.

  `curl` and similar tools may read such text as an address all the same (they put `http://` in front of it), so they may send these parts as a user name and password or as the query. Write such settings with a scheme (`https://TOKEN@host/x`), and the user part, query and fragment are hidden.
- A Windows path with a drive letter, by design: `C:\a?token=…` and `x:\\h/?t=…` stay as written, and so do `--dir=C:\a?token=…` and `--url=x:\\h/?t=…` behind a flag, a key or a quote. `new URL()` reads `C:` as a scheme and the rest after `?` as a query, but no browser or `curl` sends a drive path anywhere, and drive paths are kept as written so they stay readable.

## How it is tested

The rules are in `maskUrlCredentials` in `src/cli/settings.ts`. Besides tests for each shape above, a seeded property test in `src/cli/settings.test.ts` builds thousands of values from a fixed starting number (the seed), so every run builds the same values and a failure can be repeated. The values hold addresses written with `//`, `/\`, `\/`, `\\`, `/\/` or `//\` and no scheme, and tokens in paths. It checks, for four seeds, that no invented secret is shown when a reader would see it in a user part, query or fragment (`new URL()` reading each address alone and reading from the start of each address to the end of the value, git's reading of the user part, a browser's reading of a leading run of slashes that holds a backslash (`/\`, `\/`, `\\`, `/\/`) as `//`, and the whole value read as one address for a setting of type `url`), that nothing the earlier masking hid is shown now, and that masking twice gives the same text. A second generator builds Windows paths with a drive letter behind a flag, a key or a quote (`--dir=C:\\work\\a?b`), and the test checks that each is shown as written, its `?` included.

## Settings

| Setting | Default | What it does |
|---|---|---|
| `DECISION_URL` | blank | One of the settings of type `url`, read whole as one address when it is shown. |
| `VERIFY_COMMANDS` | `npm run --if-present lint;npm test;npm run build` | A command setting: each address in it is masked on its own. |

Technical record: `docs/architecture/components.md`, the `src/cli/` entry.
