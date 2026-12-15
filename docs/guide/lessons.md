# Lessons: the factory remembers what went wrong

When a ticket fails its checks and is then fixed, the factory writes down what went wrong and how it was fixed. It shows that note to later agents so they do not make the same mistake.

## What it is for

An agent can make a mistake that a past ticket already hit and fixed. The factory keeps a small notebook of these past mistakes. Each note is called a lesson (the code calls it an "episode"). Later runs read the matching lessons before they edit, while they repair a failing check, and while they review a change. A lesson that keeps failing to help is retired, so a wrong or old note stops being shown.

## How to turn it on

It is always on. Nothing to set. Lessons are saved in the factory's database file, `SQLITE_DB_PATH` (default `./data/factory-memory.db`), and the folder is created if it is missing.

The only choice is where the file lives. On a network share (such as Azure Files) set `SQLITE_JOURNAL_MODE=DELETE`. The default, `WAL`, is for a local disk.

## What happens, step by step

1. **A lesson is written.** A ticket fails its checks. An agent repairs it. A review then approves the repaired change. Only then does the factory write a lesson. It asks the low-tier model for two short sentences: the root cause, and one rule that prevents it. If that model is down, or its answer is not usable, the factory writes a plain fallback lesson from the first error line and the changed files, so a repaired ticket always leaves a note.
2. **The note is made safe.** Secrets are masked. The text is then scanned for hostile instructions, for example "ignore previous instructions", a request to send out secrets, or a download piped into a shell. A lesson that trips the scan is kept with the status `quarantined` (a person can read it) and is never shown to an agent. The log says `unsafe lesson blocked` and names the pattern, never the text.
3. **Near copies are merged.** A new lesson that says almost the same thing as an active lesson in the same category is not added. The older lesson's "seen" count goes up instead. The log says `lesson merged into a near-duplicate`. A stored lesson logs `lesson recorded`.
4. **A new ticket recalls lessons.** After triage, the `recall` step searches the notebook for the best two matches to the ticket's title and criteria. The first edit prompt then holds a section called "Lessons from earlier runs in this repository". Each line has the rule and, in brackets, the mistake that was seen before.
5. **Lessons reach repair.** When the checks fail, the factory searches for lessons that match the end of the failure output (the last 400 characters, where the error usually is). It adds up to two to the repair prompt under "Fixes that worked for a failure like this before".
6. **Lessons reach review.** When the checks pass, the factory searches for lessons that match the ticket's criteria and the start of the change. It hands the "seen before" mistakes to the reviewer. A reviewer agent (`REVIEWER_ADAPTER=persona-agent`) is told to reject the change if it repeats one. The score-based reviewer, the default, does not read them.
7. **Old lessons rank last.** A lesson that was not recorded or recalled for 30 days ranks behind every fresher match. It is still shown if nothing fresher matches.
8. **The notebook learns what helps.** When a ticket that was given lessons ends with a pushed change, each of those lessons gets one "helped". Each gets one "missed" when the ticket is held on a quarantine branch for one of these reasons: the checks were still failing after the agent worked on the change; the agent ran but its run failed, or ran past its own time limit (`AGENT_TIMEOUT_MS`); the check that runs just before the push (the delivery check) failed; or a file changed after the review approved the change. Other stops count neither way, so a repository that is already broken or a setup mistake cannot retire good lessons. Those are: the step that prepares the work folder failed (`PREPARE_COMMANDS`); the repository's own checks were already failing before the agent began (the baseline check, `BASELINE_CHECK`); the plan step stopped the run; an agent program, for the coding, repair or review work, could not be started at all (for example it is not installed); the spending limit (`COST_LIMIT`) refused to start an agent; an agent went silent past `AGENT_IDLE_TIMEOUT_MS`; a person stopped the run; or a hook blocked it.
9. **A lesson that keeps missing is retired.** A lesson with 3 or more misses, and no more helps than misses, gets the status `retired`. It stays in the file for a person to read, but it is no longer shown to agents. The log says `lesson retired: runs given it kept being held` and names the lesson's id. A lesson with 4 helps and 3 misses stays active.
10. **A person can bring one back.** Set the lesson's `status` back to `active` in the `episodes` table of the database file. There is no command or screen for this. It is a manual edit.

## Where you see the result

- The agent prompts. The first edit prompt, a repair prompt and a review prompt each carry the lines described above when a lesson matched.
- The `recall` step in the Pipeline screen ("Looks up lessons from earlier tickets"). The step's output holds the number of lessons it found.
- The gateway log lines `lesson recorded`, `lesson merged into a near-duplicate`, `lesson quarantined`, `unsafe lesson blocked` and `lesson retired: runs given it kept being held`.
- The notebook itself: the `episodes` table in `SQLITE_DB_PATH`. Its columns include `status` (`active`, `quarantined` or `retired`), `helped_count` and `missed_count`. No screen lists lessons.

## How to turn it off

There is no switch. The notebook is part of every run.

To stop one lesson being shown, set its `status` to `retired` in the `episodes` table. To forget all lessons, stop the gateway and delete the database file at `SQLITE_DB_PATH`. That file also holds the run costs, so this deletes them too.

## Settings

| Setting | Default | What it does |
|---|---|---|
| `SQLITE_DB_PATH` | `./data/factory-memory.db` | The file that holds the lessons. The folder is created if missing. |
| `SQLITE_JOURNAL_MODE` | `WAL` | `WAL` on a local disk. `DELETE` on a network share. |
| `REVIEWER_ADAPTER` | `decision-score` | With `persona-agent`, the reviewer agent reads the "seen before" mistakes. |

The lesson rules are fixed in code, not settings: two lessons per search, 3 misses to retire, 30 days before a lesson ranks last.

Technical record: [ADR 0002](../decisions/0002-sqlite-fts5-episodic-memory.md), [ADR 0033](../decisions/0033-fts5-retriever-with-citations.md), [ADR 0059](../decisions/0059-lesson-safety-and-aging.md), [ADR 0112](../decisions/0112-lessons-in-repair-and-review.md), [ADR 0117](../decisions/0117-retire-lessons-that-keep-missing.md).
