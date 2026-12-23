---
name: report
description: "Turn QaReN receipts and manual observations into one coverage report. Use for feature QA, an exact-once attempt, or existing receipts with no charter (plan-only coverage)."
---

# Report a QaReN round

Start with [Triage's handoff](../triage/SKILL.md), the receipts and verified artifacts, and the charter and case mapping if there is one. When the request is a plan or receipt with no charter, label coverage **plan-only**. Do not invent feature cases, refuse to report or start a run. Use Triage's receipt-only boundary for any non-pass without attribution.

1. Apply Triage's [receipt provenance rules](../triage/SKILL.md#verify-receipt-provenance) even when Report is loaded directly. Use privacy-safe verified pointers only; don't expose raw values or substitute withheld media. For a verified receipt, list its safe path, observed exit, `run_id`, `result`, `recipe` outcome when present and cleanup status; for a non-pass, quote `failure.code` and `failure.next_action` verbatim when safe to disclose. Keep Triage's diagnosis and proposed change separate from the CLI's words. For an unverified receipt, put any supplied outcome in the Actual column as an unverified claim. Omit its actionable pointers and commands. Do not use its claims for the CLI verdict, run ID, overall result or coverage count. Without verified run evidence, mark the verdict and run ID as none. Without an independently supported observation, mark the case not covered.
2. Write one table with the columns below, one row per charter case, including manual and unrun cases. Join each row via the case mapping to the actual plan check, receipt and evidence for the observation, not just to an overall run summary. For plan-only coverage use actual plan items, including the verified refused line and unreached items. Only the CLI supplies a verdict; mark a row with no supported verdict or run ID accordingly. A passing run does not establish a case whose check was not observed. Apply **Request cases**, **Judge the captures** and **Not shown** below before step 3.
3. Before returning, reconcile the table against the charter or bounded plan and the receipts: every case or requested item accounted for, verdicts and run IDs copied, and pointers that support the observations. Add a coverage line naming covered, partial and not covered items with reasons, including what was withheld, unsupported, unsafe, trimmed or unreached. Count each case once. Never infer an overall feature PASS.
4. Draft one local defect report per app defect supported by verified run evidence or an independently witnessed manual observation. An unverified receipt alone never supports an app defect or defect draft, even if it claims FAIL. If attribution is still pending, name the evidence needed instead. For supported defects, give the reproducible user journey, expected and actual behavior, environment, case and verified run ID or manual observation ID, privacy-safe evidence and its limits. Do not file an issue. Keep these drafts separate from QaReN tool feedback, which has its own [Feedback skill](../feedback/SKILL.md).

| Case ID / class | Expected | Actual | CLI verdict | Run ID | Evidence | Triage / next step |
|---|---|---|---|---|---|---|

For each manual item, name the step, expected and observed facts, its manual outcome and observation ID, and the CLI run ID if one applies. Keep manual attribution, unobserved intervals and verified window totals separate from a CLI result; retain limitations on both. Mark a failed route as observed failure; an untested or unevidenced route is not covered.

Keep one local report artifact with the table and return its location and the coverage result, or return the full report directly. Return any local defect draft locations. A short summary is not a substitute for the table. Nothing is posted as part of Report; [using-qaren](../using-qaren/SKILL.md) owns the publication confirmation boundary. Carry forward Scope's silence about a missing project profile.

For a review finding run before and after its fix, take the conclusion, the clip rules and the reuse offer from [the reproduce route](../using-qaren/SKILL.md#reproduce-a-review-finding) and count the finding as one case.

## Request cases

A request case counts as covered only when its own observable outcome was checked and every `Fail` or `Delay` line it planned shows the expected total in the receipt's `ledger.request_faults`, matched by plan line: exactly the planned count for `the next N`, at least one for `every`. A zero or missing total, or a refusal that leaves the total unknown, makes the case not covered; give the planned and observed numbers. A total says how many requests were shaped, not which tap started them, nor when a late failure reached the app. A failure after leaving needs its outcome checked after the step that left; a duplicate-write claim still needs the attempt witness that [Plan's request count](../plan/SKILL.md#write-a-plan) asks for.

## Judge the captures

Look at every verified capture you may open under Triage's provenance and privacy rules, on every row, not only layout cases. Text or a picture that is cut off, cropped, covered by something else or overlapping something else is a **layout finding**: add a row with the case ID, the capture pointer and what is wrong, in state `open`. It stays open until the user accepts it in their own words; then mark it `accepted by user`. A `✓` check that passed does not close it, because a literal check matches the accessibility text, and only on iOS also fails on text cut off with an ellipsis. A layout finding never changes the CLI verdict. Withheld or missing media leave the capture `not judged`, named in the coverage line.

## Not shown

Copy the charter's Not shown table under its own heading after the case table. Accept only a reason from [Scope's list](../scope/SKILL.md#not-shown-reasons); a row with any other reason, or none, is reported as `untyped reason` and counted not covered. A unit test counts as cover only when the row names its file, its test and the exact combination it asserts, and you read that assertion through Scope's source-search boundary at the tested revision and it asserts that combination. Label such a row `unit test only, not shown on device`; otherwise it is not covered. A test name alone is never cover. Copy the charter's Waiting table after it: a waiting case is not covered, and its row names what it waits on. Count the rows of the selected, Waiting and Not shown tables against the charter's budget line; where they differ, say so in the coverage line. The coverage line gives selected, shown, waiting and Not shown counts separately: a selected case that was refused, unreached or not observed is not covered, never Not shown.
