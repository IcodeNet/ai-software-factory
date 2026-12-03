# 1. What a software factory is

## What a software factory is

It isn't just a coding agent. It's a closed loop around the whole development process. Agents do the repeatable work and people make the decisions. Work comes in from your tools, then gets triaged, planned, built, checked and reviewed, and goes back out as a PR.

The problem it solves: coding agents make code cheap to write, but reviewing and checking that code is still expensive. Automations that each stand alone don't share context and can't give you one cost-per-change number.

## Who benefits, and how

- **Engineering leaders and CTOs** get a number to show ROI: cost per PR, cycle time, acceptance rate and intervention rate. They also get one place to govern all agent activity.
- **Developers** lose the routine tickets and review instead of typing. They can also hand a piece of work from their own coding agent to the factory, take it back to finish locally, and hand it back again (offered by some factory platforms; planned here).
- **Ops and SRE**: an alert becomes a diagnosed ticket and then a fix. For example, an error monitor reports a server crash, triage judges the fix to be simple, an agent writes and checks the fix, and a reviewer looks at the PR before it merges. With a routing rule, this factory's defect responder does a version of this: it diagnoses with citations, a person confirms, then the ticket pipeline makes the fix.
- **Regulated clients** (fintech, councils, solicitors) get audit trails, human gates and control over their data: they can run their own models and hosting (this factory runs local models by default).
- **Small businesses**: a small team can keep up with maintenance the way a much bigger one would.

## Realistic numbers

The best public figures come from Warp, a company that sells factory infrastructure and runs it on its own code: about 75% of the changes to its marketing site, and 20 to 30% of its pull requests overall. Those are a vendor's own numbers on its own code, not an industry benchmark.

## When it fits

It works best when your team has a repeatable development workflow: a backlog of tickets that look alike, and a process you can write down and teach to an agent.

It fits less well when most work needs design decisions, or when the repository's own checks are red or missing. This factory refuses to start an agent on a repository whose checks already fail (see [the ticket pipeline](../guide/ticket-pipeline.md)).

## How this factory approaches it

This factory turns tickets and alerts into checked pull requests or reviewed actions, while people stay in charge. It never merges. It runs your own tests, a review must approve the change, and work it cannot finish is kept on a `quarantine/<ticket>` branch, never deleted. The defaults are free and run on your own machine. Part 2 explains how it is built.

## Sources

- [Warp: What is a software factory?](https://www.warp.dev/articles/what-is-a-software-factory) (definition, metrics, the 75% and 20–30% figures)
- [Warp Factories announcement](https://warp.dev/blog/open-infrastructure-for-building-a-software-factory) (the alert-to-fix example, data control)
- [Warp Factories documentation](https://docs.warp.dev/factories/) (handing work between a local agent and a factory; when a factory fits)
