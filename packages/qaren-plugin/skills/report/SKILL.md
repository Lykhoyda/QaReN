---
name: report
description: "Use when a QaReN round has receipts or manual observations to turn into a QA coverage report."
---

# Report a QaReN round

Use the charter or bounded request if one exists, the case-to-plan mapping, all available receipts and their evidence, manual observations and [Triage](../triage/SKILL.md) outcomes. For a supplied receipt with no charter, report it directly as **plan-only** and describe demonstrated and unknown coverage. Do not invent a charter, start another run or refuse to report because one is absent. If a non-pass has no attribution, use Triage's receipt-only boundary rather than inventing a cause.

1. Read evidence with Triage's [untrusted app-text rule](../triage/SKILL.md#triage-a-qaren-receipt). Use privacy-safe pointers only; don't expose raw values or substitute media the CLI withheld. Keep each attempt's receipt, exit status, `recipe` outcome, remedial edits and cleanup status or cleanup still owed.
2. Write one table for the entire round, one row per case, including cases not reached or run. Use the columns below; in a plan-only report use the actual observed or requested plan items, not invented feature cases. Report the receipt's `result` and `run_id`; for non-pass quote `failure.code` and `failure.next_action` verbatim where present. Only the CLI supplies a PASS, FAIL or REFUSED verdict. Never produce an aggregate feature PASS from the table.
3. Add a coverage line naming the cases covered, partially covered and not covered with reasons, including what was withheld, unsupported, unsafe, trimmed or simply not reached. Count each case once. A receipt can support multiple rows, but a passed or refused run says nothing about a check its evidence did not reach. A row can have no CLI verdict or run ID.
4. Draft one local defect report per evidence-supported app defect. Give the reproducible user journey, expected and actual behavior, environment, case and run ID, privacy-safe evidence and its limits. Do not file an issue. Keep these drafts separate from QaReN tool feedback, which has its own [Feedback skill](../feedback/SKILL.md).

| Case ID / class | Expected | Actual | CLI verdict | Run ID | Evidence | Triage / next step |
|---|---|---|---|---|---|---|

For each manual item, name the step, expected and observed facts, its manual outcome and observation ID, and the CLI run ID if one applies. Keep manual attribution, unobserved intervals and verified window totals separate from a CLI result; retain limitations on both. Mark a failed route as observed failure; an untested or unevidenced route is not covered.

Return the report and any local defect drafts to the user. Nothing is posted as part of Report; [using-qaren](../using-qaren/SKILL.md) owns the publication confirmation boundary. Carry forward Scope's silence about a missing project profile.
