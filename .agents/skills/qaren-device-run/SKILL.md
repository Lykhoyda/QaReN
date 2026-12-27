---
name: qaren-device-run
description: Read and diagnose QaReN device-run refusals, verify run-owned cleanup, or distinguish an Xcode 27 app compatibility gap from a QaReN failure.
---

# QaReN device runs

Follow the [check contract](../../../packages/qaren-cli/README.md#check-a-plan) for setup and run options. Use an authorized exact device and a separate app worktree for an app-side experiment. Do not start a parallel driver or Metro on the same target. Keep the caller alive until the run ends; a vanished caller cancels the run. Keep credentials and raw device logs out of public evidence.

## Read the receipt first

Read `result`, `run_id`, `failure.code`, `failure.phase`, `failure.detail` and `failure.next_action`. Exit `0` means PASS, `1` means FAIL, and `4` is a typed refusal. An uncertain outcome is neither a pass nor proof that a step can be repeated safely. Record the code, failing line if any, and privacy-safe evidence; use the [recovery contract](../../../packages/qaren-cli/README.md#uncertain-outcome-reasons) before retrying.

| Receipt code or detail | What it means | Supported next step |
| --- | --- | --- |
| `JEV_UNREACHABLE` at preflight, run `none` | Jev could not be reached or authenticated; no run was created. | Verify credential availability or service reachability according to the receipt; do not print the credential. There is no run to clean. |
| `DEVICE_BUSY` or a lease held by another run | The target has a live or unproven owner, a foreign driver, or a previous run whose teardown is incomplete. | Leave live, foreign or unproven owners alone. If the owner is proved gone and the receipt names its cleanup, use that run's `qaren cleanup <run-id> --json` from its recorded QaReN home context. Never delete a lock. |
| `DEVICE_BUSY` with `subreason: metro-port` | Android: a process or an `adb reverse` mapping on the device already uses the Metro port. Waiting does not free it. | Set `metroPort` to the port the receipt names, or to another port that is free on the device and the computer when it names none. If the receipt names a mapping that is yours, removing it also works. |
| `BUILD_FAILED` in `expo-prebuild` | App configuration or dependency preparation failed. | Read the first actionable error in `expo-prebuild.log`. Keep app-side experiments in the app worktree. |
| `BUILD_FAILED` in `xcodebuild-ios` | Native build, project or toolchain failed. | Check the first compiler, SDK or disk-space error in `xcodebuild-ios.log`; see the Xcode gap below. |
| App does not prove support for direct Metro launch via `--initialUrl` | The built app or launch path did not prove support for the requested development-client argument. | Read the cause after the colon in `failure.detail`: it names the file QaReN read and what was missing. Correct a missing launcher or a Release build in the app. For a launcher version that QaReN does not support, report a QaReN bug; for an `xcrun` failure or timeout, check the Xcode tools and re-run. Do not bypass the proof. |
| `dev client launch failed` with a timeout | The launch did not finish in its budget. | Inspect the exact simulator's foreground app and `metro.log`. Retry at most once only if the receipt and observed state make it safe. |
| `NATIVE_CAPTURE_UNAVAILABLE` | The required native capture did not become available. | Check the exact runner, device and captured capability or readiness diagnostics. If the selected runner lacks the capability being developed, use the matching local runner build; do not weaken the required evidence. |
| `PRIVATE_INPUT_CAPTURE_UNKNOWN` or `SCREEN_EVIDENCE_INCOMPLETE` | The run could not prove input privacy or obtain sufficient screen evidence. | Report the failing line and witness or missing evidence; do not relax privacy or proceed on a guess. |
| `CLEANUP_INCOMPLETE` with unresolved `runner_host` ownership | The runner host is present or its absence cannot be proved. The run is not clean. | Follow the recorded recovery action for this exact run and device. Keep the lease if ownership is unproved; do not terminate a runner by bundle name or shut down a foreign device. |

## Verify cleanup

1. Read the receipt and `qaren status <run-id>` for the exact run. Normal `check` teardown may already be clean. If cleanup is owed and the owner is proved gone, run `qaren cleanup <run-id> --json` in the same QaReN home context. The run ID is positional. If the receipt records an inspection hold or a destructive recovery action, get approval before ending the hold or taking that action.
2. Require `"result":"cleaned"` for explicit cleanup and inspect the named cleanup outcomes. Read back the run's actual Metro port and process identities: its listener and owned build, CLI and runner processes must be gone unless explicitly kept. Check the exact device and build leases from the record, not whether the entire lock directory is empty. Other runs can still own locks or use the host.
3. Leave borrowed devices, apps and foreign resources as recorded. A specifically requested shutdown or removal follows the [iOS admission and cleanup contract](../../../packages/qaren-cli/README.md#ios-admission-and-cleanup). When proof is missing, report which resource is unresolved and the receipt's precise next action; do not remove its lease or discard its evidence.

## Xcode 27 with older Expo iOS projects

Older projects can fail because pods declare deployment targets below the SDK's supported floor (notably below iOS 15) or a dependency now needs iOS 16 APIs. Read the actual error and check both the app and pod targets. Prefer using the project's supported Xcode via `DEVELOPER_DIR` with an already installed toolchain. Installing or accessing another toolchain is a separate prerequisite.

If the failure is confirmed to be a deployment-target mismatch and a compatible Xcode is unavailable, an isolated app worktree can test raising the app and affected pods together to the supported minimum (for example 16.0 when the dependency requires it). Keep the experiment uncommitted; it diagnoses an app-side compatibility gap and is not a passing baseline or a product fix.
