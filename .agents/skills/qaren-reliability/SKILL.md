---
name: qaren-reliability
description: Apply QaReN's product reliability rules when triaging run failures, designing recovery, changing timeouts, or validating a user journey.
---

# QaReN reliability

## 1. Principle

QaReN must reach the app and give a verdict about the app. Everything between invoking QaReN and testing the app is QaReN's responsibility. A failure caused by the run, rather than by the app's behavior or the plan, is a product reliability bug even when the trigger is outside QaReN.

## 2. What QaReN owns

| Area | Conditions to handle |
| --- | --- |
| Host | Load, slow or full disks, sleep, stale or orphaned processes, and other lanes' simulators, Metro servers, build locks and builds. |
| Device | Boot and warm-up, locale and keyboard state, leases, foreign drivers, stuck system dialogs, and device state left by earlier tools. |
| Toolchain | Dependencies, native build selection and caching, bundling and Metro binding (including IPv4 and IPv6), ports, dev-client manifests and runtime fingerprints, app connection and debugger attach. |
| Startup | Development overlays and menus, launch promos or interruptions, loading states and screens still settling. |
| Lifecycle | Cancellation, timeout, interruption or crash in any phase; retiring the run's own lease, worktree, runner, Metro and app without interfering with foreign resources. |
| Evidence | Recorder stalls, dropped frames, and withheld media; keep enough privacy-safe logs and receipt detail to explain the outcome. |
| Diagnosis | Name the actual cause and what was already tried. A dead end or wrong-cause refusal is itself a reliability bug. |

### Timeouts follow progress

- Distinguish a stall (no measurable progress in a bounded idle window) from slow work (build output, bundle progress, manifest attempts or install bytes). Let progress continue up to a generous hard ceiling. Rejecting work still making progress merely because a fixed budget expired is a reliability bug.
- Size each phase's budget from prior runs on that project and machine, with headroom. On a first run, start generously and account for project size and host load. Offer a measured per-project override for unusual apps, not a required tuning step.
- On timeout, report the phase, budget, elapsed time, last observed progress and suggested next budget. When a client imposes a short deadline, remove the source of the delay rather than assuming a fast host.

## 3. What needs a different answer

- App behavior is the verdict. Report a real app defect as such, not as a run failure.
- A wrong or impossible plan step needs the exact suggested plan edit, not a vague refusal.
- A prerequisite only the user can supply, such as a credential or license, needs a specific preflight refusal before expensive work.

## 4. Required response, in order

1. **Prevent:** check prerequisites and adverse conditions in preflight, before dependency installs, builds or warm-up.
2. **Recover:** try automatically on resources QaReN owns, with a fixed attempt count and time limit. Do not touch foreign resources; identify their owner instead.
3. **Refuse:** if recovery cannot succeed, stop early with a specific code, the true cause, what was tried and the owner of any foreign resource. Give the caller a privacy-safe next action: a supported command, setting, retry condition or precise question.
4. **Clean up:** QaReN owns teardown on every outcome. Prove retirement and never report clean on uncertainty. Retain the claim and report what is still owed when ownership or teardown cannot be proved; an explicit inspection hold also leaves cleanup owed.

A manual workaround can unblock a run but never resolves a product reliability bug. Record the missing automatic behavior as a product issue alongside any temporary workaround.

## Product decisions

- **Real user journeys.** Tap, type, scroll and go back as a user would. Do not deep-link, navigate programmatically or clear state to skip the journey. Walk to the starting screen or fail the inaccessible step.
- **Own the core QA path.** Prefer stable primitives (`adb`, XCTest, `simctl`, CDP, Metro and Expo) to external automation middleware. Keep run ownership in the Rust CLI and screen and React-tree work in the TypeScript child.
- **Escalate from least destructive.** Retry once conditions warrant it and the budget allows, then consider restarting the owned app, Metro or runner; restarting the selected device; rebuilding; and finally `qaren cleanup` followed by a fresh prepare. Skip inapplicable rungs, honor ownership, and obtain consent before destructive actions that require it.
- **Do not freeze on a deviation.** Wait briefly for a late target, then take an evident forward action or recover onto the plan when its intent and safety allow. If neither works, report the reached state and the next step. Preserve the app and Metro for inspection when the run records an inspection hold; otherwise keep the evidence and use normal teardown.
- **Work on busy machines.** Load alone is neither a refusal nor a reason to require a quiet host. Retry within budget based on observed progress; use the owned process, Metro readiness, installation receipt and exact target as readiness evidence.
- **Default to dev mode.** Strict privacy mode is opt-in in the app config. Document behavior in both modes when changing input capture, media withholding or speed. The default does not disable secure-field and secret protections; follow the [video privacy contract](../../../packages/qaren-cli/README.md#video-publication).

Use [QaReN device runs](../qaren-device-run/SKILL.md) for interpreting actual refusals and verifying cleanup.
