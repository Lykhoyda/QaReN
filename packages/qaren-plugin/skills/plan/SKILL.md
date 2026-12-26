---
name: plan
description: "Select saved QaReN recipes, draft missing journeys or a requested plan-gap correction, and gate the final plan before handoff or dispatch. Start with Scope if the trusted handoff is missing."
---

# Plan a QaReN round

Require the app root, target, request kind, saved charter path or bounded request, and the trusted facts, input names, write limits and applicable prerequisites from [Scope](../scope/SKILL.md). If they are missing, load and complete Scope before reading or searching app files, selecting a recipe or drafting, including when a user asks for a draft correction without a run. Use [Scope's source-search boundary](../scope/SKILL.md#search-feature-source) for every source lookup. Take the run mode and platform from [the entry's run options](../using-qaren/SKILL.md#run-options), including the native-only contract for an installed release and the scenario the user named for a mocked check.

Before dispatch for feature/change QA, keep a local case mapping beside the charter, outside executable Markdown: case ID, selected recipe/block/draft path and observable check, each planned `Fail`, `Delay` or `Answer` line with its count, or manual/unreachable with a reason. For a case Plan finds it cannot reach, or one that turns out to wait on a prerequisite, change its state in the charter folder's `cases.md`, run [Scope's check](../scope/SKILL.md#check-the-charter) on it again until its last line starts with `OK.`, move the row to the Not shown table with a reason from [Scope's list](../scope/SKILL.md#not-shown-reasons) or to the Waiting table, and rewrite the budget line from the check's last line. Keep the saved-recipe comparison with it: what matched, which journeys are missing, or that no recipe matched. A `write-and-read-fail` case maps two lines, one for the write and one for its follow-up read, both in the failure kind the case names, each sized under **Fail and delay requests**. The case mapping goes to Report, not just into deliberation.

To reproduce a review finding, write one plan of the correct behavior as [the reproduce route](../using-qaren/SKILL.md#reproduce-a-review-finding) says and gate it at both commits.

## Saved plans

For an explicitly selected plan, a smoke-only request or an exact rerun, keep the requested scope. For general feature or change QA, run `qaren plans --json`, read the matching recipe and compare its actual steps with the applicable coverage under **Write a plan**. Use only value-free `qaren actions list --json` metadata when block discovery is needed. Never open files under `.qaren/actions/` or run `qaren actions show`: raw saved blocks can contain literal typed values. Compare canonical saved Markdown plans, not block payloads. Retain applicable, tested block headings and steps for CLI-managed reuse; do not invent invocation syntax. Prefer recipes that work on the selected platform. Run a recipe as written when it covers the request.

Draft missing journeys in a temporary plan outside `.qaren/plans/`, reusing the source and applicable steps from the recipe. Put every new or corrected executable draft in a session-owned temporary directory outside the tested app's checkout. Verify the resolved directory is outside the checkout before writing; do not use a relative output path in the app. Join blocks only when the previous block's actual end screen satisfies the next block's start condition. Otherwise run the journey separately with its normal user setup. If no recipe matches, draft all applicable journeys. If the CLI is unavailable for a plan-only request, draft from source and state that saved-plan selection could not be verified. The CLI saves fully passing plans and maintains recipe status. Do not write, edit or mark files in `.qaren/plans/` yourself.

## Final plan gate

**Before writing, returning or running an executable plan**, including plan-only requests, corrections, smoke checks and exact or saved-plan reruns, use Scope's [write classification](../scope/SKILL.md#recognize-writes). Inspect the actual steps against trusted **Writes never to run**, playbook **Never do**, and the writes the user authorized. Check whether the execution path can repeat a write. The ordinary walker can dispatch a press twice after inconclusive readback. If only one deliberate mutation is authorized, leave its action (for example Save) out of executable Markdown, even in a draft for later. Stop the automated journey before the mutation. Put that action and any steps that depend on it in a separate manual item, not in the plan with a warning. For an exact recipe that includes that mutation, withhold the recipe without altering it. Use one witnessed manual tap only when execution is authorized, with authorized capture already active if counting. If that path is unavailable, leave the write unexecuted. Inspect the independent attempt witness before any recovery. Never make real production writes, repeat a mutation speculatively or clear data to retry.

Before handoff to [using-qaren](../using-qaren/SKILL.md), check the exact output path and plan contents against this gate, including corrected drafts. Carry applicable **Needs from the user** and **Never do** constraints into the gate. Check the platform, required inputs and other prerequisites as well as writes. Use the actual starting state when selecting or joining journeys; the CLI still checks `starts on:` for an exact plan. If a prerequisite is missing, name it and do not run. Return the gated plan paths and case-to-plan/manual mapping, with any withheld items. Only dispatch when a run is in scope; for a plan-only request, stop here.

## Write a plan

1. Read the feature's screens through [Scope's source-search boundary](../scope/SKILL.md#search-feature-source) for `testID`s and visible labels.
2. Write one `###` block per user journey under `## QA`: numbered user actions such as `Tap "…"`, `Double tap "…"` (iOS only; two taps about a third of a second apart, for a control that must act once on a repeated tap), `Fill "…" with "…"` (or `Fill "…" with input PASSWORD` for a credential the user sets as `QAREN_INPUT_PASSWORD`; never put a real credential in a plan), `Wait for "…" to appear`, `Sign "…"` on a signature pad (follow it with the step it unlocks, such as `Tap "Continue"`), scroll (`Scroll right until "…"` or `Swipe left until "…"` for a row or carousel that scrolls sideways) and back, with `✓ "…"` checks of what the user should then see (a literal `✓ "…"` matches the accessibility text the app exposes; on iOS it then fails with `TEXT_CUT` when the text is drawn cut off with an ellipsis, so for text the app cuts on purpose quote the part it draws; text clipped without an ellipsis, and any cut text on Android, with `--installed-app` or under a withheld screenshot, still passes, so check it in the step screenshot) and `✓ "…" is not on screen` for what must be gone, after a line naming that screen; open a block that continues a journey with `starts on: <testID or text>`.
   To record a retry message or a save that lands late, put `Fail the next POST request to "/save" with status 503` (or `with a network error`, or `Delay the next request to "/save" by 4 seconds`) before the step that sends it; iOS development builds only, see the [request fault contract](https://github.com/Lykhoyda/QaReN/blob/develop/packages/qaren-cli/README.md#fail-or-delay-an-app-request). Size each such line under **Fail and delay requests** below.
   To show a state the test account cannot hold, such as a filled list, an empty state or one specific response, put `Answer the next GET request to "/items" with fixture "three-items.json"` (add `with status 404` for another status) before the step that sends the request, and a later `Answer` line to change it mid-walk. The file sits in the app's `.qaren/fixtures/`; see the [request fixture contract](https://github.com/Lykhoyda/QaReN/blob/develop/packages/qaren-cli/README.md#answer-an-app-request-from-a-file). Never create or edit a fixture unless the user asks, use invented data only, and quote every target and check in that plan. Such a run keeps no screenshots or video, so keep cases that need a picture in another plan.
   When a step restarts an Android app on purpose, put the exact line `Wait for the app to restart` directly after that Tap, dialog step, Wait or check; without it the check fails with `APP_PROCESS_CHANGED`. An installed release build comes back, and so does a development build on Expo SDK 51 to 55 or 57 and later. On Expo SDK 56 a development build without a default address for this run's Metro stops in the dev launcher and the line fails, so plan that journey for an installed release build. See the [restart line contract](https://github.com/Lykhoyda/QaReN/blob/develop/packages/qaren-cli/README.md#restart-the-app-on-android).
   For input echoes and optional `Expect input NAME on screen` declarations, follow the [runtime-input hash protections](https://github.com/Lykhoyda/QaReN/blob/develop/packages/qaren-cli/README.md#runtime-inputs).
   `Expect field "testID" on screen` [asserts a control is present](https://github.com/Lykhoyda/QaReN/blob/develop/packages/qaren-cli/README.md#field-presence-assertion) without reading its value.
   In dev default and `video: strict`, runtime inputs default to SECRET. Explicit `(test-pii)` opts in to TEST-PII; `(non-secret)` is the older spelling of `(test-pii)` and also means TEST-PII. For secure-field promotion, readback, log redaction, media withholding and the limits on undeclared on-screen data, follow the [runtime-input tier contract](https://github.com/Lykhoyda/QaReN/blob/develop/packages/qaren-cli/README.md#runtime-inputs) before annotating a Fill. Apply the [media policy](https://github.com/Lykhoyda/QaReN/blob/develop/packages/qaren-cli/README.md#video-publication) in both modes.
3. Quote every action target, preferring `testID`s over labels. For `✓` checks, choose visible text according to [Plan checks and screen evidence](https://github.com/Lykhoyda/QaReN/blob/develop/packages/qaren-cli/README.md#plan-checks-and-screen-evidence).
4. Read in source every conditional screen the flow can insert on the path, such as form validators, required fields, profile-completion and verification screens, and plan a step for each one.
5. Use literal fills only for public values supplied by the user or documented as test data. Use named runtime inputs for private values. Ask for missing test data before running. Never invent or guess a value.
6. Use unquoted phrase steps only when `TYPESAFE_API_KEY` is set; without it they refuse.
7. Reach the midway state through ordinary taps, typing, scrolling and Back. Never shortcut setup with a link, direct navigation, app-state reset or injected command. Use an in-app link control when that link is the exit under test. An externally launched link is a separate manual exit.


1. **Leave and reopen**. For every flow that can be left partway, including a read-only flow, draft a separate journey for Back, each applicable alternate exit (such as a tab or Retry's Home link), and background or process exit where relevant. Record the actual departure, arrival and re-entry control or OS return. Check the specified fresh or resumed state. On an attended test device with no automated walk running, witness an external link tap at its origin, an OS background and return, or termination and a new process launch. A later heading alone proves only the screen.

   Establish a baseline before exit and check an independent attempt witness across exit, re-entry and the defined follow-through before another deliberate tap. Use a persistent counter that advances on *every* relevant dispatch, including failed or idempotent attempts, or a complete authorized count of those starts. For Retry, first observe the intentional submit finish and account for its attempts. A persistent screen witness can cover attempts during startup before network capture attaches. Report that network interval as unobserved. A later log cannot fill the gap. Without an attempt witness, report the side effect as unobserved. When only the record stayed the same, report “record unchanged; submit attempt unobserved.”

   Give Back, the in-app Retry link and the externally launched link their own verdicts, even for the same URL. A button that demonstrably fails to leave is a failed route. Mark an untested or unevidenced route “not covered” with the reason, and explain inapplicable routes.
2. **Spelling variants**. When a save compares a field with a known value, start each journey from the same initial record. Test the original, a case change, an inner-spacing change and a documented abbreviation where applicable, one change per journey. For each, check exact entry and the specified match, rejection or save using fixed outcome labels.

   For private comparisons use a separately supplied, named runtime input for each journey, for example `Fill "qa-save-street" with input CMP_CASE`. The owner sets each matching `QAREN_INPUT_<NAME>` before the run. Ask for missing inputs. Never derive variants from a seed, stored value or screen text, or copy values into plans, checks, notes or evidence. Use value-free exact-entry facts or a public category that independently identifies the exact entry.

   Grade the comparer and the keyboard mechanism separately. An exact verified Fill can cover comparison. A case-normalized or unverified Fill earns no variant credit without an independent exact-entry witness. A `keyboard` or `clear-type` rung alone cannot prove key events. Android can report `keyboard` for accessibility `ACTION_SET_TEXT`. Handler-set and already-set values alone provide no keyboard proof either. If typing behavior matters and the mechanism is unproven, witness actual manual keyboard entry.
3. **Request count**. Add a separate *manual request count* for each applicable method and endpoint alias only with an authorized, local metadata-only source. Define the expected number of request starts, the action window and its follow-through in advance. Use one observation across endpoints where possible. For a single authorized write, apply the pre-run gate above.

   In dev default and `video: strict`, decline a source **before opening it** if using it could expose private URLs, headers, credentials, values or bodies. Prefer approved public selectors or local endpoint aliases. Never forward raw URLs, request IDs, headers, payloads, body panels, exports or unclassified identifiers. Strict media handling cannot control an external debugger's body cache. If no safe source exists, record “request count unverified” with a value-free reason and continue screen QA.

   Verify the app/runtime, the source's start-event semantics and a known positive control on that source for each endpoint, including for an expected zero. Start capture before the deliberate tap or exit. Keep it continuous through completion and the defined follow-through, then close before another action. For failed Save followed by reopen, keep one capture across both intervals. Account for the intentional starts before exit and assign starts to each side only with attributable evidence. Host receipt time alone cannot assign a late start.

   Record actual taps, observation scope, method and alias, expected and observed integer counts, and the run or local observation ID. A proven two starts for one expected start after one witnessed dispatch is a manual finding. With two dispatches or an uncertain retry, retain a proven window total and mark single-tap attribution unverified. Likewise retain only the proven total if the split is uncertain. A gap, reconnect, target change or missing start coverage leaves the affected counts unverified. A screen pass, server receipt, setup announcement or empty buffer cannot establish a start count. Report the ordinary QaReN result independently.

For example, this screen-only journey starts at Home with a clean synthetic record, fail-first off and repeatable test writes authorized. The Retry link is the exit under test. Closed counter labels distinguish `[1]` from `[10]` in a quoted substring check.

```markdown
## QA

### Leave Retry through its Home link and reopen the form

1. Scroll down until "home-save-lab-qa-btn"
2. Tap "home-save-lab-qa-btn"
3. Tap "qa-save-fail-first"
4. Fill "qa-save-street" with "Main Street 6"
5. Tap "qa-save-submit"
✓ "Save failed"
✓ "Save attempts: [1]"
✓ "Local result: [unchanged]"
6. Tap "qa-save-home-link"
✓ "Welcome"
7. Scroll down until "home-save-lab-qa-btn"
8. Tap "home-save-lab-qa-btn"
✓ "Save attempts: [1]"
✓ "Form state: [blank]"
✓ "Local result: [unchanged]"
```

Keep manual OS steps and request notes outside executable Markdown. Hand [Report](../report/SKILL.md) the manual step and independent observation separately from the CLI receipt.

## Fail and delay requests

Use this for every request case in the charter.

1. **Read the retry policy.** Through Scope's source-search boundary, find how the app retries a failed request: a retry library's options, the query layer's retry setting, interceptors and hand-written retry loops. Note it beside the case mapping for each method and failure kind, for example `Retry policy: network error on any method -> 1 retry; status 5xx on GET, PUT, DELETE -> 1 retry; POST and PATCH 5xx -> none (<source path>)`.
2. **Fail enough requests to beat it.** A failure the app retries away never reaches the screen, and a plan that fails only `the next` request can pass while testing nothing. For each endpoint and method, fail one more request than the policy retries for that method and failure kind, so one retry means `the next 2`. Size the write and the read separately. For `write-and-read-fail`, arm both lines before the tap that sends the write:

   ```markdown
   1. Fail the next 2 POST requests to "/items" with a network error
   2. Fail the next 2 GET requests to "/items" with a network error
   3. Tap "quick-add-save"
   ✓ "Could not save. Try again"
   ```

3. **When the count is unknown.** If source does not settle the policy for that method and failure kind, or it needs more than 20, use `every` only in a journey that can end with the rule still armed, such as a check of the failure screen. An `every` rule lasts for the rest of the walk and takes every later matching request ahead of any later rule, so give that journey a plan file of its own unless no later step in the plan sends a request it matches. A journey that needs a later success, such as `retry-after-failure`, waits on the policy: say so in the mapping and to the user, and do not guess a count.
4. **Hold a pending request open.** Put a `Delay` line longer than the screen transition before the tap that sends the request. For `request-slow`, take no other action: check the pending state, then the late result. For `leave-during`, `tap-again` and `tap-other`, add the ordinary Back, close, tab or second Tap while it is pending, and check where the late answer lands. A `Delay` sends the request, so when the late answer must be a failure, use `Fail the next PATCH request to "/address" with status 500 after 10 seconds` (or `with a network error after 10 seconds`) instead: it holds the request, never sends it, then fails it. End that journey with a step that waits for the failure's outcome, such as `Wait for "Could not save" to appear`; a walk that ends first is refused. A quoted Wait lasts at most 15 seconds from its own start, so keep the hold short enough to end inside it; a longer hold fails the Wait and reads as an app failure. An `every` line with `after` also refuses the run if the app reloads during the walk, and a `next` line does too while it still has requests to fail or is holding one, so in a journey that reloads the app, use `next` and let each such line fail all its requests before the reload, or put it after the reload. Use `Double tap` (iOS) only for a same-control repeat with no request to delay. For `tap-during-opening`, when a request still pending holds the new screen's opening, delay it and tap each other control or close as its case names. When no request can be delayed to hold the moment open, such as a screen that opens after its request has answered, the case is Not shown as `needs-burst-tap`.
5. **Retry and re-entry.** For `retry-after-failure`, let the sized rule spend itself on the failure, then tap the app's retry and check success. For `reenter-after-failure`, leave after the failure, come back, and check the old error is gone. For `other-path-after-failure`, let the request fail on one path, then succeed through the other path, and check the old error is gone on both.
6. **Platform and build limits.** Request faults run on iOS simulator development builds and shape only JavaScript `fetch` and `XMLHttpRequest`. When a case needs request shaping it cannot get, it is Not shown: on Android as `android-request-fault`, for a native request as `native-request`, and on an installed build as `outside-qaren`. When the app's own test control reaches the failure without shaping, such as the fail-first switch in the example above, plan the case through that control instead.
7. **The gate still holds.** A `Fail` line never lifts the **Final plan gate**: a write that may reach the server after a lapse, a retry through to success and a second tap on a write are writes, and need the same authorization.
8. **A mocked check takes no request lines.** With `--mock-scenario` a plan that holds a `Fail`, `Delay` or `Answer` line, a late failure included, refuses `MOCK_REQUEST_FAULT_CONFLICT` before the run. Put the request cases in a separate plan for an ordinary check, and name the scenario in the case mapping beside each case the mocked plan covers.

## Optional interruptions

Every plan line runs; a line such as `Accept the dialog if it appears` refuses before the run (see [Plan checks and screen evidence](https://github.com/Lykhoyda/QaReN/blob/develop/packages/qaren-cli/README.md#plan-checks-and-screen-evidence)). For screens that may or may not appear, such as permission prompts or in-app opt-in screens:

- If it appears at a known point on every run, write it there as a step, `Dismiss the permission dialog` or `Tap "<its later button>"`; quote the button exactly as the prompt shows it. Immediately follow that action with a `✓` check of an observable result, before any other action; a later check does not replace this check. For first-launch screens on iOS, use `--fresh-install` only when resetting app data makes their occurrence repeatable and the run does not use `--installed-app`. Reinstalling alone does not establish prompt timing. Follow [Check a plan](https://github.com/Lykhoyda/QaReN/blob/develop/packages/qaren-cli/README.md#check-a-plan) for reset and platform limits.
- When the plan tests granting permission, use an explicit `Allow the permission prompt` step at a known point. For default handling and platform limits, follow the [step recovery contract](https://github.com/Lykhoyda/QaReN/blob/develop/packages/qaren-cli/README.md#step-recovery).
- For an unpredictable in-app pop-up, keep the plan focused on the intended screen using quoted targets or literal checks. Follow the [step recovery contract](https://github.com/Lykhoyda/QaReN/blob/develop/packages/qaren-cli/README.md#step-recovery) for eligible controls, absence guards, the Jev veto, and retry limits.
- For React Native RedBox or LogBox overlays, follow the [development error overlay recovery contract](https://github.com/Lykhoyda/QaReN/blob/develop/packages/qaren-cli/README.md#step-recovery) for dismissal, post-action acceptance and later-overlay refusal. Do not add a dismiss step for it. A plan with a `Fail`, `Delay` or `Answer` line needs no step for the LogBox bar at the bottom of the screen either: QaReN keeps it off during the walk. Only after the app's JavaScript restarts with nothing but used-up `next` lines can it show again, until another such line runs. For the final receipt, go to [Triage](../triage/SKILL.md).
- Recovery does not dismiss a screen opened by a planned press until a later planned item has passed on a complete capture with no decline control, and never while any remaining plan step could target something on that screen. The one exception is a strict in-app permission opt-in, declined once per run under the [step recovery contract](https://github.com/Lykhoyda/QaReN/blob/develop/packages/qaren-cli/README.md#step-recovery). A refusal names why an opt-in was not declined. A planned Tap on a decline control (`Not now`, `Skip`, `Close` and the like) whose own read-back is already a complete app capture with no decline control, no permission opt-in shape and no trace of the tapped label protects nothing, so a cover that arrives after it is recovered as usual.
- Icon-only and localized dismiss controls need an explicit step at a predictable point.
- When you write a step for such a screen, choose the option that changes the least, such as "Not now", "Later" or dismiss, unless the plan tests that choice.

For a predictable opt-in screen, pair the choice with a visible result from the app's source:

```markdown
1. Tap "Not now"
✓ "<visible label on the screen returned to>"
```

The plan grammar is owned by the CLI README's [Check a plan](https://github.com/Lykhoyda/QaReN/blob/develop/packages/qaren-cli/README.md#check-a-plan) section.
