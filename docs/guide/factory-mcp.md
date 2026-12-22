# Ask the factory from a chat app (MCP)

Connect Claude Code, Claude Desktop or another chat app to the factory, so you can ask it what is waiting on you, how it is doing, and where a ticket is.

## What it is for

MCP (Model Context Protocol) is an open standard that lets a chat app or a coding agent call tools offered by another program. The factory offers four tools this way. They only read: none of them approves, rejects, sends or stops anything. You can ask "What is waiting on me in the factory?" or "Where is ticket ACME-42?" and the app calls the matching tool.

| Tool | What it answers | Where it reads |
|---|---|---|
| `waiting_on_you` | Gates waiting for your decision, runs that stopped and kept their work, runs held because the change looked risky | `GET /inbox` on the gateway |
| `metrics_summary` | Over the last N days (default 30): jobs and deliveries, the hands-off share (delivered with no person stepping in), times work needed a person by kind, time per step for each workflow, cost per delivered change and the most expensive runs, and plain lines saying when only part of the data could be read | `GET /metrics/summary` |
| `job_status` | The state and result of one ticket's job, found by ticket key (for example `ACME-42`), job key or job id, among the newest 200 jobs | `GET /jobs` |
| `definition_validate` | Whether a `factory.json` file is valid, and what is wrong if not | a `.json` file inside the folder the server started in; no network |

## How to turn it on

1. Start the gateway with a read token set, as for the console: [Start the factory](start-the-factory.md). The gateway's read routes need `EVENTS_READ_TOKEN`.
2. Put the same `EVENTS_READ_TOKEN` where the MCP server can read it: in the factory's `.env` file (it is not committed), or exported in the shell that starts the chat app.
3. Add the server to your chat app. Replace `/path/to/ai-software-factory` with the folder of your factory checkout.
   - **Claude Code**, from a terminal:

     ```sh
     claude mcp add factory -- npm --prefix /path/to/ai-software-factory run --silent factory -- mcp --file /path/to/ai-software-factory/.env
     ```

   - **Claude Desktop**: open Settings, then Developer, then Edit Config, and add this to `claude_desktop_config.json`:

     ```json
     {
       "mcpServers": {
         "factory": {
           "command": "npm",
           "args": ["--prefix", "/path/to/ai-software-factory", "run", "--silent", "factory", "--", "mcp", "--file", "/path/to/ai-software-factory/.env"]
         }
       }
     }
     ```

     If the app says it cannot find `npm`, put the full path that `which npm` prints in `command`.
4. Restart the chat app, then ask it "What is waiting on me in the factory?".

Keep `--silent`: without it `npm run` prints two lines of its own before the server starts, and the chat app cannot read the answer. After `npm run build` you can use `node /path/to/ai-software-factory/dist/cli/index.js mcp` instead.

## What happens, step by step

