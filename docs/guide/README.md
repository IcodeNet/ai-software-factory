# Plain guide

Every feature of the factory, explained in plain English, one page each. Each page has the same parts: what it is for, how to turn it on, what happens step by step, where you see the result, and how to turn it off. The decision records in `docs/decisions/` stay as the technical record.

A test (`npm run docs:guide-check`) runs in CI and before every push. It fails if a page misses one of those parts, names a setting that does not exist, or is missing from this list.

## Pages

- [Start the factory: install, run, set up and check](start-the-factory.md)
- [Send a ticket: how work reaches the factory](send-a-ticket.md)
- [The ticket pipeline: what happens to one ticket](ticket-pipeline.md)
- [Review: a second look before any pull request](review.md)
- [Pull requests: how a finished change is delivered](pull-requests.md)
- [Write-back: the result is posted on the ticket it came from](write-back.md)
- [Start work from a chat thread (Slack) and get the result back there](chat-intake.md)
- [Personas: each agent has a job, and the factory enforces it](personas.md)
- [Lessons: the factory remembers what went wrong](lessons.md)
- [Cost: what each run costs, and a spending limit](cost.md)
- [Stop, steer and pause: control a ticket while it runs](stop-steer-pause.md)
- [Human gates: a person says yes before the factory goes on](human-gates.md)
- [Plan review: a person approves the plan before any code is written](plan-review.md)
- [The defect responder: a bug report in, a cited diagnosis out](defect-responder.md)
- [Routing and chaining: which workflow handles each event](routing.md)
- [Scans: the factory looks for work by itself](scans.md)
- [Improvement proposals: the factory suggests changes to its own definition](improvement-proposals.md)
- [The console: what each screen shows](screens.md)
- [How setting values are shown: user names, passwords and tokens as `***`](settings-masking.md)
- [Ask the factory from a chat app (MCP)](factory-mcp.md)
- [Benchmarks: the golden tickets under several setups, side by side](benchmarks.md)
- [Tracing export: the OpenTelemetry names for run events (export not built yet)](tracing.md)
