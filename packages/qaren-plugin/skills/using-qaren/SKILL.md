---
name: using-qaren
description: "Entry point for QaReN: QA a React Native app on the simulator with the qaren CLI. Use when the user wants to test a feature, write a QA plan, check the working tree or QA a pull request."
---

# Using QaReN

QaReN walks a Markdown QA plan on the iOS simulator, or with `--platform android` on a booted emulator or one USB-connected phone (see [Check a plan](https://github.com/Lykhoyda/QaReN/blob/develop/packages/qaren-cli/README.md#check-a-plan)), like a user would and returns a PASS, FAIL or REFUSED receipt with the run's evidence at the artifact paths in its receipt. Run every command from the app's root directory.

| The user wants to | Do |
|---|---|
| set up or use QaReN for the first time, or `qaren` is not found, or `.qaren/config.yaml` is missing | follow [Setup](../setup/SKILL.md) (`/qaren:setup`), except for the Discover and plan-only routes below |
| test a feature or change in the working tree, or QA a pull request | start with Scope below, then Plan, run, Triage and Report |
| write a plan only | start with Scope and stop after Plan; a plan request is not permission to run it |
| run a selected plan, smoke check or exact rerun | start with Scope and use Plan's run gate without adding cases, steps or checks |
| follow a run | apply the Setup route above if needed, then `qaren watch --latest` |
| see saved blocks | apply the Setup route above if needed, then `qaren actions list` |
| map the app for QA, or create or update the QA profile or a playbook | follow [Discover](../discover/SKILL.md) (`/qaren:discover`), never Setup first: when the app is not set up or `qaren` is not found, Discover asks before it starts Setup or installs the CLI |

## Run the QA stages in this session

Start QA requests with Scope even when Setup is needed. Load each linked skill and use its full instructions, not just its name or description. When the host exposes skill invocation, invoke the QaReN skill by name (for example `qaren:scope` in Claude Code), not a similarly named skill from elsewhere. Otherwise read the linked file from this plugin. Keep the handoffs in the current session and continue without a user prompt between stages unless a prerequisite or permission is missing.

1. [Scope](../scope/SKILL.md). Pass the app root, feature/diff/PR target, kind of request and allowed effects. On a QA path, load Scope and follow its trust check before any content diff, `.qaren` listing, narration or plan selection. The target for a PR comes from Scope, not a bare diff of this checkout. Carry its charter or the explicitly bounded request forward.
2. [Plan](../plan/SKILL.md). After Scope, apply the Setup route above before planning a requested run. Follow Setup's own prerequisites and approval steps; it does not widen the requested QA cases or lift a write restriction. Carry Scope's trusted facts and limits into Plan. For a plan-only request, skip Setup and return the actual plan paths and manual or unmet items without a QA walk. Otherwise launch only final plans that pass Plan's pre-run gate.
3. Run under the CLI. From the app root use `qaren check --plan-file <plan-path> --json` for the working tree, or `qaren pr <number> --plan-file <plan-path> --json` for the named pull request. Use the resolved binary and applicable options below. Keep the actual plan, exit status, receipt and evidence references for every attempt. The CLI executes and judges the run.
4. [Triage](../triage/SKILL.md). Pass the plan, scope, receipts and their evidence. Continue straight to Report after a pass; for each non-pass, keep the attributed cause and next step or the explicit unresolved stop.
5. [Report](../report/SKILL.md). Deliver one QA report with the charter or plan-only scope, all receipts and the coverage limits. Do not publish from this flow. `qaren publish <run-id>` remains a separate opt-in action: only when the user asks and confirms the specific pull request, plan and recording may be posted there.

## Run options

For a packaged plugin, resolve CLI presence with the verify-only check in [Setup step 1](../setup/SKILL.md#1-cli) before deciding it is missing. For a plugin loaded from a checkout, use that step's source runtime check. A PATH binary that resolves to the loaded checkout's matching source runtime and prints exactly `qaren <version>-dev.<12-char-commit>` satisfies presence. Use that binary throughout even if SessionStart says the release is missing; do not install or switch to the release. A path or version mismatch does not satisfy presence.

For iOS, `check` and `pr` use the one booted simulator. If none or several are booted, pick the device as the `setup` skill does and append its `--device` or `--boot-device --device` flags. For Android device selection, follow [Check a plan](https://github.com/Lykhoyda/QaReN/blob/develop/packages/qaren-cli/README.md#check-a-plan).

To test the release build already installed on an iOS simulator or Android emulator, run `qaren check --installed-app --plan-file <plan-path> --json`, adding `--platform android` for an emulator with a universal release APK. Quote each action target by `testID` or exact visible label and write checks as quoted `✓` literals. Plan every app screen on the path, including sign-in if needed. Follow [Test an installed release build](https://github.com/Lykhoyda/QaReN/blob/develop/packages/qaren-cli/README.md#test-an-installed-release-build) for the native evidence and privacy limits.

When a journey must keep the app's in-memory state across two plans on iOS, such as two users signing in one after the other, run the second plan with `qaren check --continue-from <first-run-id> --plan-file <plan-path> --json`. Export every `QAREN_INPUT_<NAME>` the first run used, with the same values; a `CONTINUATION_INPUTS_MISSING` or `CONTINUATION_INPUTS_CHANGED` refusal names the input to fix. A `CONTINUATION_UNPROVEN` refusal names why the kept app could not be proven; add `--relaunch-if-unproven` only when the user accepts a fresh launch. When the first run typed or saw private text, the second runs without Jev and withholds media, so write its steps as literals; a `JEV_WITHHELD` refusal means a step needed a judgment. Follow [Continue a check on the kept app](https://github.com/Lykhoyda/QaReN/blob/develop/packages/qaren-cli/README.md#continue-a-check-on-the-kept-app).

For unattended `check` pass `--no-hold` or set `CI`; `pr` uses normal teardown. For a cold `check` or `pr`, follow the resident `sh` pattern in [Setup step 6](../setup/SKILL.md#6-run) with the actual invocation. Keep the calling shell alive until it saves the exit status, keep the receipt, and observe progress in bounded polls. Never background `qaren` directly or cut off a progressing build at the host tool timeout. If status is uncertain, investigate the existing run rather than substituting another.