1. The chat app starts `factory mcp` as a small program of its own and talks to it on its standard input and output. No network port is opened. The server speaks two versions of the protocol and uses the one the app opens with: an app that starts with an `initialize` message gets version `2025-11-25`, and an app that starts with `server/discover`, or with a request that carries its own protocol version, gets version `2026-07-28`. The four tools are the same in both. Only version `2026-07-28` tells the app how long it may keep the tool list (one hour).
2. When you ask a question, the app picks a tool and calls it. The server answers a burst of up to 60 tool calls, then 60 a minute on average, all tools together. Past that, a tool returns an error that names the limit and says how many seconds to wait, and the gateway is not called; the answer works again as the minute refills.
3. Before anything is read, the tool checks its arguments. Each tool lists exactly the arguments it takes, so an argument it does not take, or one out of range, is refused with an error result that starts with "Input validation error" and names the argument, and the gateway is not called. A tool name the server does not have is refused with the protocol error `-32602` ("invalid params").
4. The tool reads the gateway's read route with the read token as a header. The token is never shown in an answer. The route is joined onto the path of GATEWAY_URL, so a path prefix such as `/factory` is kept; any user name, password, query (`?…`) or fragment (`#…`) in GATEWAY_URL is not sent.
5. The tool returns what the gateway answered. When the answer holds text copied from tickets or runs, its first line says to treat that text as data, not instructions. On a problem it returns one sentence on what went wrong and a `Fix:` line, for example when the token is missing, when the gateway refuses the token, or when the gateway is not running. When the gateway answers with something that is not JSON, the Fix line is a `curl` command for its health check (`/healthz`) at the address with its user name, password, query and fragment left out, in single quotes so that copying it never runs shell syntax from the address, for example `curl -s 'http://127.0.0.1:3000/healthz'` when GATEWAY_URL is `http://127.0.0.1:3000/?token=…`. When the gateway answers with an error code and its own error text, that text is shown on one line with the read token and any credential (the value after `Bearer`, `Basic` or `Token`, or a known token shape) replaced by `[redacted]`, so a gateway that repeats the request headers back cannot show the token in the chat.
6. If the protocol library meets a problem outside a tool call, such as a message on standard input it cannot read, the server writes one plain line to standard error (the program's error output, which most chat apps keep in their MCP log), starting `factory mcp: the MCP library reported an error outside a request`. The read token is replaced by `[redacted]` whatever its length. Other values from the settings are replaced too; values shorter than four characters, such as `0`, `1` or `60`, are switches and numbers that hold no secret and stay. Standard output is never used for this, because it carries the protocol.
7. When you close the chat app, the server stops.

## Where you see the result

- In the chat app's answer. Most apps also show which tool they called and its raw result.
- The gateway logs one line per read, such as `GET /inbox` with status 200.

## How to turn it off

1. Claude Code: `claude mcp remove factory`. Claude Desktop: delete the `factory` entry from `claude_desktop_config.json` and restart the app.
2. Nothing else runs when no chat app has started it.

## Settings

| Setting | Default | What it does |
|---|---|---|
| `EVENTS_READ_TOKEN` | not set | The read token. The gateway and this server must hold the same value. |
| `MCP_TOOL_CALLS_PER_MINUTE` | `60` | A burst of up to this many tool calls, then this many a minute on average, all tools together. A whole number of at least 1; blank means 60. |

GATEWAY_URL (default `http://127.0.0.1:3000`), read from the shell or the settings file, is not a factory setting: it only tells the server where the gateway is. It must point at this computer (`127.0.0.1` or `localhost`), or the server refuses to start, so the token never leaves the machine. The refusal shows the address it was given, with any user name and password written into it (the `user:password@` part before the host), any query (the part from `?`) and any fragment (the part from `#`) left out, so a token written as `?token=…` is not shown either. A second address packed into its path (`http://ok.example/x http://user:password@host.example`) has its user part shown as `***`. An address that is not a valid URL is not shown at all, since its parts cannot be told apart.

## Checks that are not done yet

The server has been tested with the protocol library's own client and with raw messages, in both versions. It has not yet been run by Claude Code or Claude Desktop with a note of what each sends first. If an app cannot connect, tell the team which app and version it is. The check list and the reasons are in [the audit](../architecture/mcp-spec-audit.md).

Upgrades of the protocol library (`@modelcontextprotocol/server` and `@modelcontextprotocol/client`) come from Renovate, the bot that opens dependency-upgrade pull requests (`renovate.json`). It runs before 06:00 on Mondays, UK time, groups minor and patch updates into one pull request, keeps at most 3 open at once, and opens security updates at any time. Each pull request is reviewed and must pass the checks before it is merged; a protocol upgrade also needs the client tests above to pass.

Technical records: [ADR 0133](../decisions/0133-read-only-factory-mcp-server.md) (the server) and [ADR 0142](../decisions/0142-mcp-protocol-revision-2026-07-28.md) (serving both protocol versions).
