---
name: using-qaren
description: "Load this skill before running a selected QaReN plan once with qaren check or qaren pr, even if the request is exact. Also use for feature QA, writing a QA plan, checking a working tree or pull request, interpreting a receipt, diagnosing a refusal, or reporting QA coverage for a React Native app on an iOS simulator, an Android emulator, or a USB-connected Android phone."
---

# Using QaReN

QaReN walks a Markdown QA plan on the iOS simulator, or with `--platform android` on a booted emulator or one USB-connected phone (see [Check a plan](https://github.com/Lykhoyda/QaReN/blob/develop/packages/qaren-cli/README.md#check-a-plan)), like a user would and returns a PASS, FAIL or REFUSED receipt with the run's evidence at the artifact paths in its receipt. Run every command from the app's root directory.

| The user wants to | Do |
|---|---|
| interpret a receipt, diagnose a refusal, suggest a correction or report existing results | start at [Triage](../triage/SKILL.md), then [Report](../report/SKILL.md); no Setup or dispatch for receipt-only work |
| test a feature, working-tree change, branch or PR | start with Scope below, then Plan, run, Triage and Report |
| write a plan only | start with Scope and stop after Plan; a plan request is not permission to run it |
| run a selected plan once, smoke check or exact rerun | start with Scope, use Plan's run gate without adding cases, steps or checks, then Triage and Report after the one requested attempt |
| set up or use QaReN for the first time, or `qaren` is not found, or `.qaren/config.yaml` is missing | follow [Setup](../setup/SKILL.md) (`/qaren:setup`) when the selected route calls for it |
| follow a run | apply the Setup route above if needed, then `qaren watch --latest` |
| see saved blocks | apply the Setup route above if needed, then `qaren actions list` |
| map the app for QA, or create or update the QA profile or a playbook | follow [Discover](../discover/SKILL.md) (`/qaren:discover`), never Setup first: when the app is not set up or `qaren` is not found, Discover asks before it starts Setup or installs the CLI |

## Run the QA stages in this session

Load the first skill for the selected route before acting. Invoke the shipped skill by name where supported (`qaren:scope`, `qaren:plan`, `qaren:triage`, `qaren:report` in Claude Code). Otherwise read its linked file from this plugin. An exact command, capture instructions, or a request for a short answer does not replace these handoffs. Continue without a user prompt between stages unless a prerequisite or permission is missing.

1. [Scope](../scope/SKILL.md). Start new QA and plan requests here even when Setup is needed. Pass the app root, target, request kind and allowed effects. Complete Scope's trust check before any content diff, source search, `.qaren` listing, narration or plan selection. Carry the saved charter path, with its budget line and Not shown table, or the exact bounded request and the trusted constraints forward.
2. [Plan](../plan/SKILL.md). For a requested run, handle Setup after Scope when needed; it does not widen testing or lift write limits. Load Plan with Scope's handoff before drafting, selecting or returning any plan, even when the user asks for Markdown only. Require Plan's [final plan gate](../plan/SKILL.md#final-plan-gate) on what you will return or run. For plan-only requests, skip Setup and return the gated plan paths and unmet or manual items without a walk. For a run, require Plan's case mapping or exact-plan handoff before dispatch.
3. Run under the CLI. From the app root use `qaren check --plan-file <plan-path> --json` for the working tree, or `qaren pr <number> --plan-file <plan-path> --json` for the named pull request. Use the resolved binary and applicable options below. Keep the actual plan, observed exit, JSON receipt and evidence references for every attempt. The CLI executes and judges the run.
4. [Triage](../triage/SKILL.md). Load it after every attempt, including an exact-plan refusal, to bind the receipt to the actual plan and evidence. Keep the attributed cause and next step or explicit unresolved stop for each non-pass. A supplied receipt starts here without any new run.
5. [Report](../report/SKILL.md). Load it before returning results. Deliver one report joined to the charter or plan-only scope, plans, all receipts and evidence. Do not publish from this flow. `qaren publish <run-id>` remains a separate opt-in action: only when the user asks and confirms the specific pull request, plan and recording may be posted there.

## Run options

For a packaged plugin, resolve CLI presence with the verify-only check in [Setup step 1](../setup/SKILL.md#1-cli) before deciding it is missing. For a plugin loaded from a checkout, use that step's source runtime check. A PATH binary that resolves to the loaded checkout's matching source runtime and prints exactly `qaren <version>-dev.<12-char-commit>` satisfies presence. Use that binary throughout even if SessionStart says the release is missing; do not install or switch to the release. A path or version mismatch does not satisfy presence.

For iOS, `check` and `pr` use the one booted simulator. If none or several are booted, pick the device as the `setup` skill does and append its `--device` or `--boot-device --device` flags. For Android device selection, follow [Check a plan](https://github.com/Lykhoyda/QaReN/blob/develop/packages/qaren-cli/README.md#check-a-plan).

To test the release build already installed on an iOS simulator or Android emulator, run `qaren check --installed-app --plan-file <plan-path> --json`, adding `--platform android` for an emulator with a universal release APK. For a build installed on a connected physical iPhone, add `--device <iPhone UDID> --team <TEAMID>`; there the plan may only hold quoted checks, waits and person steps. To check that plan before the device is connected, add `--dry-run` to the same command: result `planned` (exit 0) means the flags, config, team and plan pass, and a refusal is the one the run would give. It is not a test result. To have a person act in an installed-app run, write `Ask the person to "<action>" and wait for "<text only the next screen shows>" within 90 s` (60 s by default, 5 to 120 s); QaReN shows the request on stderr and in `qaren watch` when the step starts, so tell the person before the run where to look. Quote each action target by `testID` or exact visible label and write checks as quoted `✓` literals. Plan every app screen on the path, including sign-in if needed. Follow [Test an installed release build](https://github.com/Lykhoyda/QaReN/blob/develop/packages/qaren-cli/README.md#test-an-installed-release-build) for the native evidence and privacy limits.

When a journey must keep the app's in-memory state across two plans on iOS, such as two users signing in one after the other, run the second plan with `qaren check --continue-from <first-run-id> --plan-file <plan-path> --json`. Export every `QAREN_INPUT_<NAME>` the first run used, with the same values; a `CONTINUATION_INPUTS_MISSING` or `CONTINUATION_INPUTS_CHANGED` refusal names the input to fix. A `CONTINUATION_UNPROVEN` refusal names why the kept app could not be proven; add `--relaunch-if-unproven` only when the user accepts a fresh launch. When the first run typed or saw private text, the second runs without Jev and withholds media, so write its steps as literals; a `JEV_WITHHELD` refusal means a step needed a judgment. Follow [Continue a check on the kept app](https://github.com/Lykhoyda/QaReN/blob/develop/packages/qaren-cli/README.md#continue-a-check-on-the-kept-app).

For unattended `check` pass `--no-hold` or set `CI`; `pr` uses normal teardown. For a cold `check` or `pr`, follow the resident `sh` pattern in [Setup step 6](../setup/SKILL.md#6-run) with the actual invocation. Keep the calling shell alive until it saves the exit status, keep the receipt, and observe progress in bounded polls. Never background `qaren` directly or cut off a progressing build at the host tool timeout. If status is uncertain, investigate the existing run rather than substituting another.
