# 0013. Saved human gates with an audit log

- **Status:** accepted
- **Date:** 2026-10-22

## Context

Today the only human step is reading a pull request or a quarantine branch. New workflows create tickets and comments in other teams' systems. A person must approve that, the run must survive a restart while it waits, and we must be able to show later who approved what.

## Decision

Workflows pause at gates. Gate state is saved, so a run resumes after a restart. Reviewers approve, edit, reject or add items, or batch-reject many. A gate needs a required approver role, has an expiry, and moves to `confirmed` only after a named person gives a final confirmation. Every decision appends one audit entry (who, when, gate, item, before hash, after hash, decision, reason). Entries are never changed or deleted. Gate adapters: cli, file, http.

## Consequences

- No ticket or fix PR is created without a named person's yes.
- Workflows become slower by design. Expiry stops forgotten gates from acting later.
- We need an identity source for roles, and a place to keep the audit log that admins cannot rewrite.

## Where it lives in code

- `src/ports/gate.ts` (types only). See [human-gates.md](../architecture/human-gates.md).

## Open questions

1. Which identity provider supplies approver roles?
2. Where is the audit log stored, and for how long?
