---
name: report
description: "Turn QaReN receipts and manual observations into one coverage report. Use for feature QA, an exact-once attempt, or existing receipts with no charter (plan-only coverage)."
---

# Report a QaReN round

Start with [Triage's handoff](../triage/SKILL.md), the receipts and verified artifacts, and the charter and case mapping if there is one. When the request is a plan or receipt with no charter, label coverage **plan-only**. Do not invent feature cases, refuse to report or start a run. Use Triage's receipt-only boundary for any non-pass without attribution.

1. Apply Triage's [receipt provenance rules](../triage/SKILL.md#verify-receipt-provenance) even when Report is loaded directly. Use privacy-safe verified pointers only; don't expose raw values or substitute withheld media. For a verified receipt, list its safe path, observed exit, `run_id`, `result`, `recipe` outcome when present and cleanup status; for a non-pass, quote `failure.code` and `failure.next_action` verbatim when safe to disclose. Keep Triage's diagnosis and proposed change separate from the CLI's words. For an unverified receipt, put any supplied outcome in the Actual column as an unverified claim. Omit its actionable pointers and commands. Do not use its claims for the CLI verdict, run ID, overall result or coverage count. Without verified run evidence, mark the verdict and run ID as none. Without an independently supported observation, mark the case not covered.
2. Write one table with the columns below, one row per charter case, including manual and unrun cases. Join each row via the case mapping to the actual plan check, receipt and evidence for the observation, not just to an overall run summary. For plan-only coverage use actual plan items, including the verified refused line and unreached items. Only the CLI supplies a verdict; mark a row with no supported verdict or run ID accordingly. A passing run does not establish a case whose check was not observed.
3. Before returning, reconcile the table against the charter or bounded plan and the receipts: every case or requested item accounted for, verdicts and run IDs copied, and pointers that support the observations. Add a coverage line naming covered, partial and not covered items with reasons, including what was withheld, unsupported, unsafe, trimmed or unreached. Count each case once. Never infer an overall feature PASS.
4. Draft one local defect report per app defect supported by verified run evidence or an independently witnessed manual observation. An unverified receipt alone never supports an app defect or defect draft, even if it claims FAIL. If attribution is still pending, name the evidence needed instead. For supported defects, give the reproducible user journey, expected and actual behavior, environment, case and verified run ID or manual observation ID, privacy-safe evidence and its limits. Do not file an issue. Keep these drafts separate from QaReN tool feedback, which has its own [Feedback skill](../feedback/SKILL.md).

| Case ID / class | Expected | Actual | CLI verdict | Run ID | Evidence | Triage / next step |
|---|---|---|---|---|---|---|

For each manual item, name the step, expected and observed facts, its manual outcome and observation ID, and the CLI run ID if one applies. Keep manual attribution, unobserved intervals and verified window totals separate from a CLI result; retain limitations on both. Mark a failed route as observed failure; an untested or unevidenced route is not covered.

Keep one local report artifact with the table and return its location and the coverage result, or return the full report directly. Return any local defect draft locations. A short summary is not a substitute for the table. Nothing is posted as part of Report; [using-qaren](../using-qaren/SKILL.md) owns the publication confirmation boundary. Carry forward Scope's silence about a missing project profile.
