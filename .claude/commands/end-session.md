---
command: end-session
description: Wrap up the work session with read-only evidence gathering, owner-classified documentation handoffs, gated issue sync, Kano refinement, and git hygiene checks.
argument-hint: [optional focus or extra notes to weave in]
allowed-tools: Bash, Read, Grep, Glob, Skill
---

# /end-session — session wrap-up

A maintainer ritual for this repository. It reconstructs the session, classifies durable
knowledge by owner, and returns reviewable handoffs without writing to another repository.

| Owner | Canonical destination | Content |
|---|---|---|
| qaren-workspace | [Engineering docs](https://github.com/Lykhoyda/qaren-workspace/tree/main/docs/) | Process, planning proposals, routine engineering decisions, bugs, diagnostics, comparisons, and research |
| qaren-factory | [Architecture records](https://github.com/Lykhoyda/qaren-factory/tree/main/architect) | Story records, approved architecture plans, ADRs, and other settled architecture records |
| rn-dev-agent | `apps/docs-site` | Public product and user documentation only |

`$ARGUMENTS` is an explicit maintainer focus. Weave it into the reconstruction; it does
not replace evidence gathering.

## Iron rules

1. **Read other repositories; never write them.** Produce exact handoff blocks and target
   links in the final report. Do not edit a sibling checkout, clone another repository, or
   add cross-repository automation.
2. **Never create top-level `docs/` here.** Route engineering handoffs to their owners;
   product documentation remains under `apps/docs-site`.
3. **Classify before drafting.** Story records, approved architecture plans and ADRs go to
   `qaren-factory/architect`. Routine engineering and process decisions go to workspace docs.
   An unapproved architecture proposal stays in workspace planning, not in the ADRs.
4. **Use pointers across owners.** A qaren-factory handoff links to workspace process
   evidence instead of copying its narrative. A workspace handoff links to the qaren-factory
   record instead of duplicating it.
5. **Never fabricate.** Omit a handoff category when the session produced nothing that
   qualifies. Use today's date from `date +%F` and preserve the destination's established
   format and sequence when it can be read.
6. **GitHub mutation is gated.** Creating issues and applying Kano labels are the only
   outward writes. Present the exact plan and wait for explicit maintainer confirmation.

## Procedure

### Step 0 — Establish read-only sources

- Use the canonical GitHub links above as the durable destinations.
- If `../qaren-workspace` exists, it may be inspected read-only for current IDs,
  formats, prior entries, and deduplication. Never modify it.
- If qaren-factory is accessible, inspect `architect/stories` and `architect/adr` read-only
  to identify existing records and handoff formats. Never modify it.
- If either owner is unavailable, continue with an explicitly unnumbered draft and report
  that the destination owner must assign the final ID.

### Step 1 — Gather evidence

Read before drafting:

- `date +%F`
- `git log --oneline -25`, `git status --short`, and `git branch --show-current`
- `gh pr list --state merged --limit 10` and `gh issue list --state all --limit 200`
- the current workspace roadmap, decision, and bug formats when accessible
- existing qaren-factory story and architecture records when accessible
- this conversation: shipped work, choices, defects, findings, and unfinished follow-ups

Reconcile existing destination content instead of drafting duplicates. A duplicate handoff
is worse than none.

### Step 2 — Classify and draft durable handoffs

For each candidate, choose exactly one primary owner:

```text
Session knowledge
├── Public product/user guidance ──► rn-dev-agent apps/docs-site
├── Story records and approved architecture ──► qaren-factory/architect
└── Everything else engineering-related ──► qaren-workspace docs
```

Draft workspace handoffs for:

- a dated roadmap narrative covering shipped work, findings, process, forward work, and refs;
- routine engineering or process decisions with context, choice, rejected alternatives, and
  durable lesson;
- newly discovered or fixed defects with observed behavior, fix or proposed fix, and refs.

Draft story handoffs against the format in `architect/stories`. Draft an approved
architecture handoff only when explicit maintainer approval and settled status are both
present; otherwise keep the proposal in workspace planning. Include:

- proposed title and record type;
- approval evidence and settled status for approved architecture;
- concise context, outcome or decision, rejected alternatives where relevant, and durable lesson;
- source code, issue, PR, and commit links;
- pointers to workspace process or research evidence, without copying that material.

Do not assign an ADR number unless the current `architect/adr` sequence was read.
Never put these records in this repository's top-level `docs/` or duplicate them in workspace docs.

### Step 3 — Sync unfiled follow-ups to GitHub issues

1. Collect genuinely unfiled follow-ups from the workspace handoff drafts and open bug
   evidence.
2. Deduplicate against `gh issue list --state all --limit 200` and existing cited issue IDs.
3. Draft each remaining issue with title, concise body, source context, and suggested labels.
4. Present the exact set and wait for maintainer confirmation.
5. On confirmation, create the issues and add their links to the corresponding handoff
   drafts. On decline, leave them as proposed items in the final report.

### Step 4 — Kano backlog refinement

Invoke the `kano-backlog` skill after issue sync so any newly created issue is included.
Its label mutations remain gated by its own confirmation flow. Return the recommended next
pick in the session report.

### Step 5 — Hygiene check

- Separate uncommitted work into session changes, prior-session leftovers, and unexplained
  changes. Show a small diff for unexplained tracked changes.
- If shippable source changed against the branch base, confirm a matching changeset exists
  and flag any omission.
- Report the branch, its relation to `main`, and any open PR.
- Do not fix hygiene findings during this command.

### Step 6 — Summarize

Return a compact report containing:

- owner-classified workspace and qaren-factory handoff drafts with canonical target links;
- omitted categories and the evidence for omitting them;
- issues created or proposed, plus the Kano next pick;
- hygiene flags and exact current-repository files requiring maintainer review;
- an explicit statement that no other repository was modified.

The handoff is the deliverable. Destination owners review and persist it in their own
repositories.
