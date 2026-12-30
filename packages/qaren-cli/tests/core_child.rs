mod common;

use qaren::core::{self, Announced, Budgets, CoreRequest, CoreTarget, Verdict};
use qaren::exec::{CmdOutput, CmdSpec, HoldStdout, MockRunner, PipedChild, Runner, Spawned};
use qaren::failure::FailureCode;
use std::cell::Cell;
use std::collections::{BTreeMap, VecDeque};
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::time::Duration;

const RUN: &str = "check-20260921T100000Z";

#[test]
fn fresh_admission_command_pins_runtime_node_device_cwd_and_deadline_without_adopting_a_lease() {
    let observer = std::env::current_exe()
        .unwrap()
        .into_os_string()
        .into_string()
        .unwrap();
    let mut mock = MockRunner::new();
    mock.expect_run(
        "fresh-install-preflight.js",
        CmdOutput::success(r#"{"v":1,"platform":"ios","deviceId":"AAAA-1111","status":"clear"}"#),
    );
    core::fresh_install_admission(
        &mut mock,
        Path::new("/opt/node bin/node"),
        Path::new("/runtime path"),
        Path::new("/app path"),
        "AAAA-1111",
        None,
        None,
    )
    .unwrap();
    assert_eq!(
        mock.calls,
        [CmdSpec::new(
            "fresh-install-admission",
            "/opt/node bin/node",
            &[
                "/runtime path/qa/fresh-install-preflight.js",
                "--platform",
                "ios",
                "--device",
                "AAAA-1111",
                "--process-observer",
                &observer,
            ],
            30
        )
        .cwd(Path::new("/app path"))]
    );
}

#[test]
fn fresh_admission_refusal_reports_only_validated_probe_evidence_and_transport_state() {
    for (evidence, expected) in [
        (
            serde_json::json!({"reason": "driver_identity_unproven", "pid": 20}),
            "driver_identity_unproven",
        ),
        (
            serde_json::json!({"reason": "candidate_budget_exceeded", "candidates": 65}),
            "candidate_budget_exceeded",
        ),
        (
            serde_json::json!({"reason": "/private/diagnostic-secret"}),
            "invalid_evidence",
        ),
        (
            serde_json::json!({"reason": "scan_failed", "command": "/private/diagnostic-secret"}),
            "invalid_evidence",
        ),
        (
            serde_json::json!({"reason": "observer_failed", "pid": 0}),
            "invalid_evidence",
        ),
        (
            serde_json::json!({"reason": "observer_failed", "pid": -1}),
            "invalid_evidence",
        ),
        (
            serde_json::json!({"reason": "candidate_budget_exceeded", "candidates": 1_048_577}),
            "invalid_evidence",
        ),
    ] {
        let mut mock = MockRunner::new();
        mock.expect_run(
            "fresh-install-preflight.js",
            CmdOutput {
                exit_code: Some(4),
                stdout: serde_json::json!({
                    "v": 1, "platform": "ios", "deviceId": "AAAA-1111", "status": "unknown",
                    "evidence": evidence
                })
                .to_string(),
                stderr: "/private/diagnostic-secret".into(),
                ..Default::default()
            },
        );
        let failure = core::fresh_install_admission(
            &mut mock,
            Path::new("/node"),
            Path::new("/runtime"),
            Path::new("/app"),
            "AAAA-1111",
            None,
            None,
        )
        .unwrap_err();
        assert_eq!(failure.code, FailureCode::FreshInstallAdmissionUnknown);
        let detail = failure.detail.as_str();
        assert!(detail.contains(expected), "{detail}");
        assert!(detail.contains("probe_status=unknown"));
        assert!(detail.contains("exit_code=Some(4)"));
        assert!(detail.contains("timed_out=false"));
        assert!(!detail.contains("diagnostic-secret"));
    }
}

fn admission_output(status: &str, reason: &str) -> CmdOutput {
    CmdOutput {
        exit_code: Some(if status == "clear" { 0 } else { 4 }),
        stdout: serde_json::json!({"v":1,"platform":"ios","deviceId":"AAAA-1111","status":status,
            "evidence":{"reason":reason,"pid":812}})
        .to_string(),
        ..Default::default()
    }
}

fn admit(
    mock: &mut MockRunner,
    deadline: Option<u64>,
) -> Result<core::AdmissionSummary, qaren::failure::Failure> {
    core::fresh_install_admission(
        mock,
        Path::new("/node"),
        Path::new("/runtime"),
        Path::new("/app"),
        "AAAA-1111",
        None,
        deadline,
    )
}

fn admission_failure_summary(failure: &qaren::failure::Failure) -> serde_json::Value {
    serde_json::from_str(failure.evidence.last().unwrap().as_str()).unwrap()
}

#[test]
fn fresh_admission_reprobe_is_one_new_whole_scan_and_uses_only_the_terminal_verdict() {
    for (output, code, reason) in [
        (admission_output("clear", "scan_failed"), None, "clear"),
        (
            admission_output("unknown", "executable_identity_unproven"),
            Some(FailureCode::FreshInstallAdmissionUnknown),
            "executable_identity_unproven",
        ),
        (
            admission_output("busy", "driver_on_selected_device"),
            Some(FailureCode::DeviceBusy),
            "driver_on_selected_device",
        ),
        (
            admission_output("unknown", "scan_corrupt"),
            Some(FailureCode::FreshInstallAdmissionUnknown),
            "scan_corrupt",
        ),
        (
            CmdOutput::success("malformed"),
            Some(FailureCode::FreshInstallAdmissionUnknown),
            "invalid_response",
        ),
        (
            CmdOutput::success(r#"{"v":1,"platform":"ios","deviceId":"OTHER","status":"clear"}"#),
            Some(FailureCode::FreshInstallAdmissionUnknown),
            "envelope_mismatch",
        ),
        (admission_output("busy", "scan_corrupt"), Some(FailureCode::DeviceBusy), "scan_corrupt"),
        (admission_output("unknown", "scan_unavailable"), Some(FailureCode::FreshInstallAdmissionUnknown), "scan_unavailable"),
        (admission_output("unknown", "observer_unavailable"), Some(FailureCode::FreshInstallAdmissionUnknown), "observer_unavailable"),
        (admission_output("unknown", "observer_failed"), Some(FailureCode::FreshInstallAdmissionUnknown), "observer_failed"),
        (admission_output("unknown", "scan_failed"), Some(FailureCode::FreshInstallAdmissionUnknown), "scan_failed"),
        (admission_output("unknown", "scan_timeout"), Some(FailureCode::FreshInstallAdmissionUnknown), "scan_timeout"),
        (admission_output("unknown", "candidate_budget_exceeded"), Some(FailureCode::FreshInstallAdmissionUnknown), "candidate_budget_exceeded"),
        (admission_output("invalid", "executable_identity_unproven"), Some(FailureCode::FreshInstallAdmissionUnknown), "invalid_status"),
        (CmdOutput { exit_code: Some(4), ..admission_output("clear", "scan_failed") }, Some(FailureCode::FreshInstallAdmissionUnknown), "clear_exit_mismatch"),
        (CmdOutput { stdout: r#"{"v":1,"platform":"ios","deviceId":"AAAA-1111","status":"unknown","evidence":{"reason":"/private/secret"}}"#.into(), ..admission_output("unknown", "scan_failed") }, Some(FailureCode::FreshInstallAdmissionUnknown), "invalid_evidence"),
    ] {
        let mut mock = MockRunner::new();
        mock.expect_run(
            "fresh-install-preflight.js",
            admission_output("unknown", "executable_identity_unproven"),
        );
        mock.expect_run("fresh-install-preflight.js", output);
        let result = admit(&mut mock, None);
        let summary = match code {
            None => serde_json::to_value(result.unwrap()).unwrap(),
            Some(code) => {
                let failure = result.unwrap_err();
                assert_eq!(failure.code, code);
                assert!(failure
                    .next_action
                    .as_str()
                    .contains("do not signal or adopt"));
                let recovery = failure.build_recovery().unwrap();
                assert!(
                    !recovery.destroys_state && !recovery.requires_user_ok && !recovery.automatic
                );
                if matches!(reason, "executable_identity_unproven" | "driver_on_selected_device") {
                    assert_eq!(recovery.action, qaren::failure::RecoveryAction::WaitForOwner);
                    assert_eq!(recovery.next_rung, Some(0));
                    assert_eq!(
                        recovery.ladder.iter().map(|s| s.rung).collect::<Vec<_>>(),
                        vec![0, 1, 2, 3, 4, 5]
                    );
                    assert!(recovery.ladder[1..5].iter().all(|s| !s.applicable));
                } else {
                    assert_eq!(recovery.action, qaren::failure::RecoveryAction::RestoreProcessObservation);
                    assert_eq!(recovery.reason, qaren::failure::RecoveryReason::IdentityUnavailable);
                    assert_eq!(recovery.next_rung, Some(1));
                    assert!(failure.next_action.contains("qaren doctor"));
                    assert!(!failure.next_action.contains("wait for the foreign"));
                }
                admission_failure_summary(&failure)
            }
        };
        assert_eq!(summary["initialReason"], "executable_identity_unproven");
        assert_eq!(summary["terminalReason"], reason);
        assert_eq!(summary["attempts"], 2);
        assert_eq!(summary["elapsedMs"], 500);
        assert_eq!(summary["deadlineExceeded"], false);
        let mut retry_spec = mock.calls[0].clone();
        retry_spec.timeout_seconds = 29;
        assert_eq!(
            retry_spec, mock.calls[1],
            "the same whole-device scan runs again, with no PID adoption"
        );
        assert_eq!(mock.remaining(), 0);
    }
}

#[test]
fn fresh_admission_reprobe_requires_a_matching_typed_identity_refusal_with_a_pid() {
    let identity = admission_output("unknown", "executable_identity_unproven");
    let mut cases = vec![
        admission_output("busy", "driver_on_selected_device"),
        admission_output("unknown", "driver_identity_unproven"),
        CmdOutput::success("malformed"),
    ];
    for (key, value) in [
        ("v", serde_json::json!(2)),
        ("platform", serde_json::json!("android")),
        ("deviceId", serde_json::json!("OTHER")),
        ("status", serde_json::json!("invalid")),
        (
            "evidence",
            serde_json::json!({"reason":"executable_identity_unproven"}),
        ),
        (
            "evidence",
            serde_json::json!({"reason":"executable_identity_unproven","pid":0}),
        ),
        (
            "evidence",
            serde_json::json!({"reason":"executable_identity_unproven","pid":812,"argv":"private"}),
        ),
    ] {
        let mut output = identity.clone();
        let mut v: serde_json::Value = serde_json::from_str(&output.stdout).unwrap();
        v[key] = value;
        output.stdout = v.to_string();
        cases.push(output);
    }
    let mut wrong_exit = identity.clone();
    wrong_exit.exit_code = Some(0);
    cases.push(wrong_exit);
    let mut timeout = identity;
    timeout.timed_out = true;
    cases.push(timeout);
    for (index, output) in cases.into_iter().enumerate() {
        let mut mock = MockRunner::new();
        mock.expect_run("fresh-install-preflight.js", output);
        let failure = admit(&mut mock, None).unwrap_err();
        assert_eq!(
            failure.build_recovery().unwrap().action,
            if index < 2 {
                qaren::failure::RecoveryAction::WaitForOwner
            } else {
                qaren::failure::RecoveryAction::RestoreProcessObservation
            }
        );
        assert_eq!(admission_failure_summary(&failure)["attempts"], 1);
        assert_eq!(mock.calls.len(), 1);
        assert_eq!(mock.remaining(), 0);
    }
}

#[test]
fn fresh_admission_reprobe_shares_the_original_allowance_and_rejects_late_results() {
    // AI-511: `waits` is the process-scan wait of each scan that was dispatched, and of no other.
    for (allowance, per_read, expected_attempts, terminal, elapsed, waits) in [
        (30_000, 10_000, 2, "clear", 20_500, ""),
        (30_000, 15_000, 2, "deadline_exceeded", 30_500, "2000,2000"),
        (60_000, 15_000, 2, "deadline_exceeded", 30_500, "2000,2000"),
        (30_000, 30_000, 1, "deadline_exceeded", 30_000, "2000"),
        (600, 100, 1, "deadline_exceeded", 600, "2000"),
        (700, 100, 2, "deadline_exceeded", 700, "2000,2000"),
        (0, 0, 0, "deadline_exceeded", 0, "none"),
    ] {
        let mut mock = MockRunner::new();
        let start = mock.monotonic_ms();
        mock.advance_on = Some(("fresh-install-preflight.js".into(), per_read));
        if expected_attempts > 0 {
            mock.expect_run(
                "fresh-install-preflight.js",
                admission_output("unknown", "executable_identity_unproven"),
            );
        }
        if expected_attempts == 2 {
            mock.expect_run(
                "fresh-install-preflight.js",
                admission_output("clear", "scan_failed"),
            );
        }
        let result = admit(&mut mock, Some(start + allowance));
        let summary = if terminal == "clear" {
            serde_json::to_value(result.unwrap()).unwrap()
        } else {
            let failure = result.unwrap_err();
            assert_eq!(failure.code, FailureCode::FreshInstallAdmissionUnknown);
            assert_eq!(
                failure.build_recovery().unwrap().action,
                qaren::failure::RecoveryAction::RestoreProcessObservation
            );
            assert!(failure.next_action.contains("qaren doctor"));
            assert!(failure.detail.contains("admission allowance expired"));
            assert!(
                failure.detail.contains(&format!(
                    "; attempts={expected_attempts}; scan_timeouts_ms={waits}; host "
                )),
                "{}",
                failure.detail
            );
            assert!(failure.detail.contains("deadline_exceeded=true"));
            if allowance == 0 {
                assert!(failure.detail.contains("probe_status=not_run"));
                assert!(failure.detail.contains("timed_out=false"));
                assert!(!failure.detail.contains("invalid_response"));
            }
            if allowance == 600 {
                // AI-511: the allowance ran out in the pause; the answer that was observed stays in the refusal.
                assert!(failure.detail.contains(
                    r#"probe_status=unknown; probe_evidence={"reason":"executable_identity_unproven","pid":812}; exit_code=Some(4); timed_out=false; deadline_exceeded=true"#
                ), "{}", failure.detail);
            }
            admission_failure_summary(&failure)
        };
        assert_eq!(summary["terminalReason"], terminal);
        assert_eq!(summary["attempts"], expected_attempts);
        assert_eq!(summary["elapsedMs"], elapsed);
        assert_eq!(summary["deadlineExceeded"], terminal != "clear");
        assert_eq!(mock.remaining(), 0);
        if expected_attempts > 0 {
            assert_eq!(mock.calls[0].timeout_seconds, allowance.min(30_000) / 1000);
        }
        if expected_attempts == 2 {
            assert_eq!(
                mock.calls[1].timeout_seconds,
                (allowance.min(30_000) - per_read - 500) / 1000
            );
        }
    }
}

#[test]
fn fresh_admission_cancellation_before_scan_after_scan_during_delay_and_after_reprobe_stops() {
    for (cancel_after_ms, reads) in [(0, 0), (100, 1), (300, 1), (700, 2)] {
        let mut mock = MockRunner::new();
        mock.cancel_at_ms = Some((mock.monotonic_ms() + cancel_after_ms, "cancelled".into()));
        mock.advance_on = Some(("fresh-install-preflight.js".into(), 100));
        if reads > 0 {
            mock.expect_run(
                "fresh-install-preflight.js",
                admission_output("unknown", "executable_identity_unproven"),
            );
        }
        if reads == 2 {
            mock.expect_run(
                "fresh-install-preflight.js",
                admission_output("clear", "scan_failed"),
            );
        }
        let failure = admit(&mut mock, None).unwrap_err();
        assert_eq!(failure.code, FailureCode::RunCancelled);
        assert_eq!(
            failure.build_recovery().unwrap().reason,
            qaren::failure::RecoveryReason::RunCancelled
        );
        let summary = admission_failure_summary(&failure);
        assert_eq!(summary["attempts"], reads);
        assert_eq!(summary["terminalReason"], "cancelled");
        assert_eq!(mock.remaining(), 0);
        assert_eq!(mock.calls.len(), reads as usize);
    }
}

#[test]
fn fresh_admission_android_busy_without_pid_evidence_waits_for_owner_without_reprobing() {
    let mut mock = MockRunner::new();
    mock.expect_run(
        "fresh-install-preflight.js",
        CmdOutput {
            exit_code: Some(4),
            stdout: r#"{"v":1,"platform":"android","deviceId":"emulator-5554","status":"busy"}"#
                .into(),
            ..Default::default()
        },
    );
    let android = core::AndroidEnv {
        serial: "emulator-5554".into(),
        server_port: 5038,
        platform_tools: "/android/platform-tools".into(),
    };
    let failure = core::fresh_install_admission(
        &mut mock,
        Path::new("/node"),
        Path::new("/runtime"),
        Path::new("/app"),
        "emulator-5554",
        Some(&android),
        None,
    )
    .unwrap_err();
    assert_eq!(failure.code, FailureCode::DeviceBusy);
    let recovery = failure.build_recovery().unwrap();
    assert_eq!(
        recovery.reason,
        qaren::failure::RecoveryReason::ForeignAdmissionUnresolved
    );
    assert_eq!(
        recovery.action,
        qaren::failure::RecoveryAction::WaitForOwner
    );
    assert!(failure
        .next_action
        .contains("wait for the foreign process owner"));
    assert_eq!(admission_failure_summary(&failure)["attempts"], 1);
    assert_eq!(mock.calls.len(), 1);
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn fresh_admission_android_never_reprobes_ios_identity_evidence() {
    let mut mock = MockRunner::new();
    let mut output = admission_output("unknown", "executable_identity_unproven");
    output.stdout = output
        .stdout
        .replace("ios", "android")
        .replace("AAAA-1111", "emulator-5554");
    mock.expect_run("fresh-install-preflight.js", output);
    let android = core::AndroidEnv {
        serial: "emulator-5554".into(),
        server_port: 5038,
        platform_tools: "/android/platform-tools".into(),
    };
    let failure = core::fresh_install_admission(
        &mut mock,
        Path::new("/node"),
        Path::new("/runtime"),
        Path::new("/app"),
        "emulator-5554",
        Some(&android),
        None,
    )
    .unwrap_err();
    assert_eq!(admission_failure_summary(&failure)["attempts"], 1);
    assert_eq!(mock.calls.len(), 1);
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn fresh_admission_closed_summary_survives_runtime_input_word_collisions() {
    use qaren::redact::{with_input_scope, InputValues};
    use std::ffi::OsString;
    use std::sync::Arc;
    let inputs = Arc::new(InputValues::from_entries([
        (
            OsString::from("QAREN_INPUT_PASSWORD"),
            OsString::from("executable_identity_unproven"),
        ),
        (OsString::from("QAREN_INPUT_CODE"), OsString::from("clear")),
    ]));
    with_input_scope(inputs, || {
        let mut mock = MockRunner::new();
        for _ in 0..2 {
            mock.expect_run(
                "fresh-install-preflight.js",
                admission_output("unknown", "executable_identity_unproven"),
            );
        }
        let failure = admit(&mut mock, None).unwrap_err();
        let summary = admission_failure_summary(&failure);
        assert_eq!(summary["initialReason"], "executable_identity_unproven");
        let json = qaren::redact::durable_json(&failure).unwrap();
        let saved: serde_json::Value = serde_json::from_str(&json).unwrap();
        let summary: serde_json::Value =
            serde_json::from_str(saved["evidence"][0].as_str().unwrap()).unwrap();
        assert_eq!(summary["terminalReason"], "executable_identity_unproven");
        let restored: qaren::failure::Failure = serde_json::from_str(&json).unwrap();
        assert_eq!(
            admission_failure_summary(&restored)["terminalReason"],
            "executable_identity_unproven"
        );
        let repo = common::temp_repo();
        let mut record = common::base_record(
            &repo,
            &common::ios_scenario_yaml(8791),
            "admitrun",
            qaren::runrecord::Phase::Failed,
        );
        record.failure = Some(failure.clone());
        record.save(&repo).unwrap();
        let loaded = qaren::runrecord::RunRecord::load(&repo, "admitrun")
            .unwrap()
            .failure
            .unwrap();
        assert_eq!(loaded.phase, "fresh_install");
        assert_eq!(
            admission_failure_summary(&loaded)["terminalReason"],
            "executable_identity_unproven"
        );
        mock.expect_run(
            "fresh-install-preflight.js",
            admission_output("clear", "scan_failed"),
        );
        let note = admit(&mut mock, None).unwrap().note();
        let receipt = serde_json::json!({"outcomes":{"admission_before_deps":note, "admission_before_mutation":note}, "failure":failure});
        let saved: serde_json::Value =
            serde_json::from_str(&qaren::redact::durable_json(&receipt).unwrap()).unwrap();
        for key in ["admission_before_deps", "admission_before_mutation"] {
            let summary: serde_json::Value =
                serde_json::from_str(saved["outcomes"][key].as_str().unwrap()).unwrap();
            assert_eq!(summary["terminalReason"], "clear");
        }
        let summary: serde_json::Value =
            serde_json::from_str(saved["failure"]["evidence"][0].as_str().unwrap()).unwrap();
        assert_eq!(summary["initialReason"], "executable_identity_unproven");
    });
}

#[test]
fn fresh_admission_projection_never_exempts_unvalidated_note_payloads() {
    use qaren::redact::{with_input_scope, InputValues};
    use std::ffi::OsString;
    use std::sync::Arc;
    let inputs = Arc::new(InputValues::from_entries([
        (
            OsString::from("QAREN_INPUT_PASSWORD"),
            OsString::from("private-admission-canary"),
        ),
        (OsString::from("QAREN_INPUT_CODE"), OsString::from("clear")),
    ]));
    with_input_scope(inputs, || {
        for field in ["probe", "initialReason", "terminalReason", "extra"] {
            let mut note = serde_json::json!({"probe":"fresh-install-admission","initialReason":"clear","terminalReason":"clear","attempts":1,"elapsedMs":0,"deadlineExceeded":false});
            note[field] = "private-admission-canary".into();
            let note = note.to_string();
            let receipt = serde_json::json!({"outcomes":{"admission_before_deps":note}, "failure":{"evidence":[note]}});
            let output = qaren::redact::durable_json(&receipt).unwrap();
            assert!(!output.contains("private-admission-canary"));
            let mut failure = qaren::failure::Failure::new(
                "fresh_install",
                FailureCode::FreshInstallAdmissionUnknown,
                "unknown",
                "retry later",
            );
            let mut value = serde_json::to_value(&failure).unwrap();
            value["evidence"] = serde_json::json!([note]);
            failure = serde_json::from_value(value).unwrap();
            assert!(failure.evidence.is_empty(), "{:?}", failure.evidence);
        }
        // AI-511: 53 scans and one identity re-probe are the most one allowance can hold.
        for (attempts, kept) in [(54, true), (55, false)] {
            let note = serde_json::json!({"probe":"fresh-install-admission","initialReason":"clear","terminalReason":"clear","attempts":attempts,"elapsedMs":0,"deadlineExceeded":false}).to_string();
            let output = qaren::redact::durable_json(
                &serde_json::json!({"outcomes":{"admission_before_deps":note}}),
            )
            .unwrap();
            assert_eq!(output.contains("clear"), kept, "{attempts}");
        }
    });
}

// AI-511: a scan that timed out is repeated with a longer wait while the allowance lasts.
fn timed_out_scan(platform: &str, device: &str, reason: &str) -> CmdOutput {
    let mut evidence = serde_json::json!({ "reason": reason });
    if reason != "scan_timeout" {
        evidence["pid"] = 812.into();
    }
    CmdOutput {
        exit_code: Some(4),
        stdout: serde_json::json!({"v":1,"platform":platform,"deviceId":device,"status":"unknown","evidence":evidence})
            .to_string(),
        ..Default::default()
    }
}

fn clear_scan(platform: &str, device: &str) -> CmdOutput {
    CmdOutput::success(
        &serde_json::json!({"v":1,"platform":platform,"deviceId":device,"status":"clear"})
            .to_string(),
    )
}

fn admit_on(
    mock: &mut MockRunner,
    platform: &str,
    deadline: Option<u64>,
) -> Result<core::AdmissionSummary, qaren::failure::Failure> {
    let android = core::AndroidEnv {
        serial: "emulator-5554".into(),
        server_port: 5038,
        platform_tools: "/android/platform-tools".into(),
    };
    core::fresh_install_admission(
        mock,
        Path::new("/node"),
        Path::new("/runtime"),
        Path::new("/app"),
        if platform == "ios" { "AAAA-1111" } else { "emulator-5554" },
        (platform == "android").then_some(&android),
        deadline,
    )
}

// The wait a scan command was told; None is the scanner's own 2 seconds.
fn scan_wait(spec: &CmdSpec) -> Option<&str> {
    let at = spec.args.iter().position(|arg| arg == "--scan-timeout-ms")?;
    assert_eq!(at, spec.args.len() - 2, "the wait is the last argument pair");
    Some(spec.args[at + 1].as_str())
}

// The advice of an unknown admission refusal that is not a foreign-owner case; an out-of-time refusal keeps it.
const UNKNOWN_NEXT: &str = "run qaren doctor; restore process observation and the qaren runtime, resolve the reported probe or deadline failure, then re-run the check; do not signal or adopt unproven processes";

fn read_host_load_1m() -> Option<f64> {
    let mut reading = 0.0f64;
    (unsafe { libc::getloadavg(&mut reading, 1) } == 1).then_some(reading)
}

// The tokens every out-of-time refusal adds to its detail. Its advice and recovery are the unchanged ones.
fn assert_out_of_time(failure: &qaren::failure::Failure, attempts: usize, waits: &str) {
    assert_eq!(failure.code, FailureCode::FreshInstallAdmissionUnknown);
    let detail = failure.detail.as_str();
    let (_, load) = detail
        .split_once(&format!("; attempts={attempts}; scan_timeouts_ms={waits}; "))
        .unwrap_or_else(|| panic!("{detail}"));
    // The reading is this machine's own: a finite non-negative number wherever the machine can give one.
    if read_host_load_1m().is_some() {
        assert!(
            load.strip_prefix("host 1-minute load ")
                .is_some_and(|n| n.parse::<f64>().is_ok_and(|n| n.is_finite() && n >= 0.0)),
            "{detail}"
        );
    } else {
        assert_eq!(load, "host load unavailable", "{detail}");
    }
    assert!(!detail.contains("did not prove the selected device clear"), "{detail}");
    assert_eq!(failure.next_action.as_str(), UNKNOWN_NEXT);
    assert_eq!(
        failure.build_recovery().unwrap(),
        &qaren::failure::Recovery::new(qaren::failure::RecoveryReason::IdentityUnavailable)
    );
}

// A clock on which every reading costs a millisecond, so two readings never agree.
struct TickingRunner {
    mock: MockRunner,
    ticks: std::cell::Cell<u64>,
}

impl Runner for TickingRunner {
    fn execute(&mut self, spec: &CmdSpec, interruptible: bool) -> CmdOutput {
        self.mock.execute(spec, interruptible)
    }
    fn spawn_group_unchecked(&mut self, spec: &CmdSpec, log: &Path) -> std::io::Result<Spawned> {
        self.mock.spawn_group_unchecked(spec, log)
    }
    fn spawn_piped_unchecked(&mut self, spec: &CmdSpec, log: &Path) -> std::io::Result<PipedChild> {
        self.mock.spawn_piped_unchecked(spec, log)
    }
    fn sleep(&mut self, duration: Duration) {
        self.mock.sleep(duration);
    }
    fn now_epoch_ms(&self) -> u64 {
        self.ticks.set(self.ticks.get() + 1);
        self.mock.now_epoch_ms() + self.ticks.get()
    }
    fn commands_executed(&self) -> u64 {
        self.mock.commands_executed()
    }
}

#[test]
fn fresh_admission_decides_the_command_time_and_the_wait_from_one_clock_reading() {
    // Sweep the allowance by the millisecond across whole-second boundaries and across expiry.
    for allowance in 3_000..9_000u64 {
        let mock = MockRunner::new();
        let mut runner = TickingRunner { mock, ticks: std::cell::Cell::new(0) };
        let deadline = runner.now_epoch_ms() + allowance;
        // More answers than any of these allowances can use.
        for _ in 0..14 {
            runner.mock.expect_run("fresh-install-preflight.js", timed_out_scan("ios", "AAAA-1111", "scan_timeout"));
        }
        let failure = core::fresh_install_admission(
            &mut runner,
            Path::new("/node"),
            Path::new("/runtime"),
            Path::new("/app"),
            "AAAA-1111",
            None,
            Some(deadline),
        )
        .unwrap_err();
        let summary = admission_failure_summary(&failure);
        // Every counted attempt is a command that was handed to the runner.
        assert_eq!(summary["attempts"], runner.mock.calls.len(), "{allowance}");
        // With more than 4.6 s of allowance a second scan always fits after the first answer and the pause.
        assert!(allowance < 4_600 || runner.mock.calls.len() >= 2, "{allowance}");
        for call in &runner.mock.calls[1..] {
            // A scan after a timed-out read always has its wait plus the full reserve inside its command.
            let wait: u64 = scan_wait(call).unwrap_or("2000").parse().unwrap();
            assert!(wait + 2_000 <= call.timeout_seconds * 1_000, "{allowance}: {wait} in {}s", call.timeout_seconds);
        }
    }
}

#[test]
fn fresh_admission_repeats_a_timed_out_scan_with_a_longer_wait_and_admits() {
    for (platform, device) in [("ios", "AAAA-1111"), ("android", "emulator-5554")] {
        for (reason, timed_out) in [
            ("scan_timeout", 1),
            ("scan_timeout", 3),
            ("observer_timeout", 1),
            // The fifth answer clears: the last wait is kept, the scans do not stop at four.
            ("observer_timeout", 4),
            ("deadline_exceeded", 1),
            // The scanner also reports its own deadline without a pid.
            ("deadline_exceeded without a pid", 1),
        ] {
            if platform == "android" && reason != "scan_timeout" {
                continue;
            }
            let mut mock = MockRunner::new();
            for _ in 0..timed_out {
                mock.expect_run(
                    "fresh-install-preflight.js",
                    match reason.strip_suffix(" without a pid") {
                        Some(reason) => CmdOutput {
                            exit_code: Some(4),
                            stdout: serde_json::json!({"v":1,"platform":platform,"deviceId":device,"status":"unknown","evidence":{"reason":reason}}).to_string(),
                            ..Default::default()
                        },
                        None => timed_out_scan(platform, device, reason),
                    },
                );
            }
            let reason = reason.trim_end_matches(" without a pid");
            mock.expect_run("fresh-install-preflight.js", clear_scan(platform, device));
            let summary =
                serde_json::to_value(admit_on(&mut mock, platform, None).unwrap()).unwrap();
            assert_eq!(summary["initialReason"], reason);
            assert_eq!(summary["terminalReason"], "clear");
            assert_eq!(summary["attempts"], timed_out + 1);
            assert_eq!(summary["elapsedMs"], 500 * timed_out);
            assert_eq!(summary["deadlineExceeded"], false);
            assert_eq!(
                mock.calls.iter().map(scan_wait).collect::<Vec<_>>(),
                [None, Some("4000"), Some("8000"), Some("16000"), Some("16000")][..=timed_out],
                "{platform} {reason}"
            );
            for (index, call) in mock.calls.iter().enumerate() {
                // Each command gets the whole seconds the allowance leaves; apart from the wait it is the same scan.
                assert_eq!(call.timeout_seconds, (30_000 - 500 * index as u64) / 1000);
                let mut first = mock.calls[0].clone();
                let mut later = call.clone();
                if index > 0 {
                    later.args.truncate(later.args.len() - 2);
                }
                first.timeout_seconds = later.timeout_seconds;
                assert_eq!(first, later);
            }
            assert_eq!(mock.remaining(), 0);
        }
    }
}

#[test]
fn fresh_admission_refuses_spent_scans_as_out_of_time_with_attempts_waits_and_load() {
    for (platform, device) in [("ios", "AAAA-1111"), ("android", "emulator-5554")] {
        // per_read is what each scan costs on the clock. A later wait is cut to the whole seconds its command
        // gets, less the 2-second reserve; when that is under 2 seconds no scan starts and the last answer stands.
        for (allowance, per_read, waits, elapsed) in [
            (30_000, 6_500, vec![None, Some("4000"), Some("8000"), Some("7000")], 28_000),
            (30_000, 9_000, vec![None, Some("4000"), Some("8000")], 28_500),
            (30_000, 13_000, vec![None, Some("4000")], 27_000),
            // No room after the pause: the one scan's refusal stands and lists that one scan.
            (700, 100, vec![None], 600),
        ] {
            let mut mock = MockRunner::new();
            let start = mock.monotonic_ms();
            mock.advance_on = Some(("fresh-install-preflight.js".into(), per_read));
            let attempts = waits.len();
            for _ in 0..attempts {
                mock.expect_run("fresh-install-preflight.js", timed_out_scan(platform, device, "scan_timeout"));
            }
            let load_before = read_host_load_1m().map(|load| format!("{load:.1}"));
            let failure = admit_on(&mut mock, platform, Some(start + allowance)).unwrap_err();
            let load_after = read_host_load_1m().map(|load| format!("{load:.1}"));
            let listed = waits.iter().map(|wait| wait.unwrap_or("2000")).collect::<Vec<_>>().join(",");
            assert_out_of_time(&failure, attempts, &listed);
            if let (Some(before), Some(after)) = (&load_before, &load_after) {
                if before == after {
                    assert!(
                        failure.detail.ends_with(&format!("; host 1-minute load {before}")),
                        "{}",
                        failure.detail
                    );
                }
            }
            assert!(
                failure.detail.starts_with("the process-table read timed out before admission could prove the device clear; probe_status=unknown; probe_evidence={\"reason\":\"scan_timeout\"}; exit_code=Some(4); timed_out=false; deadline_exceeded=false; attempts="),
                "{}",
                failure.detail
            );
            // The child was told exactly the waits the refusal lists.
            assert_eq!(mock.calls.iter().map(scan_wait).collect::<Vec<_>>(), waits);
            let summary = admission_failure_summary(&failure);
            assert_eq!(summary["initialReason"], "scan_timeout");
            assert_eq!(summary["terminalReason"], "scan_timeout");
            assert_eq!(summary["attempts"], attempts);
            assert_eq!(summary["elapsedMs"], elapsed);
            assert_eq!(summary["deadlineExceeded"], false);
            assert_eq!(mock.remaining(), 0);
        }
    }
}

#[test]
fn fresh_admission_cuts_a_longer_wait_to_the_whole_seconds_its_command_gets() {
    // Two scans time out 100 ms each; the third is dispatched 1.2 s in, with its 8 s step in force.
    for (allowance, wait, command_seconds) in [
        // 10.875 s left: a 10 s command, so 8 s of wait and a full 2 s reserve.
        (12_075, "8000", 10),
        // 9.999 s left: a 9 s command, so 7 s of wait.
        (11_199, "7000", 9),
        // 4.0 s left: a 4 s command, so the scanner's own 2 s and no argument.
        (5_200, "2000", 4),
    ] {
        let mut mock = MockRunner::new();
        let start = mock.monotonic_ms();
        mock.advance_on = Some(("fresh-install-preflight.js".into(), 100));
        for _ in 0..2 {
            mock.expect_run("fresh-install-preflight.js", timed_out_scan("ios", "AAAA-1111", "scan_timeout"));
        }
        mock.expect_run("fresh-install-preflight.js", clear_scan("ios", "AAAA-1111"));
        admit_on(&mut mock, "ios", Some(start + allowance)).unwrap();
        assert_eq!(scan_wait(&mock.calls[2]).unwrap_or("2000"), wait, "{allowance}");
        assert_eq!(mock.calls[2].timeout_seconds, command_seconds, "{allowance}");
        assert_eq!(mock.remaining(), 0);
    }
    // One millisecond less: the second scan already had room for 2 s only, and 3.999 s left then gives a 3 s
    // command with no room for a 2 s wait, so the second timeout stands.
    let mut mock = MockRunner::new();
    let start = mock.monotonic_ms();
    mock.advance_on = Some(("fresh-install-preflight.js".into(), 100));
    for _ in 0..2 {
        mock.expect_run("fresh-install-preflight.js", timed_out_scan("ios", "AAAA-1111", "scan_timeout"));
    }
    mock.expect_run("fresh-install-preflight.js", clear_scan("ios", "AAAA-1111"));
    let failure = admit_on(&mut mock, "ios", Some(start + 5_199)).unwrap_err();
    assert_out_of_time(&failure, 2, "2000,2000");
    assert_eq!(mock.remaining(), 1, "the queued clear answer was never asked for");
}

#[test]
fn fresh_admission_names_which_read_ran_out_of_time() {
    for (reason, opening) in [
        ("observer_timeout", "the time available to establish process identity ran out before admission could prove the device clear; "),
        ("deadline_exceeded", "the scan exhausted its 20-second time budget before admission could prove the device clear; "),
    ] {
        let mut mock = MockRunner::new();
        let start = mock.monotonic_ms();
        mock.expect_run("fresh-install-preflight.js", timed_out_scan("ios", "AAAA-1111", reason));
        // 3.5 s of allowance: after the pause the command would get 3 s, which leaves no 2 s wait.
        let failure = admit_on(&mut mock, "ios", Some(start + 3_500)).unwrap_err();
        assert!(failure.detail.starts_with(opening), "{}", failure.detail);
        assert_out_of_time(&failure, 1, "2000");
        let summary = admission_failure_summary(&failure);
        assert_eq!(summary["terminalReason"], reason);
        assert_eq!(summary["deadlineExceeded"], false);
        assert_eq!(summary["elapsedMs"], 500);
    }
    // The allowance ran out during the pause: no second scan is listed, and it reads as an expired allowance.
    let mut mock = MockRunner::new();
    let start = mock.monotonic_ms();
    mock.advance_on = Some(("fresh-install-preflight.js".into(), 100));
    mock.expect_run("fresh-install-preflight.js", timed_out_scan("ios", "AAAA-1111", "scan_timeout"));
    let failure = admit_on(&mut mock, "ios", Some(start + 600)).unwrap_err();
    // The answer that was observed stays in the refusal; only an admission with no scan at all says not_run.
    assert!(
        failure.detail.starts_with(r#"admission allowance expired; probe_status=unknown; probe_evidence={"reason":"scan_timeout"}; exit_code=Some(4); timed_out=false; deadline_exceeded=true; "#),
        "{}",
        failure.detail
    );
    assert_out_of_time(&failure, 1, "2000");
    assert_eq!(admission_failure_summary(&failure)["terminalReason"], "deadline_exceeded");
    // Identity uncertainty, then a read stopped for time, then the allowance runs out in the pause: the last
    // typed cause is still there.
    let mut mock = MockRunner::new();
    let start = mock.monotonic_ms();
    mock.advance_on = Some(("fresh-install-preflight.js".into(), 100));
    mock.expect_run("fresh-install-preflight.js", admission_output("unknown", "executable_identity_unproven"));
    mock.expect_run("fresh-install-preflight.js", timed_out_scan("ios", "AAAA-1111", "observer_timeout"));
    let failure = admit_on(&mut mock, "ios", Some(start + 1_200)).unwrap_err();
    assert!(
        failure.detail.starts_with(r#"admission allowance expired; probe_status=unknown; probe_evidence={"reason":"observer_timeout","pid":812}; exit_code=Some(4); timed_out=false; deadline_exceeded=true; "#),
        "{}",
        failure.detail
    );
    assert_out_of_time(&failure, 2, "2000,2000");
    let summary = admission_failure_summary(&failure);
    assert_eq!(
        (summary["initialReason"].as_str(), summary["terminalReason"].as_str(), summary["deadlineExceeded"].as_bool()),
        (Some("executable_identity_unproven"), Some("deadline_exceeded"), Some(true))
    );
    // A busy answer that arrives after the deadline keeps its status and is not a busy refusal.
    let mut mock = MockRunner::new();
    let start = mock.monotonic_ms();
    mock.advance_on = Some(("fresh-install-preflight.js".into(), 200));
    mock.expect_run("fresh-install-preflight.js", admission_output("busy", "driver_on_selected_device"));
    let failure = admit_on(&mut mock, "ios", Some(start + 100)).unwrap_err();
    assert!(
        failure.detail.starts_with(r#"admission allowance expired; probe_status=busy; probe_evidence={"reason":"driver_on_selected_device","pid":812}; "#),
        "{}",
        failure.detail
    );
    assert_out_of_time(&failure, 1, "2000");
    // A command the CLI had to stop is out of time too, and is not scanned again.
    let mut mock = MockRunner::new();
    mock.expect_run(
        "fresh-install-preflight.js",
        CmdOutput { timed_out: true, ..timed_out_scan("ios", "AAAA-1111", "scan_timeout") },
    );
    mock.expect_run("fresh-install-preflight.js", clear_scan("ios", "AAAA-1111"));
    let failure = admit_on(&mut mock, "ios", None).unwrap_err();
    assert!(failure.detail.starts_with("the admission scan command did not answer within its time; "), "{}", failure.detail);
    assert_out_of_time(&failure, 1, "2000");
    assert_eq!(mock.remaining(), 1, "the queued clear answer was never asked for");
    // An earlier typed timeout followed by an empty stopped command replaces the earlier answer with the
    // transport failure, and does not scan again.
    let mut mock = MockRunner::new();
    mock.expect_run("fresh-install-preflight.js", timed_out_scan("ios", "AAAA-1111", "scan_timeout"));
    mock.expect_run(
        "fresh-install-preflight.js",
        CmdOutput {
            exit_code: None,
            timed_out: true,
            ..Default::default()
        },
    );
    mock.expect_run("fresh-install-preflight.js", clear_scan("ios", "AAAA-1111"));
    let failure = admit_on(&mut mock, "ios", None).unwrap_err();
    assert_eq!(mock.calls.len(), 2);
    assert_eq!(
        mock.calls.iter().map(scan_wait).collect::<Vec<_>>(),
        [None, Some("4000")]
    );
    assert!(
        failure.detail.starts_with(
            "the admission scan command did not answer within its time; probe_status=invalid; probe_evidence=invalid_response; exit_code=None; timed_out=true; deadline_exceeded=false; "
        ),
        "{}",
        failure.detail
    );
    assert_out_of_time(&failure, 2, "2000,4000");
    assert_eq!(mock.remaining(), 1, "the queued clear answer was never asked for");
}

#[test]
fn fresh_admission_repeats_only_a_typed_timeout_and_never_a_busy_or_failed_scan() {
    let with = |platform: &str, status: &str, evidence: serde_json::Value| CmdOutput {
        exit_code: Some(4),
        stdout: serde_json::json!({"v":1,"platform":platform,
            "deviceId": if platform == "ios" { "AAAA-1111" } else { "emulator-5554" },
            "status":status,"evidence":evidence})
        .to_string(),
        ..Default::default()
    };
    let timeout = serde_json::json!({"reason":"scan_timeout"});
    use qaren::failure::RecoveryAction::{RestoreProcessObservation, WaitForOwner};
    for (platform, output, code, action) in [
        // A busy answer is never scanned again, whatever reason travels with it.
        ("ios", with("ios", "busy", timeout.clone()), FailureCode::DeviceBusy, RestoreProcessObservation),
        ("android", with("android", "busy", timeout.clone()), FailureCode::DeviceBusy, WaitForOwner),
        ("ios", with("ios", "busy", serde_json::json!({"reason":"driver_on_selected_device","pid":812})), FailureCode::DeviceBusy, WaitForOwner),
        // Not about time.
        ("ios", with("ios", "unknown", serde_json::json!({"reason":"scan_failed"})), FailureCode::FreshInstallAdmissionUnknown, RestoreProcessObservation),
        ("ios", with("ios", "unknown", serde_json::json!({"reason":"scan_unavailable"})), FailureCode::FreshInstallAdmissionUnknown, RestoreProcessObservation),
        ("ios", with("ios", "unknown", serde_json::json!({"reason":"observer_failed","pid":812})), FailureCode::FreshInstallAdmissionUnknown, RestoreProcessObservation),
        ("ios", with("ios", "unknown", serde_json::json!({"reason":"driver_identity_unproven","pid":812})), FailureCode::FreshInstallAdmissionUnknown, WaitForOwner),
        // A timeout in a shape the platform's scanner never reports keeps the existing guidance.
        ("android", with("android", "unknown", serde_json::json!({"reason":"observer_timeout","pid":812})), FailureCode::FreshInstallAdmissionUnknown, RestoreProcessObservation),
        ("android", with("android", "unknown", serde_json::json!({"reason":"deadline_exceeded"})), FailureCode::FreshInstallAdmissionUnknown, RestoreProcessObservation),
        ("ios", with("ios", "unknown", serde_json::json!({"reason":"observer_timeout"})), FailureCode::FreshInstallAdmissionUnknown, RestoreProcessObservation),
        ("ios", with("ios", "unknown", serde_json::json!({"reason":"scan_timeout","pid":812})), FailureCode::FreshInstallAdmissionUnknown, RestoreProcessObservation),
        ("ios", with("ios", "unknown", serde_json::json!({"reason":"scan_timeout","candidates":3})), FailureCode::FreshInstallAdmissionUnknown, RestoreProcessObservation),
        ("ios", with("ios", "unknown", serde_json::json!({"reason":"scan_timeout","extra":1})), FailureCode::FreshInstallAdmissionUnknown, RestoreProcessObservation),
        // A member the scanner never writes, even as null, is not its shape.
        ("ios", with("ios", "unknown", serde_json::json!({"reason":"scan_timeout","pid":null})), FailureCode::FreshInstallAdmissionUnknown, RestoreProcessObservation),
        ("android", with("android", "unknown", serde_json::json!({"reason":"scan_timeout","candidates":null})), FailureCode::FreshInstallAdmissionUnknown, RestoreProcessObservation),
        ("ios", with("ios", "unknown", serde_json::json!({"reason":"observer_timeout","pid":812,"candidates":null})), FailureCode::FreshInstallAdmissionUnknown, RestoreProcessObservation),
        ("ios", with("ios", "unknown", serde_json::json!({"reason":"observer_timeout","pid":812,"candidates":2})), FailureCode::FreshInstallAdmissionUnknown, RestoreProcessObservation),
        ("ios", with("ios", "unknown", serde_json::json!({"reason":"deadline_exceeded","pid":null})), FailureCode::FreshInstallAdmissionUnknown, RestoreProcessObservation),
        ("ios", with("ios", "unknown", serde_json::json!({"reason":"deadline_exceeded","candidates":2})), FailureCode::FreshInstallAdmissionUnknown, RestoreProcessObservation),
        ("ios", CmdOutput { exit_code: Some(0), ..with("ios", "unknown", timeout.clone()) }, FailureCode::FreshInstallAdmissionUnknown, RestoreProcessObservation),
        ("ios", CmdOutput { exit_code: Some(1), ..with("ios", "unknown", timeout.clone()) }, FailureCode::FreshInstallAdmissionUnknown, RestoreProcessObservation),
        // An unknown without evidence stays the unnamed unknown it was.
        ("android", CmdOutput { exit_code: Some(4), ..CmdOutput::success(r#"{"v":1,"platform":"android","deviceId":"emulator-5554","status":"unknown"}"#) }, FailureCode::FreshInstallAdmissionUnknown, RestoreProcessObservation),
    ] {
        let mut mock = MockRunner::new();
        mock.expect_run("fresh-install-preflight.js", output);
        mock.expect_run("fresh-install-preflight.js", clear_scan(platform, if platform == "ios" { "AAAA-1111" } else { "emulator-5554" }));
        let failure = admit_on(&mut mock, platform, None).unwrap_err();
        assert_eq!(failure.code, code, "{}", failure.detail);
        assert_eq!(failure.build_recovery().unwrap().action, action, "{}", failure.detail);
        assert!(!failure.detail.contains("scan_timeouts_ms"), "{}", failure.detail);
        assert_eq!(admission_failure_summary(&failure)["attempts"], 1);
        assert_eq!(mock.calls.len(), 1);
        assert_eq!(mock.remaining(), 1, "the queued clear answer was never asked for");
    }
    // Forms the evidence decoder accepts but the scanner never writes, exactly as they would arrive.
    for evidence in [
        r#"["scan_timeout",null,null]"#,
        r#"{"reason":{"scan_timeout":null}}"#,
        r#"["observer_timeout",812,null]"#,
        r#"{"reason":{"deadline_exceeded":null},"pid":812}"#,
    ] {
        let mut mock = MockRunner::new();
        mock.expect_run(
            "fresh-install-preflight.js",
            CmdOutput {
                exit_code: Some(4),
                stdout: format!(r#"{{"v":1,"platform":"ios","deviceId":"AAAA-1111","status":"unknown","evidence":{evidence}}}"#),
                ..Default::default()
            },
        );
        mock.expect_run("fresh-install-preflight.js", clear_scan("ios", "AAAA-1111"));
        let failure = admit(&mut mock, None).unwrap_err();
        assert_eq!(failure.build_recovery().unwrap().action, RestoreProcessObservation, "{evidence}");
        assert!(!failure.detail.contains("scan_timeouts_ms"), "{evidence}: {}", failure.detail);
        assert_eq!(mock.remaining(), 1, "{evidence}: the queued clear answer was never asked for");
    }
    // A scan that timed out and is then answered busy: the busy answer ends it.
    let mut mock = MockRunner::new();
    mock.expect_run("fresh-install-preflight.js", timed_out_scan("ios", "AAAA-1111", "scan_timeout"));
    mock.expect_run("fresh-install-preflight.js", admission_output("busy", "driver_on_selected_device"));
    mock.expect_run("fresh-install-preflight.js", clear_scan("ios", "AAAA-1111"));
    let failure = admit(&mut mock, None).unwrap_err();
    assert_eq!(failure.code, FailureCode::DeviceBusy);
    assert_eq!(failure.build_recovery().unwrap().action, WaitForOwner);
    let summary = admission_failure_summary(&failure);
    assert_eq!((summary["attempts"].as_u64(), summary["initialReason"].as_str(), summary["terminalReason"].as_str()), (Some(2), Some("scan_timeout"), Some("driver_on_selected_device")));
    assert_eq!(mock.remaining(), 1);
}

#[test]
fn fresh_admission_keeps_one_identity_reprobe_beside_the_longer_scans() {
    let clear = || admission_output("clear", "scan_failed");
    let identity = || admission_output("unknown", "executable_identity_unproven");
    let timeout = || timed_out_scan("ios", "AAAA-1111", "scan_timeout");
    for (outputs, waits, terminal) in [
        // The re-probe repeats the wait in force; the next timeout moves on from it.
        (vec![identity(), timeout(), clear()], vec![None, None, Some("4000")], "clear"),
        (vec![timeout(), identity(), clear()], vec![None, Some("4000"), Some("4000")], "clear"),
        (vec![timeout(), identity(), identity()], vec![None, Some("4000"), Some("4000")], "executable_identity_unproven"),
    ] {
        let mut mock = MockRunner::new();
        let attempts = outputs.len();
        for output in outputs {
            mock.expect_run("fresh-install-preflight.js", output);
        }
        let summary = match admit(&mut mock, None) {
            Ok(summary) => serde_json::to_value(summary).unwrap(),
            Err(failure) => {
                assert_eq!(
                    failure.build_recovery().unwrap().action,
                    qaren::failure::RecoveryAction::WaitForOwner
                );
                admission_failure_summary(&failure)
            }
        };
        assert_eq!(summary["terminalReason"], terminal);
        assert_eq!(summary["attempts"], attempts);
        assert_eq!(mock.calls.iter().map(scan_wait).collect::<Vec<_>>(), waits);
        assert_eq!(mock.remaining(), 0);
    }
    // A re-probe is cut to the room its command has, like any other scan, but never below the scanner's 2 s.
    let mut mock = MockRunner::new();
    mock.advance_on = Some(("fresh-install-preflight.js".into(), 9_000));
    for output in [timeout(), timeout(), identity(), identity()] {
        mock.expect_run("fresh-install-preflight.js", output);
    }
    let failure = admit(&mut mock, None).unwrap_err();
    assert_eq!(mock.calls.iter().map(scan_wait).collect::<Vec<_>>(), [None, Some("4000"), Some("8000"), None]);
    assert!(failure.detail.starts_with("admission allowance expired; "), "{}", failure.detail);
    assert_out_of_time(&failure, 4, "2000,4000,8000,2000");
}

#[test]
fn fresh_admission_scans_are_bounded_by_the_allowance_and_the_pause() {
    // Scans that cost no time at all: 53 fit before the room for a 2 s wait is gone.
    let mut mock = MockRunner::new();
    for _ in 0..53 {
        mock.expect_run("fresh-install-preflight.js", timed_out_scan("ios", "AAAA-1111", "observer_timeout"));
    }
    let failure = admit(&mut mock, None).unwrap_err();
    let summary = admission_failure_summary(&failure);
    assert_eq!((summary["attempts"].as_u64(), summary["elapsedMs"].as_u64()), (Some(53), Some(26_500)));
    assert_eq!(mock.calls.len(), 53);
    assert_eq!(scan_wait(mock.calls.last().unwrap()), None, "the last scan had room for 2 s only");
    assert_eq!(mock.remaining(), 0);
    // With the identity re-probe last, 54 is the most; the saved note survives with that count.
    let mut mock = MockRunner::new();
    for _ in 0..52 {
        mock.expect_run("fresh-install-preflight.js", timed_out_scan("ios", "AAAA-1111", "observer_timeout"));
    }
    for _ in 0..2 {
        mock.expect_run("fresh-install-preflight.js", admission_output("unknown", "executable_identity_unproven"));
    }
    let failure = admit(&mut mock, None).unwrap_err();
    assert_eq!(admission_failure_summary(&failure)["attempts"], 54);
    let saved: serde_json::Value =
        serde_json::from_str(&qaren::redact::durable_json(&failure).unwrap()).unwrap();
    let kept: serde_json::Value = serde_json::from_str(saved["evidence"][0].as_str().unwrap()).unwrap();
    assert_eq!(kept["attempts"], 54);
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn fresh_admission_cancelled_while_pausing_before_a_longer_scan_stops() {
    // With a long allowance and with one that has no room left after the pause: cancellation wins both times.
    for allowance in [30_000, 700] {
        let mut mock = MockRunner::new();
        let start = mock.monotonic_ms();
        mock.cancel_at_ms = Some((start + 300, "cancelled".into()));
        mock.advance_on = Some(("fresh-install-preflight.js".into(), 100));
        mock.expect_run(
            "fresh-install-preflight.js",
            timed_out_scan("ios", "AAAA-1111", "scan_timeout"),
        );
        let failure = admit(&mut mock, Some(start + allowance)).unwrap_err();
        assert_eq!(failure.code, FailureCode::RunCancelled, "{allowance}");
        let summary = admission_failure_summary(&failure);
        assert_eq!((summary["attempts"].as_u64(), summary["terminalReason"].as_str()), (Some(1), Some("cancelled")));
        assert_eq!(mock.calls.len(), 1);
    }
}

// AI-469: the check before dependencies. It reads its own answers; strict admission is not involved.
fn driver_answer(platform: &str, status: &str, evidence: Option<serde_json::Value>) -> CmdOutput {
    let device = if platform == "ios" { "AAAA-1111" } else { "emulator-5554" };
    let mut answer = serde_json::json!({"v": 1, "platform": platform, "deviceId": device, "check": "driver", "status": status});
    if let Some(evidence) = evidence {
        answer["evidence"] = evidence;
    }
    CmdOutput {
        exit_code: Some(if status == "clear" { 0 } else { 4 }),
        stdout: answer.to_string(),
        ..Default::default()
    }
}

fn found(platform: &str, driver: &str) -> CmdOutput {
    let mut evidence = serde_json::json!({"reason": "driver_on_selected_device", "driver": driver});
    if platform == "ios" {
        evidence["pid"] = 4242.into();
    }
    driver_answer(platform, "busy", Some(evidence))
}

fn driver_preflight(
    mock: &mut MockRunner,
    platform: &str,
) -> Result<Vec<(String, String)>, qaren::failure::Failure> {
    let android = core::AndroidEnv {
        serial: "emulator-5554".into(),
        server_port: 5038,
        platform_tools: "/android/platform-tools".into(),
    };
    core::foreign_driver_preflight(
        mock,
        Path::new("/node"),
        Path::new("/runtime"),
        Path::new("/app"),
        if platform == "ios" { "AAAA-1111" } else { "emulator-5554" },
        (platform == "android").then_some(&android),
    )
}

// The result word and the detail note.
fn preflight_notes(notes: &[(String, String)]) -> (&str, &str) {
    assert_eq!(
        notes.iter().map(|(key, _)| key.as_str()).collect::<Vec<_>>(),
        ["driver_preflight", "driver_preflight_detail"]
    );
    (notes[0].1.as_str(), notes[1].1.as_str())
}

const DRIVER_NEXT_ACTION: &str = "wait for the other automation session on this device to finish, then run the same command again; QaReN did not stop it and did not restart the device";

#[test]
fn driver_preflight_clear_is_one_scan_of_its_own() {
    let observer = std::env::current_exe().unwrap().into_os_string().into_string().unwrap();
    for platform in ["ios", "android"] {
        let mut mock = MockRunner::new();
        let started = mock.now_epoch_ms();
        mock.expect_run("fresh-install-preflight.js", driver_answer(platform, "clear", None));
        let notes = driver_preflight(&mut mock, platform).unwrap();
        assert_eq!(
            preflight_notes(&notes),
            ("clear", "scans=1; elapsed_ms=0; last_answer=clear")
        );
        assert_eq!(mock.calls.len(), 1);
        let device = if platform == "ios" { "AAAA-1111" } else { "emulator-5554" };
        let mut args = vec![
            "/runtime/qa/fresh-install-preflight.js",
            "--platform",
            platform,
            "--device",
            device,
            "--check",
            "driver",
        ];
        if platform == "ios" {
            args.extend(["--process-observer", observer.as_str()]);
        }
        let spec = CmdSpec::new("driver-preflight", "/node", &args, 10).cwd(Path::new("/app"));
        assert_eq!(mock.calls[0].label, spec.label);
        assert_eq!(mock.calls[0].args, spec.args);
        assert_eq!(mock.calls[0].timeout_seconds, 10);
        assert_eq!(mock.calls[0].cwd, spec.cwd);
        // The Android scan goes through the run's adb server to the borrowed device only.
        let env = |name: &str| mock.calls[0].env.iter().find(|(key, _)| key == name).map(|(_, value)| value.as_str());
        assert_eq!(env("ANDROID_SERIAL"), (platform == "android").then_some("emulator-5554"));
        assert_eq!(env("ADB_SERVER_SOCKET").is_some(), platform == "android");
        assert_eq!(mock.now_epoch_ms(), started, "no pause after a clear answer");
    }
}

#[test]
fn driver_preflight_refuses_a_driver_that_stays_and_names_its_class() {
    for (platform, driver, opening) in [
        (
            "ios",
            "maestro_ios_runner",
            "a Maestro iOS UI-test runner (host process 4242) was found on the selected device before dependencies and no later scan proved it gone; driver=maestro_ios_runner; driver_pid=4242; ",
        ),
        (
            "ios",
            "xcodebuild_test",
            "an xcodebuild test session (host process 4242) was found on the selected device before dependencies and no later scan proved it gone; driver=xcodebuild_test; driver_pid=4242; ",
        ),
        (
            "android",
            "uiautomator",
            "a UIAutomator process was found on the selected device before dependencies and no later scan proved it gone; driver=uiautomator; ",
        ),
    ] {
        let mut mock = MockRunner::new();
        let started = mock.now_epoch_ms();
        for _ in 0..3 {
            mock.expect_run("fresh-install-preflight.js", found(platform, driver));
        }
        // A fourth answer is never asked for.
        mock.expect_run("fresh-install-preflight.js", driver_answer(platform, "clear", None));
        let failure = driver_preflight(&mut mock, platform).unwrap_err();
        assert_eq!((mock.calls.len(), mock.remaining()), (3, 1), "{driver}");
        assert!(mock.calls.iter().all(|call| call.label == "driver-preflight"));
        assert_eq!(mock.now_epoch_ms() - started, 4_000, "two pauses of two seconds");
        assert_eq!(
            (failure.phase.as_str(), failure.code, failure.subreason.as_deref()),
            ("preflight", FailureCode::DeviceBusy, Some("foreign-driver"))
        );
        assert_eq!(
            failure.detail.as_str(),
            format!("{opening}scans=3; driver_scans=3; last_answer=driver; observed_ms=4000")
        );
        assert_eq!(failure.next_action.as_str(), DRIVER_NEXT_ACTION);
        assert!(failure.evidence.is_empty());
        let recovery = failure.build_recovery().unwrap();
        assert_eq!(recovery.reason, qaren::failure::RecoveryReason::ForeignAdmissionUnresolved);
        assert_eq!(recovery.action, qaren::failure::RecoveryAction::WaitForOwner);
        assert_eq!(recovery.next_rung, Some(0));
        assert!(!recovery.destroys_state && !recovery.requires_user_ok);
    }
}

#[test]
fn driver_preflight_goes_on_when_a_later_complete_scan_finds_no_driver() {
    // One or two scans with the driver, then a complete scan without it: clear, or only a build.
    for (driver_scans, last, last_word) in [
        (1, driver_answer("ios", "clear", None), "clear"),
        (2, driver_answer("ios", "clear", None), "clear"),
        (1, found("ios", "xcodebuild_build"), "build_only"),
    ] {
        let mut mock = MockRunner::new();
        let started = mock.now_epoch_ms();
        for _ in 0..driver_scans {
            mock.expect_run("fresh-install-preflight.js", found("ios", "maestro_ios_runner"));
        }
        mock.expect_run("fresh-install-preflight.js", last);
        let notes = driver_preflight(&mut mock, "ios").unwrap();
        let (result, detail) = preflight_notes(&notes);
        assert_eq!(result, "clear_after_recheck");
        assert_eq!(
            detail,
            format!("scans={}; elapsed_ms={}; last_answer={last_word}", driver_scans + 1, 2_000 * driver_scans)
        );
        assert_eq!(mock.now_epoch_ms() - started, 2_000 * driver_scans as u64);
        assert_eq!(mock.remaining(), 0);
    }
}

#[test]
fn driver_preflight_goes_on_past_a_build_and_past_an_answer_that_proves_nothing() {
    let unknown = |evidence: serde_json::Value| driver_answer("ios", "unknown", Some(evidence));
    let strict_busy = CmdOutput {
        exit_code: Some(4),
        stdout: r#"{"v":1,"platform":"ios","deviceId":"AAAA-1111","status":"busy","evidence":{"reason":"driver_on_selected_device","pid":812}}"#.into(),
        ..Default::default()
    };
    let mut other_device = driver_answer("ios", "clear", None);
    other_device.stdout = other_device.stdout.replace("AAAA-1111", "BBBB-2222");
    let mut other_check = driver_answer("ios", "clear", None);
    other_check.stdout = other_check.stdout.replace("\"check\":\"driver\"", "\"check\":\"strict\"");
    for (answer, result, word) in [
        (found("ios", "xcodebuild_build"), "build_only", "build_only"),
        (unknown(serde_json::json!({"reason": "driver_identity_unproven", "pid": 20})), "unproven", "driver_identity_unproven"),
        (unknown(serde_json::json!({"reason": "scan_timeout"})), "unproven", "scan_timeout"),
        (unknown(serde_json::json!({"reason": "candidate_budget_exceeded", "candidates": 65})), "unproven", "candidate_budget_exceeded"),
        (driver_answer("ios", "unknown", None), "unproven", "unavailable"),
        // An answer of strict admission, as a runtime without this check would give for the same command.
        (strict_busy, "unproven", "invalid_response"),
        (other_device, "unproven", "envelope_mismatch"),
        (other_check, "unproven", "envelope_mismatch"),
        (CmdOutput::failed(1, "not scripted"), "unproven", "invalid_response"),
        (CmdOutput { timed_out: true, ..Default::default() }, "unproven", "scan_timeout"),
    ] {
        let mut mock = MockRunner::new();
        let started = mock.now_epoch_ms();
        mock.expect_run("fresh-install-preflight.js", answer);
        mock.expect_run("fresh-install-preflight.js", driver_answer("ios", "clear", None));
        let notes = driver_preflight(&mut mock, "ios").unwrap();
        assert_eq!(
            preflight_notes(&notes),
            (result, format!("scans=1; elapsed_ms=0; last_answer={word}").as_str())
        );
        assert_eq!((mock.calls.len(), mock.remaining()), (1, 1), "{word}: one scan, no re-check");
        assert_eq!(mock.now_epoch_ms(), started);
    }
}

#[test]
fn driver_preflight_keeps_a_driver_it_found_until_a_complete_scan_clears_it() {
    let unknown = || driver_answer("ios", "unknown", Some(serde_json::json!({"reason": "scan_timeout"})));
    // Found once, then two answers that prove nothing: refused, and the refusal says what the scans saw.
    let mut mock = MockRunner::new();
    mock.expect_run("fresh-install-preflight.js", found("ios", "maestro_ios_runner"));
    mock.expect_run("fresh-install-preflight.js", unknown());
    mock.expect_run("fresh-install-preflight.js", unknown());
    mock.expect_run("fresh-install-preflight.js", driver_answer("ios", "clear", None));
    let failure = driver_preflight(&mut mock, "ios").unwrap_err();
    assert_eq!((mock.calls.len(), mock.remaining()), (3, 1));
    assert_eq!(failure.code, FailureCode::DeviceBusy);
    assert!(failure.detail.ends_with("; driver=maestro_ios_runner; driver_pid=4242; scans=3; driver_scans=1; last_answer=scan_timeout; observed_ms=4000"), "{}", failure.detail);

    // Found, an answer that proves nothing, then a complete scan without it: the run goes on.
    let mut mock = MockRunner::new();
    mock.expect_run("fresh-install-preflight.js", found("ios", "maestro_ios_runner"));
    mock.expect_run("fresh-install-preflight.js", unknown());
    mock.expect_run("fresh-install-preflight.js", driver_answer("ios", "clear", None));
    let notes = driver_preflight(&mut mock, "ios").unwrap();
    assert_eq!(preflight_notes(&notes).0, "clear_after_recheck");
    assert_eq!(mock.remaining(), 0);

    // Another driver found later is the one named.
    let mut mock = MockRunner::new();
    mock.expect_run("fresh-install-preflight.js", found("ios", "maestro_ios_runner"));
    mock.expect_run("fresh-install-preflight.js", found("ios", "webdriveragent"));
    mock.expect_run("fresh-install-preflight.js", found("ios", "webdriveragent"));
    let failure = driver_preflight(&mut mock, "ios").unwrap_err();
    assert!(failure.detail.starts_with("a WebDriverAgent runner (host process 4242) was found"), "{}", failure.detail);
    assert!(failure.detail.contains("; driver=webdriveragent; driver_pid=4242; scans=3; driver_scans=3; "));
}

#[test]
fn driver_preflight_reads_no_answer_after_its_allowance() {
    // Each scan takes five seconds: the second answer arrives at the twelfth second and is not read.
    let mut mock = MockRunner::new();
    let started = mock.now_epoch_ms();
    mock.advance_on = Some(("fresh-install-preflight.js".into(), 5_000));
    mock.expect_run("fresh-install-preflight.js", found("ios", "maestro_ios_runner"));
    mock.expect_run("fresh-install-preflight.js", driver_answer("ios", "clear", None));
    mock.expect_run("fresh-install-preflight.js", driver_answer("ios", "clear", None));
    let failure = driver_preflight(&mut mock, "ios").unwrap_err();
    assert_eq!((mock.calls.len(), mock.remaining()), (2, 1));
    assert_eq!(mock.now_epoch_ms() - started, 12_000);
    assert_eq!(
        mock.calls.iter().map(|call| call.timeout_seconds).collect::<Vec<_>>(),
        [10, 5],
        "a scan's command gets what the allowance leaves, at most ten seconds"
    );
    assert!(failure.detail.ends_with("; scans=2; driver_scans=1; last_answer=deadline_exceeded; observed_ms=12000"), "{}", failure.detail);

    // A driver found when no further scan fits after a pause: refused at once, naming what that scan saw.
    let mut mock = MockRunner::new();
    let started = mock.now_epoch_ms();
    mock.advance_on = Some(("fresh-install-preflight.js".into(), 9_500));
    mock.expect_run("fresh-install-preflight.js", found("ios", "maestro_ios_runner"));
    mock.expect_run("fresh-install-preflight.js", driver_answer("ios", "clear", None));
    let failure = driver_preflight(&mut mock, "ios").unwrap_err();
    assert_eq!((mock.calls.len(), mock.remaining()), (1, 1));
    assert_eq!(mock.now_epoch_ms() - started, 9_500, "no pause before a refusal");
    assert!(failure.detail.ends_with("; scans=1; driver_scans=1; last_answer=driver; observed_ms=9500"), "{}", failure.detail);

    // The same late answer with no driver seen before it: nothing is established and the run goes on.
    let mut mock = MockRunner::new();
    mock.advance_on = Some(("fresh-install-preflight.js".into(), 12_000));
    mock.expect_run("fresh-install-preflight.js", found("ios", "maestro_ios_runner"));
    let notes = driver_preflight(&mut mock, "ios").unwrap();
    assert_eq!(
        preflight_notes(&notes),
        ("unproven", "scans=1; elapsed_ms=12000; last_answer=deadline_exceeded")
    );
}

#[test]
fn driver_preflight_cancelled_in_the_pause_stops_before_another_scan() {
    let mut mock = MockRunner::new();
    let started = mock.now_epoch_ms();
    mock.cancel_at_ms = Some((started + 1_000, "SIGINT".into()));
    mock.expect_run("fresh-install-preflight.js", found("ios", "maestro_ios_runner"));
    mock.expect_run("fresh-install-preflight.js", driver_answer("ios", "clear", None));
    let failure = driver_preflight(&mut mock, "ios").unwrap_err();
    assert_eq!((failure.phase.as_str(), failure.code), ("preflight", FailureCode::RunCancelled));
    assert_eq!((mock.calls.len(), mock.remaining()), (1, 1));
}

#[test]
fn driver_preflight_reads_only_an_answer_whose_members_agree() {
    let busy = |platform: &str, evidence: serde_json::Value| driver_answer(platform, "busy", Some(evidence));
    let d = "driver_on_selected_device";
    let mut exit_zero = found("ios", "maestro_ios_runner");
    exit_zero.exit_code = Some(0);
    let mut clear_exit_four = driver_answer("ios", "clear", None);
    clear_exit_four.exit_code = Some(4);
    // A null envelope member: the closed type would read it as absent.
    let mut evidence_null = driver_answer("ios", "clear", None);
    evidence_null.stdout = evidence_null.stdout.replace("\"v\":1", "\"v\":1,\"evidence\":null");
    let mut extra_member = driver_answer("ios", "clear", None);
    extra_member.stdout = extra_member.stdout.replace("\"v\":1", "\"v\":1,\"note\":\"/private/tool\"");
    for (platform, answer, word) in [
        // A class outside the list, a class of the other platform, a pid where none belongs or none where one does.
        ("ios", busy("ios", serde_json::json!({"reason": d, "pid": 5, "driver": "/private/tool"})), "invalid_evidence"),
        ("ios", busy("ios", serde_json::json!({"reason": d, "pid": 5, "driver": "uiautomator"})), "invalid_evidence"),
        ("ios", busy("ios", serde_json::json!({"reason": d, "driver": "maestro_ios_runner"})), "invalid_evidence"),
        ("ios", busy("ios", serde_json::json!({"reason": d, "pid": 0, "driver": "maestro_ios_runner"})), "invalid_evidence"),
        ("ios", busy("ios", serde_json::json!({"reason": d, "pid": 5})), "invalid_evidence"),
        ("ios", busy("ios", serde_json::json!({"reason": d, "pid": 5, "driver": "maestro_ios_runner", "candidates": 2})), "invalid_evidence"),
        ("ios", busy("ios", serde_json::json!({"reason": d, "pid": 5, "driver": "maestro_ios_runner", "command": "/private/tool"})), "invalid_evidence"),
        ("ios", busy("ios", serde_json::json!({"reason": d, "pid": null, "driver": "maestro_ios_runner"})), "invalid_evidence"),
        // A null member that the closed type would read as absent: still not an answer of the scanner.
        ("ios", busy("ios", serde_json::json!({"reason": d, "pid": 5, "driver": "maestro_ios_runner", "candidates": null})), "invalid_evidence"),
        ("ios", busy("ios", serde_json::json!({"reason": "scan_failed", "pid": 5, "driver": "maestro_ios_runner"})), "invalid_evidence"),
        ("ios", busy("ios", serde_json::json!([d])), "invalid_evidence"),
        ("android", busy("android", serde_json::json!({"reason": d, "driver": "maestro_ios_runner"})), "invalid_evidence"),
        ("android", busy("android", serde_json::json!({"reason": d, "driver": "xcodebuild_build"})), "invalid_evidence"),
        ("android", busy("android", serde_json::json!({"reason": d, "pid": 5, "driver": "uiautomator"})), "invalid_evidence"),
        // Status, exit code and evidence that do not belong together.
        ("ios", driver_answer("ios", "unknown", Some(serde_json::json!({"reason": d, "pid": 5}))), "invalid_response"),
        ("ios", driver_answer("ios", "unknown", Some(serde_json::json!({"reason": "scan_failed", "driver": "maestro_cli"}))), "invalid_response"),
        ("ios", driver_answer("ios", "clear", Some(serde_json::json!({"reason": "scan_failed"}))), "invalid_response"),
        ("ios", driver_answer("ios", "busy", None), "invalid_response"),
        ("ios", exit_zero, "invalid_response"),
        ("ios", clear_exit_four, "invalid_response"),
        ("ios", extra_member, "invalid_response"),
        ("ios", evidence_null, "invalid_response"),
        ("android", driver_answer("ios", "clear", None), "envelope_mismatch"),
    ] {
        let mut mock = MockRunner::new();
        mock.expect_run("fresh-install-preflight.js", answer.clone());
        let notes = driver_preflight(&mut mock, platform).unwrap();
        let (result, detail) = preflight_notes(&notes);
        assert_eq!(
            (result, detail),
            ("unproven", format!("scans=1; elapsed_ms=0; last_answer={word}").as_str()),
            "{}",
            answer.stdout
        );
        assert!(!detail.contains("/private/tool"));
    }
    // The same answers after a driver was found: they neither clear it nor replace it.
    let mut mock = MockRunner::new();
    mock.expect_run("fresh-install-preflight.js", found("android", "uiautomator"));
    mock.expect_run("fresh-install-preflight.js", busy("android", serde_json::json!({"reason": d, "driver": "xcodebuild_build"})));
    mock.expect_run("fresh-install-preflight.js", driver_answer("ios", "clear", None));
    let failure = driver_preflight(&mut mock, "android").unwrap_err();
    assert!(failure.detail.ends_with("; driver=uiautomator; scans=3; driver_scans=1; last_answer=envelope_mismatch; observed_ms=4000"), "{}", failure.detail);
}

fn request() -> CoreRequest {
    CoreRequest {
        video_policy: Default::default(),
        run_id: RUN.to_string(),
        t0: 1_770_000_000_000,
        walk_budget_ms: 300_000,
        step_budget_ms: None,
        attach_budget_ms: 120_000,
        plan: "1. Tap \"Tasks\"\n✓ \"Tasks\"\n".to_string(),
        prepared: serde_json::json!({"hash":"test","blocks":[]}),
        preflight_calls: vec![],
        platform: "ios".to_string(),
        app_id: "com.rndevagent.testapp".to_string(),
        app_root: PathBuf::from("/tmp/app"),
        own_blocks_only: false,
        run_dir: PathBuf::from("/tmp/qaren-runs/check"),
        lease: format!("{RUN}:abcdef0123456789abcdef0123456789"),
        login_block: None,
        login_marker: None,
        app_source: None,
        screen_content: None,
        interaction: None,
        mock_scenario: None,
        play_protect_auto_decline: None,
        continued: None,
        private_history: false,
        pace_ms: None,
        target: CoreTarget {
            device_id: "AAAA-1111".to_string(),
            device_name: "qaren-check".to_string(),
            metro_port: 8791,
            metro_url_for_device: "http://127.0.0.1:8791".to_string(),
            worktree: PathBuf::from("/tmp/app"),
            metro_bundle_requests: None,
            manifest_warm: None,
            warm_lane: false,
            android_launch_url: None,
            ios_physical: None,
        },
    }
}

fn budgets() -> Budgets {
    Budgets {
        walk_seconds: 60,
        step_seconds: 10,
    }
}

fn envelope(seq: u64, kind: &str, payload: &str) -> String {
    format!(r#"{{"v":1,"runId":"{RUN}","seq":{seq},"type":"{kind}","payload":{payload}}}"#)
}

fn row(line: u64, attempt: u64, outcome: &str) -> String {
    format!(
        r#"{{"block":"plan","line":{line},"attempt":{attempt},"kind":"step","resolvedBy":"exact","ref":"@e3","screenshot":"screenshots/{line:02}.png","t":{},"outcome":"{outcome}","text":"Tap \"Tasks\""}}"#,
        line * 100
    )
}

fn pass_ledger(rows: &[String]) -> String {
    format!(
        r#"{{"verdict":"PASS","path":"walk","blocks":[{{"key":"plan","outcome":"pass","source":"discovered"}}],"steps":[{}],"jev":{{"calls":0,"medianMs":0}},"llmTurns":0,"escapes":0,"recoveries":0}}"#,
        rows.join(",")
    )
}

fn spec() -> qaren::exec::CmdSpec {
    core::spawn_spec(
        Path::new("/usr/local/bin/node"),
        Path::new("/runtime"),
        Path::new("/tmp/app"),
        &request().lease,
        None,
    )
}

fn run_child(mock: &mut MockRunner, log: &Path) -> core::CoreOutcome {
    let child = core::spawn(mock, &spec(), log, &request()).unwrap();
    core::wait(mock, child, budgets(), &mut |_, _| {})
}

#[test]
fn candidate_provenance_diagnostics_are_value_free_and_private_without_inputs() {
    let repo = common::temp_repo();
    let event = serde_json::json!({
        "kind": "label-provenance", "line": 2, "requested": true, "sampleCount": 3,
        "nodeIndex": 47, "differedFields": ["frame", "parentIndex"], "deadlineExpired": true,
        "outcome": "source-changed", "directLabelIndices": [0, 47]
    });
    let mut with_raw = event.clone();
    with_raw["value"] = "private-diagnostic-canary".into();
    let mut invalid = event.clone();
    invalid["differedFields"] = serde_json::json!(["private-diagnostic-canary"]);
    let stdout = format!(
        "{}\n{}\n{}\n",
        envelope(2, "diagnostic", &with_raw.to_string()),
        envelope(3, "diagnostic", &invalid.to_string()),
        envelope(4, "result", &pass_ledger(&[]))
    );
    let mut mock = MockRunner::new();
    mock.expect_spawn_piped("walk.js", 9000, &stdout, Some(0));
    let result = run_child(&mut mock, &repo.join("core.log"));
    assert_eq!(result.verdict, Verdict::Pass);
    let path = repo.join("core-diagnostics.jsonl");
    let stored = std::fs::read_to_string(&path).unwrap();
    assert_eq!(stored.lines().count(), 1);
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(stored.trim()).unwrap(),
        event
    );
    assert!(!stored.contains("private-diagnostic-canary"));
    assert!(!std::fs::read_to_string(repo.join("core.log"))
        .unwrap_or_default()
        .contains("label-provenance"));
    assert!(!serde_json::to_string(&result.ledger)
        .unwrap()
        .contains("label-provenance"));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            std::fs::metadata(path).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }
}

#[test]
fn an_interruption_rejection_is_persisted_without_runtime_inputs_or_a_later_miss() {
    for veto in ["later-target", "uncovered-target"] {
        let repo = common::temp_repo();
        let event = serde_json::json!({
            "kind": "interruption-rejected", "line": 7, "veto": veto,
            "targetIndex": 1, "exactDeclineCount": 6
        });
        let mut malformed = event.clone();
        malformed["label"] = "Close".into();
        let stdout = format!(
            "{}\n{}\n{}\n",
            envelope(2, "diagnostic", &event.to_string()),
            envelope(3, "diagnostic", &malformed.to_string()),
            envelope(4, "result", &pass_ledger(&[]))
        );
        let mut mock = MockRunner::new();
        mock.expect_spawn_piped("walk.js", 9000, &stdout, Some(0));
        let result = run_child(&mut mock, &repo.join("core.log"));
        assert_eq!(result.verdict, Verdict::Pass);
        let stored = std::fs::read_to_string(repo.join("core-diagnostics.jsonl")).unwrap();
        assert_eq!(stored.lines().count(), 1);
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(stored.trim()).unwrap(),
            event
        );
        assert!(!stored.contains("Close"));
    }
}

#[test]
fn containment_provenance_resolution_stays_private_and_value_free() {
    for (outcome, resolved_by, requested) in [
        ("deadline-clean", "containment", true),
        ("unavailable", "aggregate-visibility", false),
    ] {
        let repo = common::temp_repo();
        let event = serde_json::json!({
            "kind": "label-provenance", "line": 2, "requested": requested, "sampleCount": 3,
            "nodeIndex": 47, "differedFields": ["frame", "parentIndex"], "deadlineExpired": true,
            "outcome": outcome, "resolvedBy": resolved_by
        });
        let mut with_raw = event.clone();
        with_raw["value"] = "private-diagnostic-canary".into();
        let mut invalid = event.clone();
        invalid["resolvedBy"] = "private-diagnostic-canary".into();
        let mut legacy = event.clone();
        legacy["outcome"] = "deadline".into();
        legacy["resolvedBy"] = "containment".into();
        let mut unknown = event.clone();
        unknown["outcome"] = "unknown-timeout".into();
        let stdout = format!(
            "{}\n{}\n{}\n{}\n{}\n",
            envelope(2, "diagnostic", &with_raw.to_string()),
            envelope(3, "diagnostic", &invalid.to_string()),
            envelope(4, "diagnostic", &legacy.to_string()),
            envelope(5, "diagnostic", &unknown.to_string()),
            envelope(6, "result", &pass_ledger(&[]))
        );
        let mut mock = MockRunner::new();
        mock.expect_spawn_piped("walk.js", 9000, &stdout, Some(0));
        let result = run_child(&mut mock, &repo.join("core.log"));
        assert_eq!(result.verdict, Verdict::Pass);
        let path = repo.join("core-diagnostics.jsonl");
        let stored = std::fs::read_to_string(&path).unwrap();
        assert_eq!(stored.lines().count(), 1);
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(stored.trim()).unwrap(),
            event
        );
        assert!(!stored.contains("private-diagnostic-canary"));
        assert!(!std::fs::read_to_string(repo.join("core.log"))
            .unwrap_or_default()
            .contains("label-provenance"));
        assert!(!serde_json::to_string(&result.ledger)
            .unwrap()
            .contains("label-provenance"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(path).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
    }
}

#[test]
fn target_miss_diagnostics_stay_private_without_runtime_inputs() {
    let repo = common::temp_repo();
    let event = serde_json::json!({
        "kind": "target-miss", "line": 1, "reason": "only-in-aggregated-label", "truncated": false,
        "candidates": [{"identifier": "coverage-card", "label": "Coverage, Details", "match": "inside-label", "aggregated": true}]
    });
    let mut invalid = event.clone();
    invalid["candidates"][0]["value"] = "unallowed".into();
    let stdout = format!(
        "{}\n{}\n{}\n",
        envelope(2, "diagnostic", &event.to_string()),
        envelope(3, "diagnostic", &invalid.to_string()),
        envelope(4, "result", &pass_ledger(&[]))
    );
    let mut mock = MockRunner::new();
    mock.expect_spawn_piped("walk.js", 9000, &stdout, Some(0));
    let result = run_child(&mut mock, &repo.join("core.log"));
    assert_eq!(result.verdict, Verdict::Pass);
    let path = repo.join("core-diagnostics.jsonl");
    let stored = std::fs::read_to_string(&path).unwrap();
    assert_eq!(stored.lines().count(), 1);
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(stored.trim()).unwrap(),
        event
    );
    assert!(!std::fs::read_to_string(repo.join("core.log"))
        .unwrap_or_default()
        .contains("coverage-card"));
    assert!(!serde_json::to_string(&result.ledger)
        .unwrap()
        .contains("coverage-card"));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            std::fs::metadata(path).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }
}

#[test]
fn target_miss_diagnostics_redact_inputs_and_reject_unbounded_candidates() {
    use qaren::redact::{with_input_scope, InputValues};
    use std::ffi::OsString;
    use std::sync::Arc;
    let repo = common::temp_repo();
    let secret = "synthetic-private-slot";
    let inputs = Arc::new(InputValues::from_entries([
        (OsString::from("QAREN_INPUT_NAME"), OsString::from(secret)),
        (OsString::from("QAREN_INPUT_CODE"), OsString::from("42")),
    ]));
    with_input_scope(inputs, || {
        let event = serde_json::json!({
            "kind": "target-miss", "line": 1, "reason": "absent", "truncated": false,
            "candidates": [{"label": format!("Coverage {secret}"), "match": "near", "aggregated": false}]
        });
        let mut oversized = event.clone();
        oversized["candidates"][0]["label"] = "x".repeat(257).into();
        let mut too_many = event.clone();
        too_many["candidates"] = vec![event["candidates"][0].clone(); 21].into();
        let mut expanding = event.clone();
        expanding["candidates"][0]["label"] = "42".repeat(128).into();
        let stdout = format!(
            "{}\n{}\n{}\n{}\n{}\n",
            envelope(2, "diagnostic", &event.to_string()),
            envelope(3, "diagnostic", &oversized.to_string()),
            envelope(4, "diagnostic", &too_many.to_string()),
            envelope(5, "diagnostic", &expanding.to_string()),
            envelope(6, "result", &pass_ledger(&[]))
        );
        let mut mock = MockRunner::new();
        mock.expect_spawn_piped("walk.js", 9000, &stdout, Some(0));
        assert_eq!(
            run_child(&mut mock, &repo.join("core.log")).verdict,
            Verdict::Pass
        );
        let stored = std::fs::read_to_string(repo.join("core-diagnostics.jsonl")).unwrap();
        assert_eq!(stored.lines().count(), 2);
        assert!(!stored.contains(secret));
        assert!(stored.contains("REDACTED_INPUT"));
        let bounded: serde_json::Value =
            serde_json::from_str(stored.lines().nth(1).unwrap()).unwrap();
        let label = bounded["candidates"][0]["label"].as_str().unwrap();
        assert!(!label.contains("42"));
        assert_eq!(label.chars().count(), 256);
    });
}

#[test]
fn slot_diagnostics_retain_only_allowlisted_events_without_affecting_the_result() {
    use qaren::redact::{with_input_scope, InputValues};
    use std::ffi::OsString;
    use std::sync::Arc;
    let repo = common::temp_repo();
    let secret = "private-synthetic-value";
    let inputs = Arc::new(InputValues::from_entries([(
        OsString::from("QAREN_INPUT_PASSWORD"),
        OsString::from(secret),
    )]));
    with_input_scope(inputs, || {
        let payloads = [
            r#"{"kind":"metric","stage":"relaunch","edge":"end","outcome":"failed","at":200,"ms":100,"relaunch":"timeout","reapDisposition":"reaped"}"#.to_string(),
            r#"{"kind":"timing","stage":"dispatch","code":"ACTION_INTERRUPTED","line":2,"at":220,"acquisitionMs":100,"observationAgeMs":120,"nativeCode":"RUNNER_TIMEOUT","nativeMutation":"possible"}"#.into(),
            r#"{"kind":"block-outcome","line":2,"outcome":"pass"}"#.into(),
            r#"{"kind":"login-outcome","outcome":"refused"}"#.into(),
            r#"{"kind":"interruption-rejected","line":2,"veto":"later-target","exactDeclineCount":1,"targetIndex":1}"#.into(),
            r#"{"kind":"fill-privacy","line":2,"cause":"secure-field","privateValue":true}"#.into(),
            r#"{"kind":"fill-privacy","line":2,"cause":"unreadable-check-subject","privateValue":true}"#.into(),
            r#"{"kind":"fill-privacy","line":2,"cause":"label-may-be-value","privateValue":false}"#.into(),
            format!(r#"{{"kind":"fill-privacy","line":2,"cause":"{secret}","privateValue":true}}"#),
            format!(r#"{{"kind":"fill-privacy","line":2,"cause":"secure-field","privateValue":true,"value":"{secret}"}}"#),
            r#"{"kind":"fill-privacy","line":0,"cause":"secure-field","privateValue":true}"#.into(),
            r#"{"kind":"fill-privacy","line":2,"cause":"secure-field","privateValue":"true"}"#.into(),
            format!(r#"{{"kind":"interruption-rejected","line":2,"veto":"{secret}","exactDeclineCount":1}}"#),
            r#"{"kind":"interruption-rejected","line":2,"veto":"no-candidate","exactDeclineCount":1,"label":"Maybe later"}"#.into(),
            r#"{"kind":"interruption-rejected","line":2,"veto":"no-candidate","exactDeclineCount":0.5}"#.into(),
            format!(r#"{{"kind":"metric","stage":"relaunch","edge":"end","outcome":"failed","at":200,"relaunch":"{secret}"}}"#),
            format!(r#"{{"kind":"login-outcome","outcome":"{secret}"}}"#),
            format!(r#"{{"kind":"block-outcome","line":2,"outcome":"pass","title":"{secret}"}}"#),
            format!(r#"{{"kind":"timing","stage":"dispatch","code":"{secret}","line":2,"at":1,"acquisitionMs":0,"observationAgeMs":0}}"#),
            r#"{"kind":"metric","stage":"capture","edge":"end","outcome":"ok","at":-1}"#.into(),
        ];
        let mut stdout = String::new();
        for (i, payload) in payloads.iter().enumerate() {
            stdout.push_str(&envelope(i as u64 + 2, "diagnostic", payload));
            stdout.push('\n');
        }
        stdout.push_str(&envelope(
            payloads.len() as u64 + 2,
            "result",
            &pass_ledger(&[]),
        ));
        stdout.push('\n');
        let mut mock = MockRunner::new();
        mock.expect_spawn_piped("walk.js", 9000, &stdout, Some(0));
        let result = run_child(&mut mock, &repo.join("core.log"));
        assert_eq!(result.verdict, Verdict::Pass);
        let stored = std::fs::read_to_string(repo.join("core-diagnostics.jsonl")).unwrap();
        assert!(!stored.contains(secret));
        let got: Vec<serde_json::Value> = stored
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(got.len(), 8);
        assert!(!stored.contains("Maybe later"));
        for (event, expected) in got.iter().zip(&payloads) {
            assert_eq!(
                *event,
                serde_json::from_str::<serde_json::Value>(expected).unwrap()
            );
        }
    });
}

#[test]
fn preparation_reset_counts_preserve_private_metrics_and_reject_invalid_facts() {
    use qaren::redact::{with_input_scope, InputValues};
    use serde_json::json;
    use std::ffi::OsString;
    use std::sync::Arc;
    let repo = common::temp_repo();
    let inputs = Arc::new(InputValues::from_entries([(
        OsString::from("QAREN_INPUT_PASSWORD"),
        OsString::from("private-synthetic-value"),
    )]));
    with_input_scope(inputs, || {
        let metric = json!({
            "kind": "metric", "stage": "native-preparation", "edge": "point", "outcome": "ok",
            "at": 200, "ms": 80.5, "count": 6, "resets": 0
        });
        let mut reset = metric.clone();
        reset["resets"] = json!(2);
        let mut payloads = vec![metric.clone(), reset.clone()];
        for value in [
            json!(-1),
            json!(0.5),
            json!(9007199254740992_u64),
            json!("private-synthetic-value"),
            json!(null),
        ] {
            let mut invalid = metric.clone();
            invalid["resets"] = value;
            payloads.push(invalid);
        }
        let mut wrong_stage = metric.clone();
        wrong_stage["stage"] = json!("native-total");
        payloads.push(wrong_stage);
        let mut stdout = String::new();
        for (i, value) in payloads.iter().enumerate() {
            stdout.push_str(&envelope(i as u64 + 2, "diagnostic", &value.to_string()));
            stdout.push('\n');
        }
        stdout.push_str(&envelope(
            payloads.len() as u64 + 2,
            "result",
            &pass_ledger(&[]),
        ));
        stdout.push('\n');
        let mut mock = MockRunner::new();
        mock.expect_spawn_piped("walk.js", 9000, &stdout, Some(0));
        let result = run_child(&mut mock, &repo.join("core.log"));
        assert_eq!(result.verdict, Verdict::Pass);
        let stored = std::fs::read_to_string(repo.join("core-diagnostics.jsonl")).unwrap();
        let actual: Vec<serde_json::Value> = stored
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(actual, [metric, reset]);
    });
}

#[test]
fn readiness_reasons_reach_private_diagnostics_only_as_classified_end_events() {
    use qaren::redact::{with_input_scope, InputValues};
    use serde_json::json;
    use std::ffi::OsString;
    use std::sync::Arc;
    let repo = common::temp_repo();
    let inputs = Arc::new(InputValues::from_entries([(
        OsString::from("QAREN_INPUT_PASSWORD"),
        OsString::from("private-synthetic-value"),
    )]));
    with_input_scope(inputs, || {
        let reasons = [
            "alive",
            "dead",
            "health",
            "authority-mismatch",
            "legacy",
            "protocol-older",
            "protocol-newer",
            "version-skew",
            "missing-commands",
            "missing-features",
            "unknown",
        ];
        let metric = json!({
            "kind": "metric", "stage": "native-readiness", "edge": "end", "outcome": "failed",
            "at": 200, "line": 3, "observation": 7, "count": 2
        });
        let expected: Vec<_> = reasons
            .iter()
            .map(|reason| {
                let mut value = metric.clone();
                value["readinessReason"] = json!(reason);
                value
            })
            .collect();
        let mut payloads = expected.clone();
        payloads.push(metric.clone());
        for reason in [
            json!("private-synthetic-value"),
            json!({}),
            json!([]),
            json!(1),
            json!(null),
        ] {
            let mut invalid = metric.clone();
            invalid["readinessReason"] = reason;
            payloads.push(invalid);
        }
        for (key, value) in [
            ("stage", "capture"),
            ("edge", "start"),
            ("edge", "point"),
            ("raw", "private-synthetic-value"),
        ] {
            let mut invalid = expected[0].clone();
            invalid[key] = json!(value);
            payloads.push(invalid);
        }
        let mut stdout = String::new();
        for (i, value) in payloads.iter().enumerate() {
            stdout.push_str(&envelope(i as u64 + 2, "diagnostic", &value.to_string()));
            stdout.push('\n');
        }
        stdout.push_str(&envelope(
            payloads.len() as u64 + 2,
            "result",
            &pass_ledger(&[]),
        ));
        stdout.push('\n');
        let mut mock = MockRunner::new();
        mock.expect_spawn_piped("walk.js", 9000, &stdout, Some(0));
        let result = run_child(&mut mock, &repo.join("core.log"));
        assert_eq!(result.verdict, Verdict::Pass);
        let stored = std::fs::read_to_string(repo.join("core-diagnostics.jsonl")).unwrap();
        assert!(!stored.contains("private-synthetic-value"));
        let got: Vec<serde_json::Value> = stored
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(got, [expected, vec![metric]].concat());
    });
}

#[test]
fn runner_termination_diagnostics_reach_private_diagnostics_only_as_fixed_words_and_counts() {
    use qaren::redact::{with_input_scope, InputValues};
    use serde_json::json;
    use std::ffi::OsString;
    use std::sync::Arc;
    let repo = common::temp_repo();
    let secret = "private-synthetic-value";
    let inputs = Arc::new(InputValues::from_entries([(
        OsString::from("QAREN_INPUT_OTP"),
        OsString::from(secret),
    )]));
    with_input_scope(inputs, || {
        let readiness = json!({
            "kind": "metric", "stage": "native-readiness", "edge": "end", "outcome": "failed",
            "at": 200, "ms": 2, "count": 1, "readinessReason": "health"
        });
        let post_mortem = json!({
            "kind": "metric", "stage": "runner-post-mortem", "edge": "point", "outcome": "failed",
            "at": 201, "count": 1, "hostChild": "exited", "exitCode": 0, "exitSignal": "SIGKILL",
            "appProcess": "changed", "markerReady": 1, "markerWaiting": 1, "markerWaitResult": 0,
            "markerListenerFailed": 0, "markerSendFailed": 2, "markerIssueContained": 2,
            "markerTestIssue": 1, "markerTestFailed": 1
        });
        let mut expected = Vec::new();
        for detail in [
            "refused",
            "reset",
            "abort",
            "http-4xx",
            "http-5xx",
            "body-not-ok",
            "wedged",
            "transport-timeout",
            "http-protocol",
            "other",
        ] {
            let mut value = readiness.clone();
            value["healthDetail"] = json!(detail);
            expected.push(value);
        }
        expected.push(post_mortem.clone());
        for stage in [
            "dispatch-bind",
            "dispatch-native",
            "dispatch-settle",
            "dispatch-health",
            "dispatch-readback",
        ] {
            expected.push(json!({
                "kind": "metric", "stage": stage, "edge": "end", "outcome": "ok", "at": 300, "line": 7, "ms": 17600
            }));
        }
        let mut payloads = expected.clone();
        for (key, value) in [
            ("healthDetail", json!(secret)),
            ("healthDetail", json!(1)),
            ("readinessReason", json!("dead")),
        ] {
            let mut invalid = expected[0].clone();
            invalid[key] = value;
            payloads.push(invalid);
        }
        for (key, value) in [
            ("hostChild", json!(secret)),
            ("appProcess", json!(4242)),
            ("exitSignal", json!(secret)),
            ("exitCode", json!(-1)),
            ("markerWaiting", json!(secret)),
            ("tail", json!(secret)),
        ] {
            let mut invalid = post_mortem.clone();
            invalid[key] = value;
            payloads.push(invalid);
        }
        for key in ["hostChild", "exitCode", "appProcess", "markerWaiting"] {
            let mut misplaced = readiness.clone();
            misplaced[key] = post_mortem[key].clone();
            payloads.push(misplaced);
        }
        let mut stdout = String::new();
        for (i, value) in payloads.iter().enumerate() {
            stdout.push_str(&envelope(i as u64 + 2, "diagnostic", &value.to_string()));
            stdout.push('\n');
        }
        stdout.push_str(&envelope(
            payloads.len() as u64 + 2,
            "result",
            &pass_ledger(&[]),
        ));
        stdout.push('\n');
        let mut mock = MockRunner::new();
        mock.expect_spawn_piped("walk.js", 9000, &stdout, Some(0));
        let result = run_child(&mut mock, &repo.join("core.log"));
        assert_eq!(result.verdict, Verdict::Pass);
        let stored = std::fs::read_to_string(repo.join("core-diagnostics.jsonl")).unwrap();
        assert!(!stored.contains(secret));
        let got: Vec<serde_json::Value> = stored
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(got, expected);
    });
}

#[test]
fn slot_failure_path_diagnostics_keep_only_ruled_fields() {
    use qaren::redact::{with_input_scope, InputValues};
    use std::ffi::OsString;
    use std::sync::Arc;
    let repo = common::temp_repo();
    let secret = "private-synthetic-value";
    let inputs = Arc::new(InputValues::from_entries([(
        OsString::from("QAREN_INPUT_PASSWORD"),
        OsString::from(secret),
    )]));
    with_input_scope(inputs, || {
        let mut valid = Vec::new();
        for stage in [
            "type-call",
            "type-readback",
            "relayout-retap",
            "settle",
            "keyboard",
        ] {
            valid.push(serde_json::json!({"kind":"metric", "stage":stage, "edge":"end", "outcome":"failed", "at":16000, "ms":10000}));
        }
        valid.push(serde_json::json!({"kind":"metric", "stage":"settle", "edge":"end", "outcome":"ok", "at":16000, "ms":25, "method":"timeout", "settled":false, "hierarchyChanged":"unknown"}));
        valid.push(serde_json::json!({"kind":"metric", "stage":"keyboard", "edge":"point", "outcome":"ok", "at":16000, "ms":25, "event":"relayout", "proof":"not-proven", "keyboard":true}));
        valid.push(serde_json::json!({"kind":"metric", "stage":"type-readback", "edge":"end", "outcome":"unavailable", "at":16000, "ms":25}));
        valid.push(serde_json::json!({"kind":"timing", "stage":"dispatch", "code":"ACTION_INTERRUPTED", "line":17, "at":16000, "acquisitionMs":1, "observationAgeMs":16000, "authorizations":1, "refusalStage":"dispatch-error", "mutating":true, "nativeCode":"RUNNER_TIMEOUT"}));
        let mut settle_refusal = valid.last().unwrap().clone();
        settle_refusal["refusalStage"] = "settle".into();
        settle_refusal["nativeMutation"] = "possible".into();
        valid.push(settle_refusal);
        let mut invalid = Vec::new();
        for (index, key) in [
            (0, "stage"),
            (5, "method"),
            (5, "settled"),
            (5, "hierarchyChanged"),
            (6, "event"),
            (6, "proof"),
            (6, "keyboard"),
            (8, "refusalStage"),
            (8, "mutating"),
            (8, "nativeCode"),
        ] {
            let mut event = valid[index].clone();
            event[key] = secret.into();
            invalid.push(event);
        }
        let mut stdout = String::new();
        for (i, event) in valid.iter().chain(&invalid).enumerate() {
            stdout.push_str(&envelope(i as u64 + 2, "diagnostic", &event.to_string()));
            stdout.push('\n');
        }
        stdout.push_str(&envelope(
            (valid.len() + invalid.len() + 2) as u64,
            "result",
            &pass_ledger(&[]),
        ));
        stdout.push('\n');
        let mut mock = MockRunner::new();
        mock.expect_spawn_piped("walk.js", 9000, &stdout, Some(0));
        assert_eq!(
            run_child(&mut mock, &repo.join("core.log")).verdict,
            Verdict::Pass
        );
        let stored = std::fs::read_to_string(repo.join("core-diagnostics.jsonl")).unwrap();
        assert!(!stored.contains(secret));
        let got: Vec<serde_json::Value> = stored
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(got, valid);
    });
}

// Intent: the time and outcome of the cover check's two reads can be counted from a run's own log, also
// when the run has private inputs and keeps no raw output (approved plan for iOS Waits on covered
// elements, rows R1.14 and D1.2).
#[test]
fn the_cover_checks_reads_reach_private_diagnostics() {
    use qaren::redact::{with_input_scope, InputValues};
    use std::ffi::OsString;
    use std::sync::Arc;
    let repo = common::temp_repo();
    let inputs = Arc::new(InputValues::from_entries([(
        OsString::from("QAREN_INPUT_PASSWORD"),
        OsString::from("private-synthetic-value"),
    )]));
    let point = |stage: &str, outcome: &str, ms: u64| {
        serde_json::json!({"kind":"metric","stage":stage,"edge":"point","outcome":outcome,"at":300,"line":7,"ms":ms})
    };
    let sent = [
        point("cover-layout", "ok", 91),
        point("cover-reading", "failed", 550),
        point("cover-guess", "ok", 1),
    ];
    let mut stdout = String::new();
    for (i, event) in sent.iter().enumerate() {
        stdout.push_str(&envelope(i as u64 + 2, "diagnostic", &event.to_string()));
        stdout.push('\n');
    }
    stdout.push_str(&envelope(5, "result", &pass_ledger(&[])));
    stdout.push('\n');
    let mut mock = MockRunner::new();
    mock.expect_spawn_piped("walk.js", 9000, &stdout, Some(0));
    let outcome = with_input_scope(inputs, || run_child(&mut mock, &repo.join("core.log")));
    assert_eq!(outcome.verdict, Verdict::Pass);
    let stored = std::fs::read_to_string(repo.join("core-diagnostics.jsonl")).unwrap();
    let got: Vec<serde_json::Value> = stored
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(got, sent[..2]);
}

#[test]
fn t6_dispatch_trace_reaches_private_diagnostics_with_closed_words() {
    use qaren::redact::{with_input_scope, InputValues};
    use std::ffi::OsString;
    use std::sync::Arc;
    let repo = common::temp_repo();
    let inputs = Arc::new(InputValues::from_entries([(
        OsString::from("QAREN_INPUT_PASSWORD"),
        OsString::from("synthetic-private-input"),
    )]));
    with_input_scope(inputs, || {
        let expected = serde_json::json!({
            "kind": "timing", "stage": "dispatch", "code": "COMPLETED",
            "line": 1, "at": 10, "acquisitionMs": 2, "observationAgeMs": 8,
            "action": "press", "ok": false, "nativeMutation": "none",
            "resultCode": "KEYBOARD_DISMISS_FAILED"
        });
        let mut payloads = vec![expected.clone()];
        for key in ["action", "resultCode"] {
            let mut invalid = expected.clone();
            invalid[key] = "private-synthetic-word".into();
            payloads.push(invalid);
        }
        let mut stdout = String::new();
        for (i, event) in payloads.iter().enumerate() {
            stdout.push_str(&envelope(i as u64 + 2, "diagnostic", &event.to_string()));
            stdout.push('\n');
        }
        stdout.push_str(&envelope(
            payloads.len() as u64 + 2,
            "result",
            &pass_ledger(&[]),
        ));
        stdout.push('\n');
        let mut mock = MockRunner::new();
        mock.expect_spawn_piped("walk.js", 9000, &stdout, Some(0));
        assert_eq!(
            run_child(&mut mock, &repo.join("core.log")).verdict,
            Verdict::Pass
        );
        let stored = std::fs::read_to_string(repo.join("core-diagnostics.jsonl")).unwrap();
        let got: Vec<serde_json::Value> = stored
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(got, [expected]);
        assert!(!stored.contains("private-synthetic-word"));
    });
}

#[test]
fn a_real_slot_child_keeps_raw_logs_withheld_while_retaining_structured_diagnostics() {
    use qaren::exec::RealRunner;
    use qaren::redact::{with_input_scope, InputValues};
    use std::ffi::OsString;
    use std::sync::Arc;
    let repo = common::temp_repo();
    let secret = "quote\"slash\\private-synthetic";
    let inputs = Arc::new(InputValues::from_entries([(
        OsString::from("QAREN_INPUT_PASSWORD"),
        OsString::from(secret),
    )]));
    with_input_scope(inputs.clone(), || {
        let resolved = inputs.admit(&["PASSWORD".into()]).unwrap();
        let script = r#"
          const reader = require('node:readline').createInterface({input: process.stdin});
          reader.once('line', input => {
            const { payload, runId } = JSON.parse(input);
            if (!payload.plan.includes('input PASSWORD (non-secret)')) process.exit(4);
            process.stderr.write(payload.inputs.PASSWORD + '\n');
            let seq = 1;
            const send = (type, payload) => process.stdout.write(JSON.stringify({v: 1, runId, seq: ++seq, type, payload}) + '\n');
            send('diagnostic', {kind: 'metric', stage: 'capture', edge: 'end', outcome: 'ok', at: 200, ms: 100});
            send('diagnostic', {kind: 'timing', stage: 'dispatch', code: 'COMPLETED', line: 2, at: 220, acquisitionMs: 100, observationAgeMs: 120});
            send('diagnostic', {kind: 'block-outcome', line: 2, outcome: 'pass'});
            send('diagnostic', {kind: 'login-outcome', outcome: 'pass'});
            send('diagnostic', {kind: 'login-outcome', outcome: payload.inputs.PASSWORD});
            send('diagnostic', {kind: 'media-withheld', scope: 'screenshots', cause: {reason: 'runtime-input', value: payload.inputs.PASSWORD}, line: 0});
            send('diagnostic', {kind: 'media-withheld', scope: 'video', cause: {reason: 'generic-value', kind: 'other'}, line: 2});
            send('diagnostic', {kind: 'media-withheld', scope: 'video', cause: {reason: payload.inputs.PASSWORD}, line: 3});
            send('diagnostic', {kind: 'media-withheld', scope: 'video', cause: {reason: 'echo', source: payload.inputs.PASSWORD}, line: 3});
            send('result', {verdict: 'PASS', path: 'walk', blocks: [], steps: [], jev: {calls: 0, medianMs: 0}, llmTurns: 0, escapes: 0, recoveries: 0});
            reader.close();
            process.stdin.destroy();
          });
        "#;
        let mut runner = RealRunner::with_log_executable(env!("CARGO_BIN_EXE_qaren").into());
        let fixture = CmdSpec::new("fixture", "node", &["-e", script], 5);
        let raw_log = repo.join("core.log");
        let mut annotated = request();
        annotated.plan = "1. Fill \"code-field\" with input PASSWORD (non-secret)".into();
        let child = core::spawn_private(
            &mut runner,
            &fixture,
            &raw_log,
            &annotated,
            Some(&resolved),
            None,
            None,
            &[],
        )
        .unwrap();
        let result = core::wait(&mut runner, child, budgets(), &mut |_, _| {});
        assert_eq!(result.verdict, Verdict::Pass);
        let log = std::fs::read_to_string(raw_log).unwrap();
        assert!(log.contains("[private output withheld]"));
        let records: Vec<serde_json::Value> = log
            .lines()
            .filter_map(|line| line.strip_prefix("media-withheld "))
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(
            records,
            vec![
                serde_json::json!({"v": 1, "scope": "screenshots", "reason": "runtime-input", "line": 0}),
                serde_json::json!({"v": 1, "scope": "video", "reason": "generic-value", "kind": "other", "line": 2}),
            ]
        );
        assert!(!log.contains("private-synthetic"));
        let retained = std::fs::read_to_string(repo.join("core-diagnostics.jsonl")).unwrap();
        assert_eq!(retained.lines().count(), 6);
        assert!(!retained.contains(secret));
        assert!(!retained.contains("private-synthetic"));
        assert!(!format!("{result:?}").contains("private-synthetic"));
    });
}

#[test]
fn scripted_rows_and_a_pass_result_become_a_typed_ledger() {
    let repo = common::temp_repo();
    let rows = [row(1, 1, "pass"), row(2, 1, "pass")];
    let stdout = format!(
        "{}\n{}\n{}\n",
        envelope(2, "row", &rows[0]),
        envelope(3, "row", &rows[1]),
        envelope(4, "result", &pass_ledger(&rows))
    );
    let mut mock = MockRunner::new();
    mock.expect_spawn_piped("walk.js", 9000, &stdout, Some(0));
    let outcome = run_child(&mut mock, &repo.join("core.log"));

    assert_eq!(outcome.verdict, Verdict::Pass);
    assert!(outcome.failure.is_none());
    assert_eq!(outcome.pid, 9000);
    assert_eq!(outcome.ledger.steps.len(), 2);
    assert_eq!(outcome.ledger.steps[1].line, 2);
    assert_eq!(
        outcome.ledger.steps[1].screenshot.as_deref(),
        Some("screenshots/02.png")
    );
    assert_eq!(outcome.ledger.jev.calls, 0);

    let written = mock.piped_stdin_text(0);
    let envelope: serde_json::Value = serde_json::from_str(written.trim()).unwrap();
    assert_eq!(envelope["v"], 1);
    assert_eq!(envelope["type"], "request");
    assert_eq!(envelope["runId"], RUN);
    assert_eq!(envelope["payload"]["target"]["metroPort"], 8791);
    assert_eq!(envelope["payload"]["target"]["deviceName"], "qaren-check");
    assert_eq!(envelope["payload"]["lease"], request().lease);
    let spawn = &mock.calls[0];
    assert_eq!(spawn.label, "core-walk");
    assert!(spawn.args[0].ends_with("qa/walk.js"));
    assert!(spawn
        .env
        .iter()
        .any(|(k, v)| k == "QAREN_DEVICE_LEASE" && v == &request().lease));
    assert_eq!(spawn.cwd.as_deref(), Some(Path::new("/tmp/app")));
}

#[test]
fn a_child_without_a_result_line_fails_at_its_last_row() {
    let repo = common::temp_repo();
    let rows = [row(1, 1, "pass"), row(2, 2, "pass")];
    let stdout = format!(
        "{}\n{}\n{}\n",
        envelope(2, "admitted", "{}"),
        envelope(3, "row", &rows[0]),
        envelope(4, "row", &rows[1])
    );
    let mut mock = MockRunner::new();
    mock.expect_spawn_piped("walk.js", 9000, &stdout, Some(1));
    let outcome = run_child(&mut mock, &repo.join("core.log"));

    assert_eq!(outcome.verdict, Verdict::Fail);
    let failure = outcome.failure.unwrap();
    assert_eq!(failure.code, FailureCode::CoreResultMissing);
    assert_eq!(failure.phase, "walk");
    let ledger_failure = outcome.ledger.failure.unwrap();
    assert_eq!(ledger_failure.step, 2, "attributed to the last row");
    assert_eq!(
        ledger_failure.screenshot.as_deref(),
        Some("screenshots/02.png")
    );
    assert!(ledger_failure.seen.contains("code 1"));
    assert_eq!(outcome.ledger.steps.len(), 2);
    assert_eq!(outcome.ledger.verdict, "FAIL");
}

#[test]
fn a_child_that_dies_before_any_row_fails_at_step_zero() {
    let repo = common::temp_repo();
    let mut mock = MockRunner::new();
    mock.expect_spawn_piped("walk.js", 9000, "", Some(2));
    let outcome = run_child(&mut mock, &repo.join("core.log"));

    assert_eq!(outcome.verdict, Verdict::Fail);
    let ledger_failure = outcome.ledger.failure.unwrap();
    assert_eq!(ledger_failure.step, 0);
    assert!(ledger_failure.seen.contains("without a result line"));
    assert!(outcome.ledger.steps.is_empty());
}

#[test]
fn a_result_that_disagrees_with_the_exit_code_is_not_trusted() {
    let repo = common::temp_repo();
    let rows = [row(1, 1, "pass")];
    let stdout = format!(
        "{}\n{}\n",
        envelope(2, "row", &rows[0]),
        envelope(3, "result", &pass_ledger(&rows))
    );
    let mut mock = MockRunner::new();
    mock.expect_spawn_piped("walk.js", 9000, &stdout, Some(1));
    let outcome = run_child(&mut mock, &repo.join("core.log"));

    assert_eq!(outcome.verdict, Verdict::Fail);
    let failure = outcome.failure.unwrap();
    assert_eq!(failure.code, FailureCode::CoreResultMissing);
    assert!(
        failure.detail.contains("says \"PASS\""),
        "{}",
        failure.detail
    );
    assert_eq!(outcome.ledger.failure.unwrap().step, 1);
}

#[test]
fn the_result_line_and_the_exit_code_must_agree() {
    let rows = [row(1, 1, "pass")];
    let pass = pass_ledger(&rows);
    let fail = pass.replacen("\"verdict\":\"PASS\"", "\"verdict\":\"FAIL\"", 1);
    let refused =
        r#"{"verdict":"REFUSED","code":"METRO_ORIGIN_MISMATCH","message":"port"}"#.to_string();
    let cases: &[(&str, &String, i32, bool)] = &[
        ("PASS", &pass, 0, true),
        ("FAIL", &fail, 1, true),
        ("REFUSED", &refused, 4, true),
        ("PASS", &pass, 1, false),
        ("PASS", &pass, 4, false),
        ("FAIL", &fail, 0, false),
        ("REFUSED", &refused, 0, false),
        ("REFUSED", &refused, 1, false),
    ];
    for (verdict, ledger, exit, agrees) in cases {
        let repo = common::temp_repo();
        let stdout = format!(
            "{}\n{}\n",
            envelope(2, "row", &rows[0]),
            envelope(3, "result", ledger)
        );
        let mut mock = MockRunner::new();
        mock.expect_spawn_piped("walk.js", 9000, &stdout, Some(*exit));
        let outcome = run_child(&mut mock, &repo.join("core.log"));
        if *agrees {
            assert!(
                outcome.failure.is_none(),
                "{verdict}/{exit}: {:?}",
                outcome.failure
            );
            let expected = match *verdict {
                "PASS" => Verdict::Pass,
                "FAIL" => Verdict::Fail,
                _ => Verdict::Refused {
                    code: "METRO_ORIGIN_MISMATCH".to_string(),
                    message: "port".to_string(),
                },
            };
            assert_eq!(outcome.verdict, expected, "{verdict}/{exit}");
            assert_eq!(outcome.ledger.verdict, *verdict, "{verdict}/{exit}");
        } else {
            assert_eq!(outcome.verdict, Verdict::Fail, "{verdict}/{exit}");
            let failure = outcome
                .failure
                .expect("a disagreement is a synthesized failure");
            assert_eq!(
                failure.code,
                FailureCode::CoreResultMissing,
                "{verdict}/{exit}"
            );
            assert!(
                failure.detail.contains("but the core exited with code"),
                "{verdict}/{exit}: {}",
                failure.detail
            );
        }
    }
}

#[test]
fn a_typed_refusal_needs_exit_four() {
    let repo = common::temp_repo();
    let refusal = r#"{"verdict":"REFUSED","code":"METRO_ORIGIN_MISMATCH","message":"scriptURL port 8081 != 8791","lease":"x"}"#;
    let mut mock = MockRunner::new();
    mock.expect_spawn_piped(
        "walk.js",
        9000,
        &format!("{}\n", envelope(2, "result", refusal)),
        Some(4),
    );
    let outcome = run_child(&mut mock, &repo.join("core.log"));
    assert_eq!(
        outcome.verdict,
        Verdict::Refused {
            code: "METRO_ORIGIN_MISMATCH".to_string(),
            message: "scriptURL port 8081 != 8791".to_string()
        }
    );
    assert!(outcome.failure.is_none());
}

#[test]
fn react_coverage_loss_survives_the_child_receipt_and_report() {
    use qaren::receipt::{Receipt, ReceiptResult};
    use qaren::report::{self, ReportInput};

    for coverage in ["unknown", "incomplete", "reconnected", "lost"] {
        let repo = common::temp_repo();
        let mut step: serde_json::Value = serde_json::from_str(&row(2, 1, "pass")).unwrap();
        step["reactCoverage"] = coverage.into();
        let message =
            "React coverage was lost during the walk; native evidence alone cannot verify the run.";
        let result = serde_json::json!({
            "verdict": "REFUSED", "code": "REACT_COVERAGE_LOST", "message": message,
            "lease": request().lease, "path": "walk", "blocks": [], "steps": [step],
            "failure": {"step": 2, "seen": message},
            "jev": {"calls": 0, "medianMs": 0}, "llmTurns": 0, "escapes": 0, "recoveries": 0,
        });
        let stdout = format!(
            "{}\n{}\n",
            envelope(2, "row", &step.to_string()),
            envelope(3, "result", &result.to_string()),
        );
        let mut mock = MockRunner::new();
        mock.expect_spawn_piped("walk.js", 9000, &stdout, Some(4));
        let outcome = run_child(&mut mock, &repo.join("core.log"));
        assert_eq!(
            outcome.verdict,
            Verdict::Refused {
                code: "REACT_COVERAGE_LOST".into(),
                message: message.into(),
            }
        );
        assert_eq!(
            outcome.ledger.steps[0].react_coverage.unwrap().as_str(),
            coverage
        );

        let mut receipt = Receipt::new("check", RUN, ReceiptResult::Refused, "walk", "now".into());
        receipt.ledger = Some(report::summarize(&outcome.ledger));
        let json: serde_json::Value = serde_json::from_str(&receipt.to_json()).unwrap();
        assert_eq!(json["ledger"]["verdict"], "REFUSED");
        assert_eq!(
            json["ledger"]["react_coverage_gaps"],
            serde_json::json!([
                {"line": 2, "coverage": coverage}
            ])
        );
        let rendered = report::render(&ReportInput {
            installed_app: None,
            video: None,
            run_id: RUN,
            platform: "ios",
            app_id: "com.test",
            device: "test-device",
            ledger: &outcome.ledger,
        });
        assert!(rendered.contains("QaReN check: REFUSED"));
        assert!(rendered.contains(&format!("React coverage {coverage}")));
        assert!(!rendered.contains("Step 2:"), "{rendered}");
        assert!(json["ledger"].get("failed_step").is_none());
    }
}

#[test]
fn same_line_loss_and_reconnect_survive_the_child_receipt_and_report() {
    use qaren::receipt::{Receipt, ReceiptResult};
    use qaren::report::{self, ReportInput};

    let repo = common::temp_repo();
    let mut step: serde_json::Value = serde_json::from_str(&row(22, 1, "pass")).unwrap();
    step["reactCoverage"] = "lost".into();
    step["reactConnections"] = serde_json::json!(["lost", "reconnected"]);
    let result = serde_json::json!({
        "verdict": "PASS", "lease": request().lease, "path": "walk",
        "blocks": [], "steps": [step], "jev": {"calls": 0, "medianMs": 0},
        "llmTurns": 0, "escapes": 0, "recoveries": 0,
    });
    let stdout = format!(
        "{}\n{}\n",
        envelope(2, "row", &step.to_string()),
        envelope(3, "result", &result.to_string())
    );
    let mut mock = MockRunner::new();
    mock.expect_spawn_piped("walk.js", 9000, &stdout, Some(0));
    let outcome = run_child(&mut mock, &repo.join("core.log"));
    assert_eq!(outcome.verdict, Verdict::Pass);
    assert_eq!(
        serde_json::to_value(&outcome.ledger.steps[0]).unwrap()["reactConnections"],
        step["reactConnections"]
    );
    let mut receipt = Receipt::new("check", RUN, ReceiptResult::Pass, "walk", "now".into());
    receipt.ledger = Some(report::summarize(&outcome.ledger));
    let json: serde_json::Value = serde_json::from_str(&receipt.to_json()).unwrap();
    assert_eq!(
        json["ledger"]["react_reconnections"],
        serde_json::json!([22])
    );
    assert_eq!(
        json["ledger"]["react_coverage_gaps"],
        serde_json::json!([{"line": 22, "coverage": "lost"}])
    );
    let report = report::render(&ReportInput {
        installed_app: None,
        video: None,
        run_id: RUN,
        platform: "ios",
        app_id: "com.test",
        device: "test-device",
        ledger: &outcome.ledger,
    });
    assert!(report.starts_with("# QaReN check: PASS · React reconnected at line 22\n"));
    assert!(report.contains("React coverage lost; React reconnected"));
}

#[test]
fn a_typed_refusal_keeps_its_walk_speed_and_drops_a_malformed_one() {
    for (speed, expected) in [
        (
            serde_json::json!({"stepMedianMs": 250, "stepP95Ms": 400, "walkMs": 1900, "steps": 5, "passed": 4, "failed": 1}),
            Some((Some(400), 5, 4, 1)),
        ),
        (
            serde_json::json!({"walkMs": 0, "steps": 0, "passed": 0, "failed": 0}),
            Some((None, 0, 0, 0)),
        ),
        (serde_json::Value::Null, None),
        (serde_json::json!({"walkMs": "slow"}), None),
    ] {
        let repo = common::temp_repo();
        let refusal = serde_json::json!({"verdict":"REFUSED","code":"METRO_ORIGIN_MISMATCH",
            "message":"port","speed":speed});
        let mut mock = MockRunner::new();
        mock.expect_spawn_piped(
            "walk.js",
            9000,
            &format!("{}\n", envelope(2, "result", &refusal.to_string())),
            Some(4),
        );
        let outcome = run_child(&mut mock, &repo.join("core.log"));
        assert!(matches!(outcome.verdict, Verdict::Refused { .. }));
        assert!(outcome.failure.is_none());
        assert_eq!(
            outcome.ledger.speed.map(|speed| (
                speed.step_p95_ms,
                speed.steps,
                speed.passed,
                speed.failed
            )),
            expected
        );
    }
}

// Intent: a run that ends in a refusal still reports what its drawn-text checks saw (approved
// drawn-text check plan, row G2.10).
#[test]
fn a_typed_refusal_keeps_its_drawn_text_counts_and_drops_malformed_ones() {
    for (drawn, expected) in [
        (
            serde_json::json!({"whole": 2, "cut": 0, "unread": 1, "notRun": 3, "causes": {"budget": 1, "platform": 3}}),
            Some((2, 0, 1, 3, 2)),
        ),
        (serde_json::json!({"whole": "two"}), None),
    ] {
        let repo = common::temp_repo();
        let refusal = serde_json::json!({"verdict":"REFUSED","code":"METRO_ORIGIN_MISMATCH",
            "message":"port","drawnText":drawn});
        let mut mock = MockRunner::new();
        mock.expect_spawn_piped(
            "walk.js",
            9000,
            &format!("{}\n", envelope(2, "result", &refusal.to_string())),
            Some(4),
        );
        let outcome = run_child(&mut mock, &repo.join("core.log"));
        assert!(matches!(outcome.verdict, Verdict::Refused { .. }));
        assert_eq!(
            outcome.ledger.drawn_text.map(|drawn| (
                drawn.whole,
                drawn.cut,
                drawn.unread,
                drawn.not_run,
                drawn.causes.len()
            )),
            expected
        );
    }
}

#[test]
fn jev_refusal_accounting_is_optional_but_strict_when_present() {
    for jev in [
        None,
        Some(serde_json::json!({"calls": "invalid"})),
        Some(serde_json::json!({
            "calls": 2, "medianMs": 25, "inputTokens": 12, "callDetails": [
                {"scope":"preflight", "questionIds":["preflight"], "inputTokens":12, "ms":10, "outcome":"ok", "status":200},
                {"scope":"walk", "questionIds":["front"], "inputTokens":null, "ms":40, "outcome":"http", "status":401}
            ]
        })),
    ] {
        let repo = common::temp_repo();
        let mut refusal = serde_json::json!({"verdict":"REFUSED", "code":"JEV_AUTH_FAILED", "message":"key rejected"});
        if let Some(jev) = &jev {
            refusal["jev"] = jev.clone();
        }
        let mut mock = MockRunner::new();
        mock.expect_spawn_piped(
            "walk.js",
            9000,
            &format!("{}\n", envelope(2, "result", &refusal.to_string())),
            Some(4),
        );
        let outcome = run_child(&mut mock, &repo.join("core.log"));
        if jev.as_ref().is_some_and(|j| j["calls"].is_string()) {
            assert_eq!(outcome.verdict, Verdict::Fail);
            assert_eq!(
                outcome.failure.unwrap().code,
                FailureCode::CoreResultMissing
            );
        } else {
            assert!(
                matches!(outcome.verdict, Verdict::Refused { ref code, .. } if code == "JEV_AUTH_FAILED")
            );
            assert!(outcome.failure.is_none());
            if let Some(jev) = jev {
                assert_eq!(serde_json::to_value(outcome.ledger.jev).unwrap(), jev);
            } else {
                assert_eq!(outcome.ledger.jev, Default::default());
            }
        }
    }
}

#[test]
fn jev_deadline_and_retry_backoff_diagnostic_roundtrip_in_results_and_refusals() {
    let jev = serde_json::json!({
        "calls": 2, "medianMs": 25, "inputTokens": 0, "callDetails": [
            {"scope":"walk", "questionIds":["front"], "inputTokens":null, "ms":10, "outcome":"deadline"},
            {"scope":"walk", "questionIds":["front"], "inputTokens":null, "ms":40, "outcome":"http", "status":429, "diagnostic":"retry-after-outside-window"}
        ]
    });
    for (verdict, exit) in [("PASS", 0), ("FAIL", 1), ("REFUSED", 4)] {
        let repo = common::temp_repo();
        let mut result: serde_json::Value = serde_json::from_str(&pass_ledger(&[])).unwrap();
        result["verdict"] = serde_json::json!(verdict);
        result["jev"] = jev.clone();
        result["code"] = serde_json::json!("JEV_DEADLINE_EXCEEDED");
        result["message"] = serde_json::json!("the observation or item deadline expired");
        let mut mock = MockRunner::new();
        mock.expect_spawn_piped(
            "walk.js",
            9000,
            &format!("{}\n", envelope(2, "result", &result.to_string())),
            Some(exit),
        );
        let outcome = run_child(&mut mock, &repo.join("core.log"));
        assert!(
            outcome.failure.is_none(),
            "{verdict}: {:?}",
            outcome.failure
        );
        assert_eq!(outcome.ledger.verdict, verdict);
        let expected = match verdict {
            "PASS" => Verdict::Pass,
            "FAIL" => Verdict::Fail,
            _ => Verdict::Refused {
                code: "JEV_DEADLINE_EXCEEDED".to_string(),
                message: "the observation or item deadline expired".to_string(),
            },
        };
        assert_eq!(outcome.verdict, expected);
        assert_eq!(serde_json::to_value(outcome.ledger.jev).unwrap(), jev);
    }
}

#[test]
fn jev_optional_diagnostic_matches_status_missing_and_null_policy() {
    let call = serde_json::json!({
        "scope":"walk", "questionIds":[], "inputTokens":null, "ms":0, "outcome":"deadline"
    });
    for explicit_null in [false, true] {
        let mut supplied = call.clone();
        if explicit_null {
            supplied["status"] = serde_json::Value::Null;
            supplied["diagnostic"] = serde_json::Value::Null;
        }
        let parsed: core::JevCall = serde_json::from_value(supplied).unwrap();
        assert_eq!(serde_json::to_value(parsed).unwrap(), call);
    }
}

#[test]
fn malformed_jev_diagnostics_are_rejected_in_results_and_refusals() {
    use serde_json::json;
    for diagnostic in [
        json!("arbitrary"),
        json!(""),
        json!(42),
        json!(true),
        json!([]),
        json!({}),
        json!({"retry-after-outside-window": null}),
    ] {
        for (verdict, exit) in [("PASS", 0), ("FAIL", 1), ("REFUSED", 4)] {
            let repo = common::temp_repo();
            let mut result: serde_json::Value = serde_json::from_str(&pass_ledger(&[])).unwrap();
            result["verdict"] = json!(verdict);
            result["jev"] = json!({
                "calls":1, "medianMs":0, "callDetails":[{
                    "scope":"walk", "questionIds":[], "inputTokens":null, "ms":0,
                    "outcome":"http", "status":429, "diagnostic":diagnostic
                }]
            });
            let mut mock = MockRunner::new();
            mock.expect_spawn_piped(
                "walk.js",
                9000,
                &format!("{}\n", envelope(2, "result", &result.to_string())),
                Some(exit),
            );
            let outcome = run_child(&mut mock, &repo.join("core.log"));
            assert_eq!(outcome.verdict, Verdict::Fail, "{verdict}: {diagnostic}");
            assert_eq!(
                outcome
                    .failure
                    .expect("invalid diagnostic must not be silently dropped")
                    .code,
                FailureCode::CoreResultMissing,
                "{verdict}: {diagnostic}"
            );
        }
    }
}

#[test]
fn default_step_budget_covers_reasks_and_the_bounded_scroll_schedule() {
    use qaren::run::{DEFAULT_STEP_SECONDS, DEFAULT_WALK_SECONDS};
    let judgment = 3 * 10 + 2 * 60;
    let check_with_reask = 2 * judgment + 1 + 30;
    let scroll_until = 7 * judgment + 150;
    assert_eq!(DEFAULT_STEP_SECONDS, 1200);
    assert!(DEFAULT_STEP_SECONDS >= check_with_reask);
    assert!(DEFAULT_STEP_SECONDS >= scroll_until);
    assert_eq!(
        DEFAULT_WALK_SECONDS, 1200,
        "the absolute walk cap is not extended or reset by retries"
    );
}

struct ScheduleRunner {
    inner: MockRunner,
    intervals: VecDeque<u64>,
    started_ms: u64,
    after_schedule_ms: u64,
    // The child's lines cross a reader thread in real time, and the core looks for one for 50 ms. The scripted clock
    // stands until the core has the last of them: on a busy computer the scripted waits were over before the row that
    // the step limit counts from, and the walk limit ended the walk instead.
    lines_in: Rc<Cell<bool>>,
    early_looks: u32,
}

impl Runner for ScheduleRunner {
    fn execute(&mut self, spec: &CmdSpec, interruptible: bool) -> CmdOutput {
        self.inner.execute(spec, interruptible)
    }
    fn spawn_group_unchecked(&mut self, spec: &CmdSpec, log: &Path) -> std::io::Result<Spawned> {
        self.inner.spawn_group_unchecked(spec, log)
    }
    fn spawn_piped_unchecked(&mut self, spec: &CmdSpec, log: &Path) -> std::io::Result<PipedChild> {
        self.inner.spawn_piped_unchecked(spec, log)
    }
    fn sleep(&mut self, duration: Duration) {
        if *self.inner.piped_killed[0].lock().unwrap() {
            self.inner.sleep(duration);
            return;
        }
        if !self.lines_in.get() {
            self.early_looks += 1;
            assert!(
                self.early_looks < 1200,
                "the core did not take the child's lines within a minute"
            );
            return;
        }
        let ms = self.intervals.pop_front().unwrap_or_else(|| {
            self.after_schedule_ms
                .saturating_sub(self.inner.now_epoch_ms() - self.started_ms)
                .max(1)
        });
        self.inner.sleep(Duration::from_millis(ms));
    }
    fn now_epoch_ms(&self) -> u64 {
        self.inner.now_epoch_ms()
    }
    fn commands_executed(&self) -> u64 {
        self.inner.commands_executed()
    }
}

fn drive_schedule(
    intervals: Vec<u64>,
    budgets: Budgets,
    pace_ms: Option<u64>,
) -> (core::CoreOutcome, ScheduleRunner) {
    let repo = common::temp_repo();
    let mut inner = MockRunner::new();
    inner.expect_spawn_piped(
        "walk.js",
        9000,
        &format!(
            "{}\n{}\n{}\n",
            envelope(2, "admitted", "{}"),
            envelope(3, "row", &row(1, 1, "pass")),
            envelope(4, "resource", r#"{"kind":"runner_driver","pid":812}"#)
        ),
        None,
    );
    let mut runner = ScheduleRunner {
        started_ms: inner.now_epoch_ms(),
        inner,
        intervals: intervals.into(),
        after_schedule_ms: budgets.walk_seconds * 1000 + 1,
        lines_in: Rc::default(),
        early_looks: 0,
    };
    let request = CoreRequest {
        pace_ms,
        ..request()
    };
    let child = core::spawn(&mut runner, &spec(), &repo.join("core.log"), &request).unwrap();
    let lines_in = runner.lines_in.clone();
    let outcome = core::wait_recording(&mut runner, child, budgets, &mut |_, told| {
        // A row is not announced to this callback, so the driver's line comes after it.
        if matches!(told, Announced::Driver(_)) {
            lines_in.set(true);
        }
    });
    (outcome, runner)
}

fn judgment_schedule() -> Vec<u64> {
    vec![10_000, 60_000, 10_000, 60_000, 10_000]
}

fn scroll_schedule() -> Vec<u64> {
    let mut schedule = vec![15_000];
    schedule.extend(judgment_schedule());
    for _ in 0..6 {
        schedule.extend([5_000, 15_000]);
        schedule.extend(judgment_schedule());
    }
    schedule.push(15_000);
    schedule
}

#[test]
fn wait_allows_the_full_retry_reask_and_scroll_schedules_before_the_absolute_cap() {
    use qaren::run::{DEFAULT_STEP_SECONDS, DEFAULT_WALK_SECONDS};
    let mut reask = vec![15_000];
    reask.extend(judgment_schedule());
    reask.extend([500, 15_000]);
    reask.extend(judgment_schedule());
    reask.push(15_000);
    assert_eq!(judgment_schedule().iter().sum::<u64>(), 150_000);
    assert_eq!(reask.iter().sum::<u64>(), 345_500);
    assert_eq!(scroll_schedule().iter().sum::<u64>(), 1_200_000);
    for schedule in [judgment_schedule(), reask, scroll_schedule()] {
        let (outcome, runner) = drive_schedule(
            schedule,
            Budgets {
                walk_seconds: DEFAULT_WALK_SECONDS,
                step_seconds: DEFAULT_STEP_SECONDS,
            },
            None,
        );
        assert!(
            runner.intervals.is_empty(),
            "the permitted schedule was interrupted: {:?}",
            outcome.failure
        );
        assert_eq!(outcome.ledger.steps.len(), 1);
        let failure = outcome.failure.unwrap();
        assert_eq!(failure.code, FailureCode::WalkDeadlineExceeded);
        assert!(
            failure.detail.contains("walk exceeded its 1200s budget"),
            "{}",
            failure.detail
        );
    }
}

// Intent: the --pace waits count toward the whole-walk limit, so a paced walk that runs out of it is told which limit to
// raise. Raising that limit does not help a walk the per-step limit stopped.
#[test]
fn a_paced_walk_that_runs_out_names_the_walk_limit() {
    for (pace_ms, walk_seconds, step_seconds, named) in [
        (Some(4_000), 5, 1200, true),
        (None, 5, 1200, false),
        (Some(4_000), 1200, 5, false),
    ] {
        let budgets = Budgets {
            walk_seconds,
            step_seconds,
        };
        let (outcome, _) = drive_schedule(scroll_schedule(), budgets, pace_ms);
        let failure = outcome.failure.unwrap();
        assert_eq!(failure.code, FailureCode::WalkDeadlineExceeded);
        assert_eq!(
            failure.next_action.contains("QAREN_WALK_SECONDS"),
            named,
            "{}",
            failure.next_action
        );
    }
}

#[test]
fn wait_honors_small_step_and_absolute_walk_caps_during_retries() {
    for (budgets, message) in [
        (
            Budgets {
                walk_seconds: 1200,
                step_seconds: 5,
            },
            "no ledger row within 5s",
        ),
        (
            Budgets {
                walk_seconds: 5,
                step_seconds: 1200,
            },
            "walk exceeded its 5s budget",
        ),
    ] {
        let (outcome, runner) = drive_schedule(scroll_schedule(), budgets, None);
        assert!(
            !runner.intervals.is_empty(),
            "a small override must interrupt the schedule"
        );
        let failure = outcome.failure.unwrap();
        assert_eq!(failure.code, FailureCode::WalkDeadlineExceeded);
        assert!(failure.detail.contains(message), "{}", failure.detail);
        assert!(*runner.inner.piped_killed[0].lock().unwrap());
    }
}

#[test]
fn malformed_supplied_refusal_evidence_is_not_silently_synthesized() {
    use serde_json::json;
    let mut invalid_kind: serde_json::Value = serde_json::from_str(&row(9, 1, "fail")).unwrap();
    invalid_kind["kind"] = json!("unknown");
    let mut cases = vec![
        ("blocks", json!({})),
        ("blocks", json!([{"key":"account","outcome":"fail"}])),
        (
            "blocks",
            json!([{"key":false,"outcome":"fail","source":"discovered"}]),
        ),
        (
            "blocks",
            json!([{"key":"account","outcome":"unknown","source":"discovered"}]),
        ),
        ("failure", json!({"step":"nine","seen":"evidence"})),
        (
            "failure",
            json!({"step":9,"seen":"evidence","screenshot":42}),
        ),
        ("steps", json!({})),
        ("steps", json!([{}])),
        ("steps", json!([invalid_kind])),
        ("path", json!(42)),
        ("path", json!("unknown")),
        ("jev", json!({"calls":-1,"medianMs":0})),
        (
            "jev",
            json!({"calls":1,"medianMs":0,"callDetails":[{"scope":"unknown","questionIds":[],"ms":0,"inputTokens":null,"outcome":"ok"}]}),
        ),
        ("code", json!(42)),
        ("message", json!([])),
        ("lease", json!(false)),
        ("llmTurns", json!("one")),
        ("escapes", json!(-1)),
        ("recoveries", json!(0.5)),
    ];
    for field in [
        "blocks",
        "steps",
        "failure",
        "path",
        "jev",
        "llmTurns",
        "escapes",
        "recoveries",
    ] {
        cases.push((field, serde_json::Value::Null));
    }
    for (field, value) in cases {
        let repo = common::temp_repo();
        let mut refusal =
            json!({"verdict":"REFUSED","code":"JEV_REQUEST_INVALID","message":"refused"});
        refusal[field] = value;
        let mut mock = MockRunner::new();
        mock.expect_spawn_piped(
            "walk.js",
            9000,
            &format!("{}\n", envelope(2, "result", &refusal.to_string())),
            Some(4),
        );
        let outcome = run_child(&mut mock, &repo.join("core.log"));
        assert_eq!(outcome.verdict, Verdict::Fail, "{field}");
        let failure = outcome.failure.unwrap();
        assert_eq!(failure.code, FailureCode::CoreResultMissing, "{field}");
        assert!(
            failure.detail.contains("invalid ledger evidence"),
            "{field}: {}",
            failure.detail
        );
    }
}

#[test]
fn a_run_level_refusal_retains_rows_without_borrowing_a_line_or_screenshot() {
    for supplied_steps in [false, true] {
        let repo = common::temp_repo();
        let streamed = row(1, 1, "pass");
        let later = row(9, 1, "fail");
        let mut refusal =
            serde_json::json!({"verdict":"REFUSED","code":"JEV_AUTH_FAILED","message":"refused"});
        if supplied_steps {
            refusal["steps"] =
                serde_json::json!([serde_json::from_str::<serde_json::Value>(&later).unwrap()]);
        }
        let mut mock = MockRunner::new();
        mock.expect_spawn_piped(
            "walk.js",
            9000,
            &format!(
                "{}\n{}\n",
                envelope(2, "row", &streamed),
                envelope(3, "result", &refusal.to_string())
            ),
            Some(4),
        );
        let outcome = run_child(&mut mock, &repo.join("core.log"));
        assert!(matches!(outcome.verdict, Verdict::Refused { .. }));
        assert_eq!(outcome.exit, Some(4));
        let expected = if supplied_steps { 9 } else { 1 };
        assert_eq!(outcome.ledger.steps[0].line, expected);
        assert_eq!(
            outcome.ledger.steps[0].screenshot.as_deref(),
            Some(format!("screenshots/{expected:02}.png").as_str())
        );
        assert!(outcome.ledger.failure.is_none());
        assert_eq!(
            outcome.verdict,
            Verdict::Refused { code: "JEV_AUTH_FAILED".into(), message: "refused".into() }
        );
    }
}

#[test]
fn a_stuck_child_is_killed_at_the_step_budget_naming_the_last_row() {
    let repo = common::temp_repo();
    let rows = [row(1, 1, "pass"), row(2, 1, "pass")];
    let stdout = format!(
        "{}\n{}\n{}\n",
        envelope(2, "admitted", "{}"),
        envelope(3, "row", &rows[0]),
        envelope(4, "row", &rows[1])
    );
    let mut mock = MockRunner::new();
    mock.expect_spawn_piped("walk.js", 9000, &stdout, None);
    let outcome = run_child(&mut mock, &repo.join("core.log"));

    assert_eq!(outcome.verdict, Verdict::Fail);
    let failure = outcome.failure.unwrap();
    assert_eq!(failure.code, FailureCode::WalkDeadlineExceeded);
    assert_eq!(failure.phase, "walk");
    assert!(
        failure
            .detail
            .contains("no ledger row within 10s after line 2"),
        "{}",
        failure.detail
    );
    assert!(
        *mock.piped_killed[0].lock().unwrap(),
        "the child group was killed"
    );
    assert_eq!(outcome.exit, Some(-9));
    assert_eq!(outcome.ledger.failure.unwrap().step, 2);
}

#[test]
fn an_envelope_for_another_run_is_a_contract_violation() {
    let repo = common::temp_repo();
    let foreign = format!(
        r#"{{"v":1,"runId":"someone-else","seq":2,"type":"row","payload":{}}}"#,
        row(1, 1, "pass")
    );
    let rows = [row(1, 1, "pass")];
    let stdout = format!(
        "{foreign}\n{}\n",
        envelope(3, "result", &pass_ledger(&rows))
    );
    let mut mock = MockRunner::new();
    mock.expect_spawn_piped("walk.js", 9000, &stdout, Some(0));
    let outcome = run_child(&mut mock, &repo.join("core.log"));

    assert_eq!(outcome.verdict, Verdict::Fail);
    let failure = outcome.failure.unwrap();
    assert_eq!(failure.code, FailureCode::CoreResultMissing);
    assert!(
        failure.detail.contains("wire contract violated"),
        "{}",
        failure.detail
    );
    assert_eq!(outcome.ledger.verdict, "FAIL");
}

#[test]
fn a_refusal_ledger_says_refused_and_redacts_the_message() {
    let repo = common::temp_repo();
    let refusal = r#"{"verdict":"REFUSED","code":"JEV_UNAVAILABLE","message":"401 from api with Bearer sk-live-secret-token-value"}"#;
    let mut mock = MockRunner::new();
    mock.expect_spawn_piped(
        "walk.js",
        9000,
        &format!("{}\n", envelope(2, "result", refusal)),
        Some(4),
    );
    let outcome = run_child(&mut mock, &repo.join("core.log"));
    assert_eq!(outcome.ledger.verdict, "REFUSED");
    let Verdict::Refused { message, .. } = outcome.verdict else {
        panic!("expected a refusal");
    };
    assert!(!message.contains("sk-live-secret-token-value"), "{message}");
}

#[test]
fn rows_after_the_result_line_are_a_contract_violation() {
    let repo = common::temp_repo();
    let rows = [row(1, 1, "pass")];
    let stdout = format!(
        "{}\n{}\n{}\n",
        envelope(2, "row", &rows[0]),
        envelope(3, "result", &pass_ledger(&rows)),
        envelope(4, "row", &row(2, 1, "pass"))
    );
    let mut mock = MockRunner::new();
    mock.expect_spawn_piped("walk.js", 9000, &stdout, Some(0));
    let outcome = run_child(&mut mock, &repo.join("core.log"));
    assert_eq!(outcome.verdict, Verdict::Fail);
    assert!(outcome
        .failure
        .unwrap()
        .detail
        .contains("output after the result line"));
}

#[test]
fn a_pass_result_that_is_not_a_ledger_is_a_fail() {
    let repo = common::temp_repo();
    let bogus = r#"{"verdict":"PASS"}"#;
    let mut mock = MockRunner::new();
    mock.expect_spawn_piped(
        "walk.js",
        9000,
        &format!("{}\n", envelope(2, "result", bogus)),
        Some(0),
    );
    let outcome = run_child(&mut mock, &repo.join("core.log"));
    assert_eq!(outcome.verdict, Verdict::Fail);
    assert!(outcome
        .failure
        .unwrap()
        .detail
        .contains("not a valid ledger"));
}

#[test]
fn a_held_verdict_survives_a_child_that_overstays_its_exit() {
    let repo = common::temp_repo();
    let rows = [row(1, 1, "pass"), row(2, 1, "pass")];
    let stdout = format!(
        "{}\n{}\n{}\n",
        envelope(2, "row", &rows[0]),
        envelope(3, "row", &rows[1]),
        envelope(4, "result", &pass_ledger(&rows))
    );
    let mut mock = MockRunner::new();
    // The child wrote its result, then never exits (stuck in runner teardown).
    mock.expect_spawn_piped("walk.js", 9000, &stdout, None);
    let outcome = run_child(&mut mock, &repo.join("core.log"));

    assert_eq!(outcome.verdict, Verdict::Pass, "{:?}", outcome.failure);
    assert!(outcome.failure.is_none());
    assert_eq!(outcome.ledger.steps.len(), 2);
    assert!(
        *mock.piped_killed[0].lock().unwrap(),
        "the overstaying child is taken down"
    );
    assert!(!outcome.group_survived);
}

#[test]
fn a_group_member_that_dies_with_the_kill_is_not_a_survivor() {
    let repo = common::temp_repo();
    let rows = [row(1, 1, "pass")];
    let stdout = format!(
        "{}\n{}\n",
        envelope(2, "row", &rows[0]),
        envelope(3, "result", &pass_ledger(&rows))
    );
    let mut mock = MockRunner::new();
    // The leader exits 0 but stdout stays open until the group is killed.
    mock.expect_spawn_piped_holding("walk.js", 9000, &stdout, Some(0), HoldStdout::UntilKill);
    let outcome = run_child(&mut mock, &repo.join("core.log"));

    assert_eq!(outcome.verdict, Verdict::Pass, "{:?}", outcome.failure);
    assert!(*mock.piped_killed[0].lock().unwrap());
    assert!(!outcome.group_survived);
}

#[test]
fn a_group_member_that_outlives_the_kill_is_reported_as_a_survivor() {
    let repo = common::temp_repo();
    let rows = [row(1, 1, "pass")];
    let stdout = format!(
        "{}\n{}\n",
        envelope(2, "row", &rows[0]),
        envelope(3, "result", &pass_ledger(&rows))
    );
    let mut mock = MockRunner::new();
    mock.expect_spawn_piped_holding("walk.js", 9000, &stdout, Some(0), HoldStdout::Forever);
    let outcome = run_child(&mut mock, &repo.join("core.log"));

    assert_eq!(outcome.verdict, Verdict::Pass, "{:?}", outcome.failure);
    assert!(*mock.piped_killed[0].lock().unwrap());
    assert!(outcome.group_survived);
}

fn block_ledger(path: &str, source: &str) -> serde_json::Value {
    let mut step: serde_json::Value = serde_json::from_str(&row(10, 1, "pass")).unwrap();
    step["selector"] = serde_json::json!({"id": "onboarding-finish"});
    serde_json::json!({
        "verdict": "PASS", "path": path,
        "blocks": [{"key": "plan", "outcome": "pass", "source": source}],
        "blocksWritten": ["plan"],
        "steps": [step], "jev": {"calls": 0, "medianMs": 0},
        "llmTurns": 0, "escapes": 0, "recoveries": 0
    })
}

fn run_result(result: &serde_json::Value, exit: i32) -> core::CoreOutcome {
    let repo = common::temp_repo();
    let mut mock = MockRunner::new();
    mock.expect_spawn_piped(
        "walk.js",
        9000,
        &format!("{}\n", envelope(2, "result", &result.to_string())),
        Some(exit),
    );
    run_child(&mut mock, &repo.join("core.log"))
}

#[test]
fn the_request_names_the_app_root_and_replay_ledgers_are_typed() {
    let repo = common::temp_repo();
    let mut mock = MockRunner::new();
    let result = block_ledger("replay→walk@10", "patched");
    mock.expect_spawn_piped(
        "walk.js",
        9000,
        &format!("{}\n", envelope(2, "result", &result.to_string())),
        Some(0),
    );
    let outcome = run_child(&mut mock, &repo.join("core.log"));
    let written: serde_json::Value = serde_json::from_str(mock.piped_stdin_text(0).trim()).unwrap();
    assert_eq!(written["payload"]["appRoot"], "/tmp/app");
    assert!(written["payload"].get("ownBlocksOnly").is_none());
    assert_eq!(outcome.verdict, Verdict::Pass);
    assert_eq!(outcome.ledger.path, "replay→walk@10");
    assert_eq!(outcome.ledger.blocks[0].source, "patched");
    assert_eq!(
        outcome.ledger.blocks_written,
        Some(vec!["plan".to_string()])
    );
    assert_eq!(
        outcome.ledger.steps[0]
            .selector
            .as_ref()
            .and_then(|s| s.id.as_deref()),
        Some("onboarding-finish")
    );
    for (path, source) in [("walk", "discovered"), ("replay", "replayed")] {
        assert_eq!(
            run_result(&block_ledger(path, source), 0).verdict,
            Verdict::Pass
        );
    }
}

#[test]
fn unknown_ledger_paths_and_block_sources_are_contract_violations() {
    for (path, source) in [
        ("replay→walk@", "patched"),
        ("replay→walk@x", "patched"),
        ("replay→walk@07", "patched"),
        ("rewalk", "discovered"),
        ("walk", "invented"),
    ] {
        let outcome = run_result(&block_ledger(path, source), 0);
        assert_eq!(outcome.verdict, Verdict::Fail, "{path} {source}");
        assert_eq!(
            outcome.failure.unwrap().code,
            FailureCode::CoreResultMissing,
            "{path} {source}"
        );
    }
    let mut saved = block_ledger("walk", "discovered");
    saved["blocks"][0]["saved"] = serde_json::json!(true);
    assert_eq!(run_result(&saved, 0).verdict, Verdict::Fail);
}

#[test]
fn a_refusal_during_replay_keeps_its_path_and_written_blocks() {
    let mut refusal = block_ledger("replay", "replayed");
    refusal["verdict"] = serde_json::json!("REFUSED");
    refusal["code"] = serde_json::json!("APP_PROCESS_UNKNOWN");
    refusal["message"] = serde_json::json!("the runner does not report the app process");
    let outcome = run_result(&refusal, 4);
    assert!(matches!(outcome.verdict, Verdict::Refused { .. }));
    assert_eq!(outcome.ledger.path, "replay");
    assert_eq!(
        outcome.ledger.blocks_written,
        Some(vec!["plan".to_string()])
    );
}

#[test]
fn cancellation_after_core_spawn_prevents_request_dispatch() {
    let mut mock = MockRunner::new();
    mock.expect_spawn_piped("walk.js", 9000, "", None);
    mock.cancel_after = Some(("walk.js".into(), "received SIGTERM".into()));
    let result = core::spawn(
        &mut mock,
        &CmdSpec::new("core-walk", "node", &["walk.js"], 60),
        Path::new("unused.log"),
        &request(),
    );
    assert_eq!(result.err().unwrap().code, FailureCode::RunCancelled);
    assert!(mock.piped_stdin_text(0).is_empty());
    assert!(*mock.piped_killed[0].lock().unwrap());
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn deadline_before_admission_refuses_but_after_admission_fails() {
    for (admitted, stdout) in [
        (false, String::new()),
        (false, (2..102).map(|seq| envelope(seq, "diagnostic", r#"{"kind":"metric","stage":"admission","edge":"point","outcome":"unknown","at":0,"admission":"retry","attachBudgetMs":120000,"walkBudgetMs":1200000}"#) + "\n").collect::<String>()),
        (
            false,
            format!("{}\n", envelope(2, "row", &row(0, 1, "pass"))),
        ),
        (true, format!("{}\n", envelope(2, "admitted", "{}"))),
    ] {
        let repo = common::temp_repo();
        let mut mock = MockRunner::new();
        mock.expect_spawn_piped_holding("walk.js", 9000, &stdout, None, HoldStdout::UntilKill);
        let child = core::spawn(&mut mock, &spec(), &repo.join("core.log"), &request()).unwrap();
        let outcome = core::wait(
            &mut mock,
            child,
            Budgets {
                walk_seconds: 1,
                step_seconds: 10,
            },
            &mut |_, _| {},
        );
        let failure = outcome.failure.unwrap();
        assert_eq!(
            failure.code,
            if admitted {
                FailureCode::WalkDeadlineExceeded
            } else {
                FailureCode::CoreRefused
            }
        );
        if admitted {
            assert_eq!(outcome.verdict, Verdict::Fail);
            assert_eq!(outcome.ledger.verdict, "FAIL");
        } else {
            assert!(
                matches!(outcome.verdict, Verdict::Refused { code, .. } if code == "CDP_NOT_CONNECTED")
            );
            assert_eq!(outcome.ledger.verdict, "REFUSED");
            assert!(failure.detail.contains("environment refusal"));
            assert!(failure.detail.contains("host"));
        }
        assert!(*mock.piped_killed[0].lock().unwrap());
    }
}

#[test]
fn announced_runner_drivers_reach_the_recorder_in_order_and_count_as_progress() {
    let repo = common::temp_repo();
    let rows = [row(1, 1, "pass")];
    let stdout = format!(
        "{}\n{}\n{}\n{}\n",
        envelope(2, "resource", r#"{"kind":"runner_driver","pid":4242}"#),
        envelope(3, "row", &rows[0]),
        envelope(4, "resource", r#"{"kind":"runner_driver","pid":4343}"#),
        envelope(5, "result", &pass_ledger(&rows))
    );
    let mut mock = MockRunner::new();
    mock.expect_spawn_piped("walk.js", 9000, &stdout, Some(0));
    let child = core::spawn(&mut mock, &spec(), &repo.join("core.log"), &request()).unwrap();
    let mut recorded = Vec::new();
    let outcome = core::wait(&mut mock, child, budgets(), &mut |_, pid| {
        recorded.push(pid)
    });
    assert_eq!(outcome.verdict, Verdict::Pass, "{:?}", outcome.failure);
    assert_eq!(recorded, [4242, 4343]);
}

#[test]
fn core_log_redacts_test_pii_and_withholds_each_write_after_secure_promotion() {
    // The promotion finds an unfinished line waiting; either the next write or the end of the core meets it.
    for later in ["", "later"] {
        check_log_after_secure_promotion(later);
    }
}

fn check_log_after_secure_promotion(later: &str) {
    use qaren::exec::RealRunner;
    use qaren::redact::{with_input_scope, InputValues};
    use std::sync::Arc;
    const CODE: &str = "synthetic-code-123456";
    let repo = common::temp_repo();
    let inputs = Arc::new(InputValues::from_entries([(
        "QAREN_INPUT_CODE".into(),
        CODE.into(),
    )]));
    with_input_scope(inputs.clone(), || {
        let resolved = inputs.admit(&["CODE".into()]).unwrap();
        resolved.declare_test_pii(&["CODE".into()]);
        assert_eq!(
            CmdOutput::failed(1, "Account address").summary(),
            "[private output withheld]"
        );
        let entry = Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .unwrap()
            .join("qaren-core/dist/qa/walk.js");
        let script = r#"
            const [entry, later] = process.argv.slice(1);
            process.argv[1] = undefined;
            const {guardCoreLog} = await import(entry);
            const {RunInputs} = await import(new URL('./inputs.js', 'file://' + entry));
            const {createWriter} = await import(new URL('./wire.js', 'file://' + entry));
            const reader = (await import('node:readline')).createInterface({input:process.stdin});
            reader.once('line', line => {
                const {runId, payload} = JSON.parse(line);
                const inputs = new RunInputs(payload.inputs, ['CODE'], undefined, ['CODE']);
                guardCoreLog(inputs);
                process.stderr.write('before ' + payload.inputs.CODE.slice(0, 7));
                process.stderr.write(payload.inputs.CODE.slice(7) + '\n');
                process.stderr.write('waiting words');
                inputs.protectFill('CODE', true);
                if (later) process.stderr.write('Account phone +44 7700 900123 and address 42 Test Street\n');
                const writer = createWriter(line => process.stdout.write(line), runId);
                writer.result({verdict:'PASS',path:'walk',blocks:[],steps:[],jev:{calls:0,medianMs:0},llmTurns:0,escapes:0,recoveries:0});
                reader.close(); process.stdin.destroy();
            });
        "#;
        let spec = CmdSpec::new(
            "core fixture",
            "node",
            &["--input-type=module", "-e", script, entry.to_str().unwrap(), later],
            5,
        )
        // The core reads a saved session from QAREN_HOME as it loads, so it gets a home of its own.
        .env("QAREN_HOME", repo.join("home").to_str().unwrap());
        let mut runner = RealRunner::with_log_executable(env!("CARGO_BIN_EXE_qaren").into());
        let log = repo.join("core.log");
        let child =
            core::spawn_private(&mut runner, &spec, &log, &request(), Some(&resolved), None, None, &[])
                .unwrap();
        let outcome = core::wait(&mut runner, child, budgets(), &mut |_, _| {});
        assert_eq!(outcome.verdict, Verdict::Pass);
        runner.flush_logs().unwrap();
        let stored = std::fs::read_to_string(log).unwrap();
        assert_eq!(stored, "•••\n[private output withheld]\n", "{later:?}");
    });
    std::fs::remove_dir_all(repo).unwrap();
}

// The log helper takes the model key and the GitHub tokens from this process, which the other tests share. So a test that
// saves a core.log runs again in a process of its own, once for each key, where no setting from outside reaches it. True
// says that this is such a process.
fn in_own_process(test: &str, keys: &[&str]) -> bool {
    const OWN_PROCESS: &str = "CORE_LOG_TEST_PROCESS";
    if std::env::var_os(OWN_PROCESS).is_some() {
        return true;
    }
    for key in keys {
        let run = std::process::Command::new(std::env::current_exe().unwrap())
            .args([test, "--exact"])
            .env(OWN_PROCESS, "1")
            .env("TYPESAFE_API_KEY", key)
            .env("GH_TOKEN", "qx7Robin")
            .env("GITHUB_TOKEN", "Hoodqx8")
            .output()
            .unwrap();
        let said = String::from_utf8_lossy(&[run.stdout, run.stderr].concat()).into_owned();
        assert!(run.status.success() && said.contains("1 passed"), "{said}");
    }
    false
}

// The core.log a reader leaves after these writes. The session only writes: it stands for the work on an app, which needs
// a device. The log helper is the real one, since a masked text must survive both steps on its way to the saved file.
fn saved_core_log(inputs: &[&str], listed: &[&str], writes: &[&[u8]]) -> String {
    use qaren::exec::RealRunner;
    use qaren::redact::{with_input_scope, InputValues};
    use std::sync::Arc;
    let script = r#"
        const { writeFileSync } = await import('node:fs');
        const { main } = await import('file://' + process.argv[1] + '/dist/qa/walk.js');
        await main(async () => {
            for (const piece of JSON.parse(process.argv[2])) {
                const chunk = typeof piece === 'string'
                    ? piece.replace(/\\u(\w{4})/g, (_, half) => String.fromCharCode(`0x${half}`))
                    : Buffer.from(piece);
                // Only an error means that the log step is gone. The answer of a write is no sign of it: a long line waits
                // for room where the system's sockets are small, as on macOS.
                await new Promise((done) => {
                    process.stderr.write(chunk, (error) => {
                        if (!error) return done();
                        writeFileSync(process.argv[3], String(error));
                        process.exit(5);
                    });
                });
            }
            process.exit(0);
        });
    "#;
    let core = Path::new(env!("CARGO_MANIFEST_DIR")).join("../qaren-core");
    let repo = common::temp_repo();
    let pieces: Vec<serde_json::Value> = writes
        .iter()
        .map(|piece| std::str::from_utf8(piece).map_or_else(|_| (*piece).into(), Into::into))
        .collect();
    let pieces = serde_json::to_string(&pieces).unwrap();
    let write_error = repo.join("write-error");
    let args = [
        "--input-type=module",
        "-e",
        script,
        core.to_str().unwrap(),
        &pieces,
        write_error.to_str().unwrap(),
    ];
    let key = std::env::var("TYPESAFE_API_KEY").unwrap();
    // The core reads a saved session from QAREN_HOME as it loads, so it gets a home of its own.
    let spec = CmdSpec::new("core-walk", "node", &args, 20)
        .env("TYPESAFE_API_KEY", &key)
        // A level from outside could add lines of the reader's own.
        .env("LOG_LEVEL", "warn")
        .env("QAREN_DEVICE_LEASE", &request().lease)
        .env("QAREN_HOME", repo.join("home").to_str().unwrap());
    let listed: Vec<String> = listed.iter().map(|text| text.to_string()).collect();
    let names: Vec<String> = (0..inputs.len()).map(|at| format!("CODE_{at}")).collect();
    let fills: String = (1..)
        .zip(&names)
        .map(|(line, name)| format!("{line}. Fill \"code\" with input {name} (test-pii)\n"))
        .collect();
    let request = prepared_request(if inputs.is_empty() {
        "1. Tap \"Tasks\"\n"
    } else {
        &fills
    });
    let entries = names
        .iter()
        .zip(inputs)
        .map(|(name, value)| (format!("QAREN_INPUT_{name}").into(), value.into()));
    let scope = Arc::new(InputValues::from_entries(entries).with_listed(listed.clone()));
    let log = repo.join("core.log");
    with_input_scope(scope.clone(), || {
        let resolved = scope.admit(&names).unwrap();
        resolved.declare_test_pii(&names);
        let mut runner = RealRunner::with_log_executable(env!("CARGO_BIN_EXE_qaren").into());
        let child = core::spawn_private(
            &mut runner,
            &spec,
            &log,
            &request,
            Some(&resolved),
            None,
            None,
            &listed,
        )
        .unwrap();
        let outcome = core::wait(&mut runner, child, budgets(), &mut |_, _| {});
        let error = std::fs::read_to_string(&write_error).unwrap_or_default();
        assert_eq!(outcome.exit, Some(0), "{:?} {error}", outcome.verdict);
        runner.flush_logs().unwrap();
    });
    let stored = std::fs::read_to_string(&log).unwrap();
    std::fs::remove_dir_all(repo).unwrap();
    stored
}

#[test]
fn core_log_hides_a_listed_text_however_the_output_is_cut_with_and_without_a_test_input() {
    let test =
        "core_log_hides_a_listed_text_however_the_output_is_cut_with_and_without_a_test_input";
    if !in_own_process(test, &["AB", "z"]) {
        return;
    }
    type Cut = (&'static [&'static [u8]], &'static str);
    // Hidden whole: a line in pieces that holds private text, and two lines that share a name when a mask on one of them
    // takes the words by which the log step knows the other.
    let cuts: &[Cut] = &[
        (&[b"Hello Robin", b" Hood left\n"], "•••\n"),
        (&[b"Hello Rob", b"in Hood left\n"], "•••\n"),
        (&[b"Hello Zo\xc3", b"\xab Hood left\n"], "•••\n"),
        (&[b"by Zo\xc3", b"\xab\n", b"today\n"], "•••\ntoday\n"),
        // An empty string between the bytes of a letter adds nothing to them.
        (&[b"Hello Zo\xc3", b"", b"\xab Hood left\n"], "•••\n"),
        // A string after bytes that end inside a letter: that letter gets no end from later bytes.
        (
            &[b"x\xc3", b"\nZo", b"\xc3", b"\xab Hood left\n"],
            "x\u{fffd}\n•••\n",
        ),
        (&[b"by Rob", b"in\nHood left\n"], "•••\n•••\n"),
        (&[b"no name", b" here\n"], "no name here\n"),
        (&[b"Hello Robin\n", b"Hood left\n"], "•••\n•••\n"),
        (
            &[b"by Robin\n", b"van\n", b"Hood left\n"],
            "•••\n•••\n•••\n",
        ),
        (&[b"by Robin\r", b"Hood left\n"], "•••\r•••\n"),
        (&[b"by Robin\n", b"\n  Hood left\n"], "•••\n\n  •••\n"),
        (&[b"by Lady Robin\n", b"van Dyke left\n"], "•••\n•••\n"),
        (&[b"by Al\n", b"Moore left\n"], "by •••\n••• left\n"),
        (
            &[b"\xf0\x9f\x99\x82 by Robin\n", b"Hood left\n"],
            "•••\n•••\n",
        ),
        (
            &[b"by Robin, critical\n", b"Moore left\n"],
            "by •••, critical\nMoore left\n",
        ),
        (
            &[b"by Robin, crit", b"ical\n", b"Moore left\n"],
            "•••\nMoore left\n",
        ),
        (&[b"ok\nby Lady Bo\n", b"left\n"], "ok\n•••\nleft\n"),
        (&[b"by Robin\n", b"\n", b"left\n"], "•••\n\nleft\n"),
        (&[b"by Robin\n  van\n", b"Hood left\n"], "•••\n  •••\n•••\n"),
        (&[b"by Robin\n", b"  van\nHood left\n"], "•••\n  •••\n•••\n"),
        (&[b"Hello Robin Hood left\n"], "Hello ••• left\n"),
        (&[b"Hello Robin\nHood left\n"], "Hello ••• left\n"),
        (&[b"no name here\n"], "no name here\n"),
        (
            &[b"\xe2\x80\xa3 All checks passed\n"],
            "‣ All checks passed\n",
        ),
        (&[b"bye Robin", b" Hood"], "•••"),
    ];
    let overlapped: &[Cut] = &[(&[b"by Lady Robin\n", b"Hood left\n"], "•••\n•••\n")];
    // The mask on the first word leaves the second one, which begins the name that goes on.
    let left_over: &[Cut] = &[(&[b"by Lady Robin\n", b"van Dyke left\n"], "•••\n•••\n")];
    // A name begins inside the word before another name.
    let joined: &[Cut] = &[
        (&[b"by JimRobin Al\n", b"Moore left\n"], "•••\n•••\n"),
        (&[b"by Jim_Robin Al\n", b"Moore left\n"], "•••\n•••\n"),
    ];
    // Only the input's mask leaves the last word whole.
    let behind: &[Cut] = &[(&[b"by ABRobinA", b"l\n", b"Moore left\n"], "•••\n•••\n")];
    let blank: &[Cut] = &[(&[b"by Ann LeeBo\n\nBo left\n"], "by ••••••\n\n••• left\n")];
    // A text over the lines of a write is masked as one, and the lines beside it stay.
    let beside: &[Cut] = &[
        (
            &[b"by Ro", b"bin Hood\nprogress\nLady\nMarian left\n"],
            "•••\nprogress\n••• left\n",
        ),
        (
            &[b"progress\nLady\nMarian le", b"ft\nmore\n"],
            "progress\n•••\n•••\nmore\n",
        ),
        (
            &[b"by Robin\n", b"Hood Lady\nMarian\nprogress\n"],
            "by •••\n••• •••\nprogress\n",
        ),
    ];
    // A name begins in the end of one GitHub token or goes on in the start of the other. Only the log step knows the two.
    let token: &[Cut] = &[
        (&[b"by qx7Robin\n", b"Hood left\n"], "by •••\n••• left\n"),
        (
            &[b"by AB qx7Robin\n", b"Hood left\n"],
            "by ••• •••\n••• left\n",
        ),
    ];
    let masked_beside_token: &[Cut] = &[
        (&[b"by qx7Robin van\n", b"Hood left\n"], "•••\n•••\n"),
        (&[b"by Robin van\n", b"Hoodqx8 left\n"], "•••\n•••\n"),
    ];
    // A line inside the write ends with the first words of a name, which share a word with another name.
    let inner: &[Cut] = &[(&[b"by Ro", b"bin Hood Al\nleft\n"], "•••\nleft\n")];
    // The word between the first and the last is a listed text too, or holds one.
    let follows: &[Cut] = &[
        (
            &[b"by Robin\n", b"van\n", b"Hood left\n"],
            "by •••\n•••\n•••\n",
        ),
        (&[b"by Robin\n", b"  Lee Bo left\n"], "by •••\n  •••\n"),
    ];
    // The input ends in a zero-width space, which is not drawn.
    let invisible: &[Cut] = &[(
        &[b"Hello Jo Li\xe2\x80\x8b\n", b"Wang left\n"],
        "•••\n•••\n",
    )];
    let together: &[Cut] = &[(&[b"Saved Ann ", b"Lee Bo Wu today\n"], "•••\n")];
    let repeated: &[Cut] = &[
        (&[b"Hello Robin Li ", b"Li Li today\n"], "•••\n"),
        (&[b"Hello Li ", b"Li Li today\n"], "•••\n"),
    ];
    // Whatever a write shows as private by itself is hidden, also inside a word that the cut only made look whole.
    let alone: &[Cut] = &[
        (&[b"by critic", b"al left\n"], "•••\n"),
        (&[b"by caf\xc3", b"\xa9Al left\n"], "•••\n"),
    ];
    // A word with an "s" behind it is no first word of a name.
    let plural: &[Cut] = &[(&[b"by Als\n", b"Moore left\n"], "by •••\nMoore left\n")];
    let key: &[Cut] = &[
        (&[b"Saved A", b"B today\n"], "•••\n"),
        (&[b"Saved AB ten", b"ant today\n"], "•••\n"),
        (&[b"Saved Ann A", b"B today\n"], "•••\n"),
        (&[b"Saved ABa", b"ker today\n"], "•••\n"),
        (&[b"Saved Ann DAB", b"Al today\n"], "•••\n"),
        (&[b"by Li Li LiA", b"B left\n"], "•••\n"),
        (&[b"by AB\n", b"tenant left\n"], "•••\n•••\n"),
        (&[b"Saved AB today\n"], "Saved ••• today\n"),
    ];
    let key_listed: &[&str] = &["AB tenant", "Ann AB", "Baker", "Ann DA", "Al", "Li Li"];
    let key_in_input: &[Cut] = &[(&[b"Saved theAB", b"el today\n"], "•••\n")];
    // Two texts hold a lone accent, which is read as a space before the word or the letter it stands for.
    let longer: &[&str] = &[
        "Robin Hood",
        "Robin van Hood",
        "Zo\u{eb} Hood",
        "Lady Robin Hood",
        "Robin van Dyke",
        "Al Moore",
        "\u{2da}Marian Lee",
        "Lady Bo",
        "Bo \u{37a}Lee",
    ];
    let several = &[longer, &["Rob", "Robin"]].concat();
    // The name's last word announces a value, which the log step hides by that word.
    let announced: &[Cut] = &[
        (&[b"by Robin\n", b"Basic SAMPLE left\n"], "•••\n•••\n"),
        (&[b"by Robin\n", b"Bearer SAMPLE left\n"], "•••\n•••\n"),
        (&[b"by Robin\n", b"token= SAMPLE left\n"], "•••\n•••\n"),
        (
            &[b"by Robin\n", b"today Basic SAMPLE\n"],
            "•••\ntoday Basic <redacted>\n",
        ),
        (&[b"by Ro", b"bin Basic SAMPLE left\n"], "•••\n"),
    ];
    let announcing: &[&str] = &["Robin", "Robin Basic", "Robin Bearer", "Robin token="];
    // Each half of a letter that two writes cut is saved as a sign of its own, as each write alone reads it.
    let parted: &[Cut] = &[
        (
            &[b"by caf\xc3", b"\xa9Al\n", b"Moore left\n"],
            "by caf\u{fffd}\u{fffd}•••\n••• left\n",
        ),
        (
            &[b"by Al\n", b"Bo\xc3", b"\xa9 left\n"],
            "by •••\n•••\u{fffd}\u{fffd} left\n",
        ),
        (&[b"caf\xc3", b"\xa9 left\n"], "caf\u{fffd}\u{fffd} left\n"),
    ];
    // The same in strings, cut between the two halves of a letter. A half has no bytes, so it is spelled as in a script.
    let halves: &[Cut] = &[
        (&[br"R\ud835", b"\\udc28bin Hood left\n"], "•••\n"),
        (
            &[br"by R\ud835", b"\\udc28bin\n", b"Hood left\n"],
            "•••\n•••\n",
        ),
        (
            &[br"by \ud835", b"\\udc28Al\n", b"Moore left\n"],
            "by \u{fffd}\u{fffd}•••\n••• left\n",
        ),
        (
            &[br"by \ud835", b"\\udc28 left\n"],
            "by \u{fffd}\u{fffd} left\n",
        ),
    ];
    let halved: &[&str] = &["Robin", "Robin Hood", "Al Moore"];
    let parted_input: &[Cut] = &[(
        &[b"by caf\xc3", b"\xa9Al\n", b"Moore left\n"],
        "by caf\u{fffd}\u{fffd}•••\n•••\n",
    )];
    // The log step keeps a line of 65,535 bytes with its break and drops a longer one.
    let long = |start: &str, bytes: usize| -> Vec<u8> {
        let end = " Robin\n";
        format!(
            "{start}{}{end}",
            "x".repeat(bytes - start.len() - end.len())
        )
        .into_bytes()
    };
    let (masked, kept, dropped) = (long("Bo ", 65_529), long("", 65_535), long("", 65_536));
    let kept_shown = format!("{} •••\n••• left\n", "x".repeat(65_535 - " Robin\n".len()));
    let dropped_shown = "[oversized log line withheld]\n•••\n";
    // The first line is as long as the dropped one once the reader has masked its first name.
    let limits = [
        (&masked, dropped_shown),
        (&kept, kept_shown.as_str()),
        (&dropped, dropped_shown),
    ]
    .map(|(line, shown)| ([line.as_slice(), b"Hood left\n"], shown));
    // One line for each run, since a command cannot take two of this length.
    let limits: Vec<_> = limits
        .iter()
        .map(|(cut, shown)| [(cut.as_slice(), *shown)])
        .collect();
    // The key is a letter of the first word.
    let letter: &[Cut] = &[
        (&[b"Hi Eliza\n", b"Hood left\n"], "•••\n•••\n"),
        (&[b"Hi Eli", b"za\n", b"Hood left\n"], "•••\n•••\n"),
    ];
    let mut wrong = vec![];
    let mut rows: Vec<(&[&str], &[&str], &[(&[&[u8]], &str)])> = vec![
        (&[] as &[&str], several.as_slice(), cuts),
        (&["zebra-quartz-7741"], several, cuts),
        (&["Robin"], longer, cuts),
        (&["Lady Rob"], &["Robin Hood"], overlapped),
        (&["Lady"], &["Lady Robin Hood", "Robin van Dyke"], left_over),
        (&[], &["Robin Al", "Al Moore"], joined),
        (&["ABRobin"], &["Al Moore"], behind),
        (&["Ann Lee"], &["Bo Bo"], blank),
        (&[], &["Robin Hood", "Hood Al Moore"], inner),
        (
            &[],
            &["Robin van Hood", "van", "Robin Lee Bo", "Bo"],
            follows,
        ),
        (&["Jo Li\u{200b}"], &["Li Wang"], invisible),
        (&["Ann Lee", "Lee Bo Wu"], &["Robin Hood"], together),
        (&["Ann Lee", "Lee Bo Wu"], &[], together),
        (&["Li Li"], &["Robin Li"], repeated),
        (&["zebra-quartz-7741"], &["Al"], alone),
        (&["Als Rob"], &["Al Moore"], plural),
        (&[], key_listed, key),
        (&["zebra-quartz-7741"], key_listed, key),
        (&["Bo ABel"], &[], key_in_input),
        (&[], &["Robin Hood", "Lady Marian"], beside),
        (
            &["zebra-quartz-7741"],
            &["Robin Hood", "Lady Marian"],
            beside,
        ),
        (&[], &["Robin Hood"], token),
        (&["van"], &["Robin van Hood"], masked_beside_token),
        (&[], &["Al Moore", "Al Bo"], parted),
        (&["zebra-quartz-7741"], &["Al Moore", "Al Bo"], parted),
        (&["Moore"], &["Al Moore"], parted_input),
        (&[], halved, halves),
        (&["zebra-quartz-7741"], halved, halves),
        (&[], announcing, announced),
        (&["zebra-quartz-7741"], announcing, announced),
    ];
    rows.extend(limits.iter().map(|cut| {
        (
            &[] as &[&str],
            &["Bo", "Robin Hood"] as &[&str],
            cut.as_slice(),
        )
    }));
    if std::env::var("TYPESAFE_API_KEY").unwrap() == "z" {
        rows = vec![
            (&[], &["Eliza Hood"], letter),
            (&["quartz-7741"], &["Eliza", "Eliza Hood"], letter),
        ];
    }
    for (inputs, listed, cuts) in rows {
        let between: &[u8] = b"--\n";
        let writes: Vec<_> = cuts.iter().map(|(writes, _)| writes.to_vec()).collect();
        // Which of the two steps hid a text does not matter here.
        let stored = saved_core_log(inputs, listed, &writes.join(&between))
            .replace("[REDACTED_INPUT]", "•••")
            .replace("[REDACTED_SECRET]", "•••");
        let kept: Vec<&str> = stored.split("--\n").collect();
        assert_eq!(kept.len(), cuts.len(), "{inputs:?}: {stored}");
        for ((writes, expected), kept) in cuts.iter().zip(kept) {
            if kept != *expected {
                let writes: Vec<_> = writes
                    .iter()
                    .map(|piece| piece.escape_ascii().to_string())
                    .collect();
                wrong.push(
                    format!("inputs {inputs:?}, writes {writes:?}: {kept:?}, not {expected:?}")
                        .replace(&"x".repeat(100), ""),
                );
            }
        }
    }
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}

// A word of the mention is private too: it begins a listed text, or it is an input.
#[test]
fn core_log_is_withheld_whole_at_a_private_key_mention_that_a_mask_would_cover() {
    let test = "core_log_is_withheld_whole_at_a_private_key_mention_that_a_mask_would_cover";
    if !in_own_process(test, &["AB"]) {
        return;
    }
    let whole: &[&[u8]] = &[b"an earlier line\n", b"a private key\n", b"a later line\n"];
    let cut: &[&[u8]] = &[b"an earlier line\n", b"a private ", b"key\na later line\n"];
    // Another text of the line is masked beside the mention.
    let beside: &[&[u8]] = &[
        b"an earlier line\n",
        b"Robin has a private key\n",
        b"a later line\n",
    ];
    for (inputs, writes) in [
        (&[] as &[&str], whole),
        (&["key"], cut),
        (&["Robin"], beside),
    ] {
        assert_eq!(
            saved_core_log(inputs, &["Key West"], writes),
            format!("{}\n", qaren::redact::PRIVATE_KEY_WITHHELD)
        );
    }
}

#[test]
fn a_malformed_runner_driver_announcement_is_a_protocol_violation() {
    for payload in [
        r#"{"kind":"runner_driver","pid":1}"#,
        r#"{"kind":"runner_driver","pid":"4242"}"#,
        r#"{"kind":"runner_driver","pid":4242,"pgid":4242}"#,
        r#"{"kind":"metro","pid":4242}"#,
    ] {
        let repo = common::temp_repo();
        let rows = [row(1, 1, "pass")];
        let stdout = format!(
            "{}\n{}\n",
            envelope(2, "resource", payload),
            envelope(3, "result", &pass_ledger(&rows))
        );
        let mut mock = MockRunner::new();
        mock.expect_spawn_piped("walk.js", 9000, &stdout, Some(0));
        let child = core::spawn(&mut mock, &spec(), &repo.join("core.log"), &request()).unwrap();
        let mut recorded = Vec::new();
        let outcome = core::wait(&mut mock, child, budgets(), &mut |_, pid| {
            recorded.push(pid)
        });
        assert_ne!(outcome.verdict, Verdict::Pass, "{payload}");
        assert!(recorded.is_empty());
    }
}

#[test]
fn the_first_step_start_is_retained_without_becoming_a_ledger_row() {
    let repo = common::temp_repo();
    let rows = [row(1, 1, "pass")];
    let stdout = format!(
        "{}\n{}\n{}\n{}\n",
        envelope(
            2,
            "start",
            r#"{"operationId":1,"line":1,"kind":"step","t":50}"#
        ),
        envelope(
            3,
            "start",
            r#"{"operationId":1,"line":1,"kind":"step","t":80}"#
        ),
        envelope(4, "row", &rows[0]),
        envelope(5, "result", &pass_ledger(&rows))
    );
    let mut mock = MockRunner::new();
    mock.expect_spawn_piped("walk.js", 9000, &stdout, Some(0));
    let outcome = run_child(&mut mock, &repo.join("core.log"));
    assert_eq!(outcome.verdict, Verdict::Pass);
    assert_eq!(outcome.ledger.steps.len(), 1);
    assert_eq!(outcome.first_step_start_ms, Some(50));
}

// Intent: while a plan line waits for a person, the run tells them what to do, once, even with progress off,
// and rings a terminal they may have stepped away from.
#[test]
fn a_person_step_is_announced_once_on_stderr_and_in_the_event_stream() {
    const CUE: &str = "▸ line 3 · your turn: open the Orders tab for ••• (up to 90 s)";
    for (progress, terminal, bell) in [
        ("off", false, false),
        ("plain", false, false),
        ("off", true, true),
        ("plain", true, true),
        ("", true, true),
    ] {
        let dir = common::temp_dir("person-cue");
        let mut worker = std::process::Command::new(std::env::current_exe().unwrap());
        worker
            .args(["--exact", "person_cue_worker", "--nocapture"])
            .env("QAREN_PERSON_CUE_DIR", &dir)
            .env("QAREN_PROGRESS", progress);
        let shown = if terminal {
            stderr_on_a_terminal(worker)
        } else {
            let output = worker.output().unwrap();
            assert!(output.status.success());
            String::from_utf8(output.stderr).unwrap()
        };
        let case = format!("{progress:?} terminal={terminal}: {shown:?}");
        assert_eq!(shown.matches("your turn").count(), 1, "{case}");
        assert!(shown.contains(CUE), "{case}");
        assert_eq!(shown.contains('\u{7}'), bell, "{case}");

        let events = std::fs::read_to_string(dir.join("events.jsonl")).unwrap();
        let cues: Vec<(u64, serde_json::Value)> = events
            .lines()
            .map(|line| serde_json::from_str::<serde_json::Value>(line).unwrap())
            .filter(|event| event["event"] == "step")
            .map(|event| {
                let payload = &event["payload"];
                (payload["line"].as_u64().unwrap(), payload["cue"].clone())
            })
            .collect();
        let asked = serde_json::json!({"words": "open the Orders tab for •••", "limitMs": 90_000});
        assert_eq!(
            cues,
            [(3, asked.clone()), (3, asked), (4, serde_json::Value::Null)]
        );
        std::fs::remove_dir_all(dir).unwrap();
    }
}

fn stderr_on_a_terminal(mut worker: std::process::Command) -> String {
    use std::io::Read;
    use std::os::fd::FromRawFd;
    let (mut master, mut slave) = (0, 0);
    let (mut main, terminal) = unsafe {
        assert_eq!(
            libc::openpty(
                &mut master,
                &mut slave,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
            ),
            0
        );
        (
            std::fs::File::from_raw_fd(master),
            std::fs::File::from_raw_fd(slave),
        )
    };
    let mut child = worker
        .stdout(std::process::Stdio::null())
        .stderr(terminal)
        .spawn()
        .unwrap();
    // The command keeps its own copy of the terminal; the read below ends only once every copy closes.
    drop(worker);
    let mut shown = Vec::new();
    let mut chunk = [0; 4096];
    // Linux answers EIO, not end of file, when the last writer closes.
    while let Ok(read) = main.read(&mut chunk) {
        if read == 0 {
            break;
        }
        shown.extend_from_slice(&chunk[..read]);
    }
    assert!(child.wait().unwrap().success());
    String::from_utf8(shown).unwrap()
}

#[test]
fn person_cue_worker() {
    let Some(dir) = std::env::var_os("QAREN_PERSON_CUE_DIR").map(PathBuf::from) else {
        return;
    };
    let mut request = request();
    request.prepared = serde_json::json!({"hash": "test", "blocks": [{"items": [
        {"kind": "wait", "line": 3, "timeoutMs": 90_000,
         "person": "open the Orders tab\u{1b}\u{7} for •••"},
        {"kind": "wait", "line": 4, "timeoutMs": 8_000},
    ]}]});
    let start = |seq, operation, line| {
        envelope(
            seq,
            "start",
            &format!(r#"{{"operationId":{operation},"line":{line},"kind":"step","t":50}}"#),
        )
    };
    let rows = [row(3, 1, "pass")];
    let stdout = format!(
        "{}\n{}\n{}\n{}\n{}\n",
        start(2, 1, 3),
        start(3, 1, 3),
        start(4, 2, 4),
        envelope(5, "row", &rows[0]),
        envelope(6, "result", &pass_ledger(&rows))
    );
    qaren::progress::enable();
    qaren::events::init();
    qaren::events::attach(&dir.join("events.jsonl"));
    let mut mock = MockRunner::new();
    mock.expect_spawn_piped("walk.js", 9000, &stdout, Some(0));
    let child = core::spawn(&mut mock, &spec(), &dir.join("core.log"), &request).unwrap();
    let outcome = core::wait(&mut mock, child, budgets(), &mut |_, _| {});
    qaren::progress::close();
    qaren::events::finish();
    assert_eq!(outcome.verdict, Verdict::Pass);
}

#[test]
fn a_step_start_carrying_anything_but_its_identity_is_a_protocol_violation() {
    for payload in [
        r#"{"operationId":1,"line":1,"kind":"step","t":50,"text":"Type \"secret\""}"#,
        r#"{"operationId":0,"line":1,"kind":"step","t":50}"#,
        r#"{"operationId":1,"line":0,"kind":"step","t":50}"#,
        r#"{"operationId":1,"line":1,"kind":"action","t":50}"#,
    ] {
        let repo = common::temp_repo();
        let rows = [row(1, 1, "pass")];
        let stdout = format!(
            "{}\n{}\n{}\n",
            envelope(2, "start", payload),
            envelope(3, "row", &rows[0]),
            envelope(4, "result", &pass_ledger(&rows))
        );
        let mut mock = MockRunner::new();
        mock.expect_spawn_piped("walk.js", 9000, &stdout, Some(0));
        let outcome = run_child(&mut mock, &repo.join("core.log"));
        assert_eq!(outcome.verdict, Verdict::Fail, "{payload}");
        assert!(
            outcome.failure.unwrap().detail.contains("not a step start"),
            "{payload}"
        );
    }
}

#[test]
fn a_runner_driver_is_recorded_only_as_this_simulator_s_own_group_leader() {
    let command = "/usr/bin/xcodebuild test-without-building -project R.xcodeproj -destination platform=iOS Simulator,id=AAAA-1111";
    let real = "xcodebuild test-without-building -project /p/QarenIosRunner/QarenIosRunner.xcodeproj -scheme QarenIosRunner -destination platform=iOS Simulator,id=2E24DCF0-C991-4EB0-80CC-CCFEB9042A73 -derivedDataPath /p/build/DerivedData -only-testing:QarenIosRunnerUITests/QarenIosRunnerTests/testCommand";
    assert!(qaren::redact::OutputText::from_output(real)
        .as_str()
        .contains("2E24DCF0-C991-4EB0-80CC-CCFEB9042A73"));
    let mut mock = MockRunner::new();
    mock.expect_run("ps -o pgid= -p 4242", CmdOutput::success("4242"));
    mock.expect_run(
        "ps -p 4242 -o lstart=",
        CmdOutput::success("Wed Aug 12 16:01:00 2026"),
    );
    mock.expect_run("ps -p 4242 -o command=", CmdOutput::success(real));
    assert!(
        qaren::run::runner_driver(&mut mock, 4242, "2E24DCF0-C991-4EB0-80CC-CCFEB9042A73")
            .is_some()
    );
    for (pgid, cmd, recorded) in [
        ("4242", command, true),
        ("9000", command, false),
        (
            "4242",
            "/usr/bin/xcodebuild build-for-testing id=AAAA-1111",
            false,
        ),
        (
            "4242",
            "/usr/bin/xcodebuild test-without-building id=BBBB-2222",
            false,
        ),
    ] {
        let mut mock = MockRunner::new();
        mock.expect_run("ps -o pgid= -p 4242", CmdOutput::success(pgid));
        if pgid == "4242" {
            mock.expect_run(
                "ps -p 4242 -o lstart=",
                CmdOutput::success("Wed Aug 12 16:01:00 2026"),
            );
            mock.expect_run("ps -p 4242 -o command=", CmdOutput::success(cmd));
        }
        let driver = qaren::run::runner_driver(&mut mock, 4242, "AAAA-1111");
        assert_eq!(driver.is_some(), recorded, "{pgid} {cmd}");
        if let Some(driver) = driver {
            assert_eq!(driver.pgid, 4242);
            assert_eq!(driver.identity.pid, 4242);
        }
        assert_eq!(mock.remaining(), 0);
    }
}

#[test]
fn the_android_core_is_pinned_to_the_borrowed_serial_server_and_platform_tools() {
    let env = core::AndroidEnv {
        serial: "emulator-5554".to_string(),
        server_port: 5147,
        platform_tools: PathBuf::from("/sdk/platform-tools"),
    };
    let android = core::spawn_spec(
        Path::new("/usr/local/bin/node"),
        Path::new("/runtime"),
        Path::new("/tmp/app"),
        &request().lease,
        Some(&env),
    );
    let get = |key: &str| {
        android
            .env
            .iter()
            .find(|(k, _)| k == key)
            .map(|(_, v)| v.as_str())
            .unwrap_or_else(|| panic!("{key} unset"))
    };
    assert_eq!(get("ANDROID_SERIAL"), "emulator-5554");
    assert_eq!(get("ADB_SERVER_SOCKET"), "tcp:127.0.0.1:5147");
    assert!(
        get("PATH").starts_with("/sdk/platform-tools:"),
        "{}",
        get("PATH")
    );
    // Without a borrowed Android device the lease is the only variable the CLI sets; the Metro port
    // reaches the core in the request line.
    let plain: Vec<String> = spec().env.into_iter().map(|(key, _)| key).collect();
    assert_eq!(plain, ["QAREN_DEVICE_LEASE"]);
}

#[test]
fn admission_facts_reach_private_diagnostics_only_as_allowlisted_admission_points() {
    use qaren::redact::{with_input_scope, InputValues};
    use serde_json::json;
    use std::ffi::OsString;
    use std::sync::Arc;
    let repo = common::temp_repo();
    let secret = "private-synthetic-value";
    let inputs = Arc::new(InputValues::from_entries([(
        OsString::from("QAREN_INPUT_PASSWORD"),
        OsString::from(secret),
    )]));
    with_input_scope(inputs, || {
        let cancelled = json!({
            "kind": "metric", "stage": "admission", "edge": "point", "outcome": "failed",
            "at": 611000, "admission": "cancelled", "attempt": 20, "lastStarted": "attach",
            "lastCompleted": "retry_wait", "attachStage": "wait_targets",
            "inner": "target_readiness_timeout", "relaunches": 0, "relaunchFailed": false,
            "liveness": "alive", "bundleRequest": "received", "elapsedMs": 610000, "remainingMs": 589000, "budgetMs": 1199000
        });
        let mut retry = cancelled.clone();
        retry["outcome"] = json!("unknown");
        retry["admission"] = json!("retry");
        retry["lastStarted"] = json!("foreign_driver");
        retry["lastCompleted"] = json!("foreign_driver");
        retry["liveness"] = json!("probe_failed");
        retry["relaunches"] = json!(1);
        retry["relaunchFailed"] = json!(true);
        retry.as_object_mut().unwrap().remove("attachStage");
        let mut refused = cancelled.clone();
        refused["admission"] = json!("refused");
        refused["inner"] = json!("dev_runtime_unproven");
        refused["bundleBuilt"] = json!("failed");
        refused["foreignPages"] = json!(2);
        refused["sameNameDevices"] = json!(1);
        let expected = vec![retry, cancelled.clone(), refused];
        let mut payloads = expected.clone();
        for (key, value) in [
            ("admission", json!(secret)),
            ("lastStarted", json!(secret)),
            ("lastCompleted", json!(secret)),
            ("attachStage", json!(secret)),
            ("inner", json!(secret)),
            ("liveness", json!(secret)),
            ("bundleRequest", json!(secret)),
            ("bundleBuilt", json!(secret)),
            ("foreignPages", json!(1.5)),
            ("sameNameDevices", json!(-1)),
            ("relaunchFailed", json!(secret)),
            ("relaunchFailed", json!(1)),
            ("attempt", json!(secret)),
            ("elapsedMs", json!(-1)),
            ("stage", json!("capture")),
            ("edge", json!("end")),
            ("inference", json!({"targets": []})),
        ] {
            let mut invalid = cancelled.clone();
            invalid[key] = value;
            payloads.push(invalid);
        }
        let mut stdout = String::new();
        for (i, value) in payloads.iter().enumerate() {
            stdout.push_str(&envelope(i as u64 + 2, "diagnostic", &value.to_string()));
            stdout.push('\n');
        }
        stdout.push_str(&envelope(
            payloads.len() as u64 + 2,
            "result",
            &pass_ledger(&[]),
        ));
        stdout.push('\n');
        let mut mock = MockRunner::new();
        mock.expect_spawn_piped("walk.js", 9000, &stdout, Some(0));
        let result = run_child(&mut mock, &repo.join("core.log"));
        assert_eq!(result.verdict, Verdict::Pass);
        let stored = std::fs::read_to_string(repo.join("core-diagnostics.jsonl")).unwrap();
        assert!(!stored.contains(secret));
        let got: Vec<serde_json::Value> = stored
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(got, expected);
    });
}

#[test]
fn refusal_ledger_preserves_a_declaration_and_rejects_an_unknown_outcome() {
    for (row_outcome, accepted) in [("declared", true), ("maybe", false)] {
        let repo = common::temp_repo();
        let step: serde_json::Value = serde_json::from_str(&row(2, 1, row_outcome)).unwrap();
        let refusal = serde_json::json!({
            "verdict": "REFUSED", "code": "JEV_AUTH_FAILED", "message": "refused", "steps": [step]
        });
        let mut mock = MockRunner::new();
        mock.expect_spawn_piped(
            "walk.js",
            9000,
            &format!("{}\n", envelope(2, "result", &refusal.to_string())),
            Some(4),
        );
        let outcome = run_child(&mut mock, &repo.join("core.log"));
        if accepted {
            assert!(matches!(outcome.verdict, Verdict::Refused { .. }));
            assert_eq!(outcome.exit, Some(4));
            assert_eq!(outcome.ledger.steps[0].outcome, "declared");
        } else {
            assert_eq!(outcome.verdict, Verdict::Fail);
            let failure = outcome.failure.unwrap();
            assert_eq!(failure.code, FailureCode::CoreResultMissing);
            assert!(failure.detail.contains("invalid ledger steps"));
        }
    }
}

#[test]
fn exact_selection_refusal_classes_survive_private_diagnostics() {
    use qaren::redact::{with_input_scope, InputValues};
    use serde_json::json;
    use std::ffi::OsString;
    use std::sync::Arc;
    let repo = common::temp_repo();
    let inputs = Arc::new(InputValues::from_entries([(
        OsString::from("QAREN_INPUT_PASSWORD"),
        OsString::from("private-synthetic-value"),
    )]));
    let expected: Vec<serde_json::Value> = [
        "target_selection_device_not_found",
        "target_selection_device_ambiguous",
        "target_selection_bundle_not_found",
    ]
    .iter()
    .map(|inner| {
        json!({
            "kind": "metric", "stage": "admission", "edge": "point", "outcome": "failed",
            "at": 1000, "admission": "refused", "attempt": 1, "lastStarted": "attach",
            "lastCompleted": "none", "attachStage": "connect_exact", "inner": inner,
            "relaunches": 0, "relaunchFailed": false, "liveness": "not_probed",
            "elapsedMs": 900, "remainingMs": 100, "budgetMs": 1000
        })
    })
    .collect();
    let mut stdout = String::new();
    for (i, value) in expected.iter().enumerate() {
        stdout.push_str(&envelope(i as u64 + 2, "diagnostic", &value.to_string()));
        stdout.push('\n');
    }
    stdout.push_str(&envelope(
        expected.len() as u64 + 2,
        "result",
        &pass_ledger(&[]),
    ));
    stdout.push('\n');
    with_input_scope(inputs, || {
        let mut mock = MockRunner::new();
        mock.expect_spawn_piped("walk.js", 9000, &stdout, Some(0));
        let result = run_child(&mut mock, &repo.join("core.log"));
        assert_eq!(result.verdict, Verdict::Pass);
        let stored = std::fs::read_to_string(repo.join("core-diagnostics.jsonl")).unwrap();
        let got: Vec<serde_json::Value> = stored
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(got, expected);
    });
}

#[test]
fn screenshot_withholding_metrics_accept_only_closed_words_on_withheld_frames() {
    use qaren::redact::{with_input_scope, InputValues};
    use serde_json::json;
    use std::ffi::OsString;
    use std::sync::Arc;
    let repo = common::temp_repo();
    let inputs = Arc::new(InputValues::from_entries([(
        OsString::from("QAREN_INPUT_PASSWORD"),
        OsString::from("private-synthetic-value"),
    )]));
    with_input_scope(inputs, || {
        let metric = json!({"kind":"metric","stage":"screenshot","edge":"point","outcome":"withheld","at":1,"withheld":"echo","source":"typed"});
        let qualified = json!({"kind":"other","stage":"screenshot","edge":"point","outcome":"withheld","at":1,"withheld":"generic-value"});
        let unread = json!({"kind":"other","stage":"screenshot","edge":"point","outcome":"withheld","at":1,"withheld":"unread-secure"});
        let mut wrong_stage = qualified.clone();
        wrong_stage["stage"] = "capture".into();
        let mut wrong_kind = qualified.clone();
        wrong_kind["kind"] = "private-synthetic-value".into();
        let mut payloads = vec![
            metric.clone(),
            qualified.clone(),
            unread.clone(),
            wrong_stage,
            wrong_kind,
        ];
        for (key, value) in [
            ("stage", "capture"),
            ("outcome", "ok"),
            ("withheld", "private-synthetic-value"),
            ("source", "private-synthetic-value"),
        ] {
            let mut invalid = metric.clone();
            invalid[key] = value.into();
            payloads.push(invalid);
        }
        let mut stdout = String::new();
        for (i, payload) in payloads.iter().enumerate() {
            stdout.push_str(&envelope(i as u64 + 2, "diagnostic", &payload.to_string()));
            stdout.push('\n');
        }
        stdout.push_str(&envelope(
            payloads.len() as u64 + 2,
            "result",
            &pass_ledger(&[]),
        ));
        stdout.push('\n');
        let mut mock = MockRunner::new();
        mock.expect_spawn_piped("walk.js", 9000, &stdout, Some(0));
        assert_eq!(
            run_child(&mut mock, &repo.join("core.log")).verdict,
            Verdict::Pass
        );
        let stored = std::fs::read_to_string(repo.join("core-diagnostics.jsonl")).unwrap();
        let got: Vec<serde_json::Value> = stored
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(got, vec![metric, qualified, unread]);
    });
}

#[test]
fn media_diagnostics_reach_the_private_sink_with_unused_or_absent_inputs() {
    use qaren::exec::RealRunner;
    use qaren::redact::{with_input_scope, InputValues};
    use std::ffi::OsString;
    use std::sync::Arc;
    for unused in [true, false] {
        let entries = if unused {
            vec![(
                OsString::from("QAREN_INPUT_PASSWORD"),
                OsString::from("private-canary"),
            )]
        } else {
            vec![]
        };
        with_input_scope(Arc::new(InputValues::from_entries(entries)), || {
            let repo = common::temp_repo();
            let wire = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                .parent()
                .unwrap()
                .join("qaren-core/dist/qa/wire.js");
            let script = r#"
                const {createWriter} = await import(process.argv[1]);
                const reader = (await import('node:readline')).createInterface({input: process.stdin});
                reader.once('line', input => {
                    const {runId} = JSON.parse(input);
                    if (process.argv[2] === 'unused') process.stderr.write('private-canary\n');
                    const writer = createWriter(line => process.stdout.write(line), runId);
                    for (const scope of ['screenshots', 'video']) writer.diagnostic({kind:'media-withheld', scope, cause:{reason:'secure-field'}, line:1});
                    process.stdout.write(JSON.stringify({v:1, runId, seq:writer.seq+1, type:'result', payload:{verdict:'PASS',path:'walk',blocks:[],steps:[],jev:{calls:0,medianMs:0},llmTurns:0,escapes:0,recoveries:0}})+'\n');
                    reader.close(); process.stdin.destroy();
                });
            "#;
            let mut runner = RealRunner::with_log_executable(env!("CARGO_BIN_EXE_qaren").into());
            let fixture = CmdSpec::new(
                "fixture",
                "node",
                &[
                    "--input-type=module",
                    "-e",
                    script,
                    wire.to_str().unwrap(),
                    if unused { "unused" } else { "absent" },
                ],
                5,
            )
            .env("QAREN_HOME", repo.join("home").to_str().unwrap());
            let log_path = repo.join("core.log");
            let child =
                core::spawn_private(&mut runner, &fixture, &log_path, &request(), None, None, None, &[])
                    .unwrap();
            let result = core::wait(&mut runner, child, budgets(), &mut |_, _| {});
            assert_eq!(result.verdict, Verdict::Pass);
            let stored = std::fs::read_to_string(repo.join("core-diagnostics.jsonl")).unwrap();
            let records: Vec<serde_json::Value> = stored
                .lines()
                .map(|line| serde_json::from_str(line).unwrap())
                .collect();
            assert_eq!(
                records,
                vec![
                    serde_json::json!({"kind":"media-withheld","scope":"screenshots","cause":{"reason":"secure-field"},"line":1}),
                    serde_json::json!({"kind":"media-withheld","scope":"video","cause":{"reason":"secure-field"},"line":1}),
                ]
            );
            let log = std::fs::read_to_string(log_path).unwrap();
            assert!(!log.contains("private-canary"));
            assert_eq!(log.contains("[private output withheld]"), unused);
            assert_eq!(
                log.lines()
                    .filter(|line| line.starts_with("media-withheld "))
                    .count(),
                2
            );
            std::fs::remove_dir_all(repo).unwrap();
        });
    }
}

#[test]
fn native_reread_probe_and_relaunch_timings_reach_the_run_receipt() {
    use qaren::redact::{with_input_scope, InputValues};
    use std::ffi::OsString;
    use std::sync::Arc;
    let verify = || {
        let repo = common::temp_repo();
        let events = [
            serde_json::json!({
                "kind": "metric", "stage": "native-reread", "edge": "point", "outcome": "ok",
                "at": 500
            }),
            serde_json::json!({
                "kind": "metric", "stage": "manifest-probe", "edge": "end", "outcome": "failed",
                "at": 10000, "ms": 10000, "count": 1, "method": "timeout"
            }),
            serde_json::json!({
                "kind": "metric", "stage": "manifest-probe", "edge": "end", "outcome": "ok",
                "at": 12000, "ms": 1000, "count": 2, "method": "unknown"
            }),
            serde_json::json!({
                "kind": "metric", "stage": "dev-client-relaunch", "edge": "end", "outcome": "ok",
                "at": 13000, "ms": 500, "count": 1, "relaunch": "ready"
            }),
        ];
        let mut stdout = String::new();
        for (i, event) in events.iter().enumerate() {
            stdout.push_str(&envelope(i as u64 + 2, "diagnostic", &event.to_string()));
            stdout.push('\n');
        }
        stdout.push_str(&envelope(events.len() as u64 + 2, "result", &pass_ledger(&[])));
        stdout.push('\n');
        let mut mock = MockRunner::new();
        mock.expect_spawn_piped("walk.js", 9000, &stdout, Some(0));
        let result = run_child(&mut mock, &repo.join("core.log"));
        assert_eq!(result.verdict, Verdict::Pass);
        let stored = std::fs::read_to_string(repo.join("core-diagnostics.jsonl")).unwrap();
        let actual: Vec<serde_json::Value> = stored
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(actual, events);
    };
    verify();
    with_input_scope(
        Arc::new(InputValues::from_entries([(
            OsString::from("QAREN_INPUT_PASSWORD"),
            OsString::from("synthetic-password"),
        )])),
        verify,
    );
}

#[test]
fn press_evidence_survives_refusal_normalization_with_closed_fields() {
    let evidence = serde_json::json!({"subreason":"selection_unverified","heldPress":"not_tried_unsafe","outsideTargetChange":true,"captures":2});
    for code in [
        "PRESS_NOT_REGISTERED",
        "NATIVE_CAPTURE_UNAVAILABLE",
        "ITEM_DEADLINE_EXCEEDED",
        "EVIDENCE_EXPIRED",
        "RUN_CANCELLED",
    ] {
        let result = serde_json::json!({"verdict":"REFUSED", "code":code, "message":"Selection could not be verified; no second press was sent.", "pressEvidence":evidence});
        let outcome = run_result(&result, 4);
        assert!(matches!(outcome.verdict, Verdict::Refused { .. }));
        assert_eq!(
            serde_json::to_value(outcome.ledger).unwrap()["pressEvidence"],
            evidence
        );
    }
    let mut cases = vec![serde_json::Value::Null, serde_json::json!({})];
    for (key, value) in [
        ("subreason", serde_json::json!("PRIVATE_CANARY")),
        ("heldPress", serde_json::json!("tried")),
        ("outsideTargetChange", serde_json::json!("PRIVATE_CANARY")),
        ("captures", serde_json::json!(3)),
        ("captures", serde_json::json!(0)),
        ("extra", serde_json::json!("PRIVATE_CANARY")),
    ] {
        let mut invalid = evidence.clone();
        invalid[key] = value;
        cases.push(invalid);
    }
    for invalid in cases {
        let outcome = run_result(
            &serde_json::json!({"verdict":"REFUSED","code":"PRESS_NOT_REGISTERED","pressEvidence":invalid}),
            4,
        );
        assert_eq!(outcome.verdict, Verdict::Fail);
        let failure = outcome.failure.unwrap();
        assert_eq!(failure.code, FailureCode::CoreResultMissing);
        assert!(!failure.detail.contains("PRIVATE_CANARY"));
    }
    assert_eq!(run_result(&serde_json::json!({"verdict":"REFUSED","code":"PRESS_NOT_REGISTERED","pressEvidence":evidence}), 0).verdict, Verdict::Fail);
}

#[test]
fn signal_cancellation_preserves_validated_press_evidence_from_the_child_result() {
    let repo = common::temp_repo();
    let evidence = serde_json::json!({"subreason":"selection_unverified","heldPress":"not_tried_unsafe","outsideTargetChange":false,"captures":2});
    let result =
        serde_json::json!({"verdict":"REFUSED","code":"RUN_CANCELLED","pressEvidence":evidence});
    let mut mock = MockRunner::new();
    mock.expect_spawn_piped_holding(
        "walk.js",
        9000,
        &format!("{}\n", envelope(2, "result", &result.to_string())),
        None,
        HoldStdout::UntilKill,
    );
    mock.cancel_at_ms = Some((mock.monotonic_ms() + 50, "received SIGTERM".into()));
    let outcome = run_child(&mut mock, &repo.join("core.log"));
    assert!(matches!(&outcome.verdict, Verdict::Refused { code, .. } if code == "RUN_CANCELLED"));
    assert_eq!(outcome.failure.unwrap().code, FailureCode::RunCancelled);
    assert_eq!(
        serde_json::to_value(outcome.ledger).unwrap()["pressEvidence"],
        evidence
    );
    assert!(*mock.piped_terminated[0].lock().unwrap());
}

fn dev_admission_facts() -> serde_json::Value {
    serde_json::json!({
        "attempt": 2, "lastStarted": "retry_wait", "lastCompleted": "attach", "inner": "non_dev_bundle",
        "relaunches": 0, "relaunchFailed": false, "liveness": "not_probed",
        "elapsedMs": 120000, "remainingMs": 1080000, "budgetMs": 1200000,
        "attachBudgetMs": 120000, "walkBudgetMs": 1200000,
        "targetsTotal": 1, "devTrue": 0, "devFalse": 1, "devUndefined": 0, "devUnknown": 0
    })
}

#[test]
fn development_target_refusal_preserves_structured_facts() {
    let repo = common::temp_repo();
    let facts = dev_admission_facts();
    let result = serde_json::json!({"verdict":"REFUSED", "code":"DEV_TARGET_MISSING", "message":"development bundle required", "lease":request().lease, "admission":facts});
    let mut mock = MockRunner::new();
    mock.expect_spawn_piped(
        "walk.js",
        9000,
        &(envelope(2, "result", &result.to_string()) + "\n"),
        Some(4),
    );
    let outcome = run_child(&mut mock, &repo.join("core.log"));
    assert!(
        matches!(outcome.verdict, Verdict::Refused { ref code, .. } if code == "DEV_TARGET_MISSING")
    );
    assert_eq!(
        serde_json::to_value(outcome.ledger).unwrap()["admission"],
        facts
    );
}

#[test]
fn malformed_development_target_facts_fail_closed() {
    for (key, value) in [
        ("devFalse", serde_json::json!(-1)),
        ("devTrue", serde_json::json!(1)),
        ("targetsTotal", serde_json::json!(0)),
        ("inner", serde_json::json!("private-canary")),
        ("targetId", serde_json::json!("private-canary")),
        ("elapsedMs", serde_json::json!(0.5)),
    ] {
        let repo = common::temp_repo();
        let mut facts = dev_admission_facts();
        facts[key] = value;
        let result = serde_json::json!({"verdict":"REFUSED", "code":"DEV_TARGET_MISSING", "message":"development bundle required", "lease":request().lease, "admission":facts});
        let mut mock = MockRunner::new();
        mock.expect_spawn_piped(
            "walk.js",
            9000,
            &(envelope(2, "result", &result.to_string()) + "\n"),
            Some(4),
        );
        let outcome = run_child(&mut mock, &repo.join("core.log"));
        assert_eq!(outcome.verdict, Verdict::Fail, "{key}");
        assert_eq!(
            outcome.failure.unwrap().code,
            FailureCode::CoreResultMissing
        );
    }
}

#[test]
fn continuous_diagnostics_before_any_row_cannot_extend_the_total_watchdog() {
    use qaren::exec::{CmdSpec, RealRunner};
    let repo = common::temp_repo();
    let script = r#"
      const reader = require('node:readline').createInterface({input: process.stdin});
      reader.once('line', input => {
        const {runId} = JSON.parse(input);
        let seq = 1;
        const diagnostic = () => JSON.stringify({v:1,runId,seq:++seq,type:'diagnostic',payload:{kind:'metric',stage:'admission',edge:'point',outcome:'unknown',at:seq,admission:'retry',walkBudgetMs:1000,attachBudgetMs:120000}}) + '\n';
        // Observe diagnostic traffic even if the host coalesces timer ticks.
        process.stdout.write(Array.from({length: 11}, diagnostic).join(''));
        setInterval(() => process.stdout.write(diagnostic()), 10);
      });
    "#;
    let inputs = std::sync::Arc::new(qaren::redact::InputValues::from_entries([(
        std::ffi::OsString::from("QAREN_INPUT_UNUSED"),
        std::ffi::OsString::from("synthetic-unused-input"),
    )]));
    qaren::redact::with_input_scope(inputs, || {
        let mut runner = RealRunner::with_log_executable(env!("CARGO_BIN_EXE_qaren").into());
        let spec = CmdSpec::new("diagnostic-fixture", "node", &["-e", script], 10);
        let child = core::spawn(&mut runner, &spec, &repo.join("core.log"), &request()).unwrap();
        let started = std::time::Instant::now();
        let outcome = core::wait(
            &mut runner,
            child,
            Budgets {
                walk_seconds: 1,
                step_seconds: 10,
            },
            &mut |_, _| {},
        );
        assert!(started.elapsed() < std::time::Duration::from_secs(7));
        assert!(outcome.ledger.steps.is_empty());
        assert!(
            matches!(outcome.verdict, Verdict::Refused { ref code, .. } if code == "CDP_NOT_CONNECTED")
        );
        let failure = outcome.failure.unwrap();
        assert_eq!(failure.next_action.as_str(), "inspect_admission_budget");
        assert!(!outcome.group_survived);
        let stored = std::fs::read_to_string(repo.join("core-diagnostics.jsonl")).unwrap();
        assert!(stored.lines().count() > 10);
    });
}

#[test]
fn malformed_unknown_development_facts_never_echo_raw_decoder_values() {
    let repo = common::temp_repo();
    let mut facts = dev_admission_facts();
    facts["inner"] = "no_dev_target_unknown".into();
    facts["elapsedMs"] = "private-admission-canary".into();
    let result = serde_json::json!({"verdict":"REFUSED", "code":"CDP_NOT_CONNECTED", "message":"development state unknown", "admission":facts});
    let mut mock = MockRunner::new();
    mock.expect_spawn_piped(
        "walk.js",
        9000,
        &(envelope(2, "result", &result.to_string()) + "\n"),
        Some(4),
    );
    let outcome = run_child(&mut mock, &repo.join("core.log"));
    assert_eq!(outcome.verdict, Verdict::Fail);
    let failure = outcome.failure.unwrap();
    assert_eq!(failure.code, FailureCode::CoreResultMissing);
    assert!(!failure.detail.contains("private-admission-canary"));
}

// AI-468: the reclaim of a leased simulator. A runner app inside it is asked to stop, then to be removed; a host
// session, a driver found after both, or anything QaReN cannot prove refuses with the driver check's code.
mod reclaim_rows {
    use super::*;
    use qaren::reclaim::{self, ReclaimBudget, ReclaimScope, Stage};

    pub const SIM: &str = "1DC408C4-51DA-4C4F-ACA1-39881C916FDD";
    pub const STANDIN: &str = "dev.qaren.ai468.standin.xctrunner";

    pub fn answer(status: &str, evidence: Option<serde_json::Value>) -> CmdOutput {
        let mut answer = serde_json::json!({"v": 1, "platform": "ios", "deviceId": SIM, "check": "driver", "status": status});
        if let Some(evidence) = evidence {
            answer["evidence"] = evidence;
        }
        CmdOutput {
            exit_code: Some(if status == "clear" { 0 } else { 4 }),
            stdout: answer.to_string(),
            ..Default::default()
        }
    }

    pub fn clear() -> CmdOutput {
        answer("clear", None)
    }

    // A runner app inside the simulator, as the scanner reports it: its pid, kernel birth and any host session.
    pub fn runner(pid: u32, host: Option<(&str, u32)>) -> CmdOutput {
        let mut evidence = serde_json::json!({
            "reason": "driver_on_selected_device", "pid": pid, "driver": "maestro_ios_runner",
            "birth": {"seconds": 1_700_000_000u64 + u64::from(pid), "micros": 123}
        });
        if let Some((driver, pid)) = host {
            evidence["host"] = serde_json::json!({"pid": pid, "driver": driver});
        }
        answer("busy", Some(evidence))
    }

    pub fn session(pid: u32) -> CmdOutput {
        answer(
            "busy",
            Some(serde_json::json!({"reason": "driver_on_selected_device", "pid": pid, "driver": "xcodebuild_test"})),
        )
    }

    pub fn listing(rows: &[(u32, &str)]) -> CmdOutput {
        let mut out = "PID\tStatus\tLabel\n1\t0\tcom.apple.SpringBoard\n".to_string();
        for (pid, label) in rows {
            out.push_str(&format!("{pid}\t0\t{label}\n"));
        }
        CmdOutput::success(&out)
    }

    pub fn app_job(bundle: &str) -> String {
        format!("UIKitApplication:{bundle}[8a1c][rb-legacy]")
    }

    pub fn identity(pid: u32, seconds: u64, device: &str) -> CmdOutput {
        CmdOutput::success(
            &serde_json::json!({
                "v": 1, "pid": pid, "birth": {"seconds": seconds, "micros": 123},
                "executable": format!("/Users/t/Library/Developer/CoreSimulator/Devices/{device}/data/Containers/Bundle/Application/9D2C/maestro-driver-iosUITests-Runner.app/maestro-driver-iosUITests-Runner")
            })
            .to_string(),
        )
    }

    // The scans of one driver check that finds the same answer three times.
    pub fn stays(mock: &mut MockRunner, found: CmdOutput) {
        for _ in 0..3 {
            mock.expect_run("fresh-install-preflight.js", found.clone());
        }
    }

    // The proof and the stop of the runner app `pid`, all answered as on a real simulator.
    pub fn proven(mock: &mut MockRunner, pid: u32) {
        mock.expect_run(&format!("simctl spawn {SIM} launchctl list"), listing(&[(pid, &app_job(STANDIN))]));
        mock.expect_run(&format!("--internal-process-observation {pid}"), identity(pid, 1_700_000_000 + u64::from(pid), SIM));
    }

    pub fn check(
        mock: &mut MockRunner,
        stage: Stage,
        budget: &mut ReclaimBudget,
        held: &mut u32,
        lease: bool,
    ) -> Result<Vec<(String, String)>, qaren::reclaim::Refusal> {
        let scope = ReclaimScope {
            node: Path::new("/node"),
            runtime_dir: Path::new("/runtime"),
            worktree: Path::new("/app"),
            udid: SIM,
            app_id: "com.rndevagent.testapp",
        };
        reclaim::check_and_reclaim(mock, stage, &scope, budget, &mut || {
            *held += 1;
            lease
        })
    }

    pub fn labels(mock: &MockRunner) -> Vec<&str> {
        mock.calls.iter().map(|c| c.label.as_str()).collect()
    }

    pub fn note<'a>(notes: &'a [(String, String)], key: &str) -> Option<&'a str> {
        notes.iter().find(|(k, _)| k == key).map(|(_, v)| v.as_str())
    }

    // Nothing private leaves: neither the runner's bundle nor its path.
    pub fn private_free(text: &str) {
        for private in [STANDIN, "standin", "CoreSimulator", "9D2C", "maestro-driver-iosUITests-Runner.app"] {
            assert!(!text.contains(private), "{private} in {text}");
        }
    }

    pub const WAIT: &str = "wait for the other automation session on this device to finish, then run the same command again; QaReN did not stop it and did not restart the device";
}

#[test]
fn reclaim_stops_a_runner_app_that_stays_and_goes_on_once_it_is_gone() {
    use qaren::reclaim::{ReclaimBudget, Stage};
    use reclaim_rows::*;
    for (stage, key, label, host, host_fields) in [
        (Stage::Preflight, "driver_preflight", "driver-preflight", None, "host_session=none"),
        (
            Stage::Preflight,
            "driver_preflight",
            "driver-preflight",
            Some(("xcodebuild_test", 4100)),
            "host_session=xcodebuild_test; host_session_pid=4100",
        ),
        (Stage::Attach, "driver_attach", "driver-attach-check", None, "host_session=none"),
    ] {
        let mut mock = MockRunner::new();
        let started = mock.now_epoch_ms();
        stays(&mut mock, runner(4242, host));
        proven(&mut mock, 4242);
        mock.expect_run(&format!("simctl terminate {SIM} {STANDIN}"), CmdOutput::success(""));
        mock.expect_run("fresh-install-preflight.js", clear());
        let (mut budget, mut held) = (ReclaimBudget::default(), 0);
        let notes = check(&mut mock, stage, &mut budget, &mut held, true).unwrap();
        assert_eq!(mock.remaining(), 0, "{key}");
        assert_eq!(
            labels(&mock),
            [label, label, label, "simctl-launchctl", "driver-identity", "simctl-terminate", label],
            "{key}"
        );
        // The launchctl read and the stop name only this simulator; the stop names the proven runner app.
        assert_eq!(mock.calls[3].args, ["simctl", "spawn", SIM, "launchctl", "list"]);
        assert_eq!(mock.calls[5].args, ["simctl", "terminate", SIM, STANDIN]);
        assert_eq!(mock.calls[4].args[1..], ["4242".to_string()]);
        assert_eq!(held, 1, "the lease is proven once, right before the action");
        // Two pauses of the first check, then the settle before the scan that proves the app gone.
        assert_eq!(mock.now_epoch_ms() - started, 4_000 + qaren::reclaim::RECLAIM_SETTLE_MS);
        // A driver was found and a later complete scan found none.
        assert_eq!(note(&notes, key), Some("clear_after_recheck"));
        assert_eq!(
            note(&notes, &format!("{key}_detail")),
            Some(format!("scans=4; elapsed_ms={}; last_answer=clear", mock.now_epoch_ms() - started).as_str())
        );
        assert_eq!(note(&notes, &format!("{key}_reclaim")), Some("reclaimed"));
        assert_eq!(
            note(&notes, &format!("{key}_reclaim_detail")),
            Some(format!("reclaim=terminate; reclaim_results=ok; reclaim_targets=maestro_ios_runner:4242; {host_fields}").as_str())
        );
        assert_eq!(notes.len(), 4);
        private_free(&format!("{notes:?}"));
    }
}

#[test]
fn reclaim_removes_a_runner_app_that_comes_back_and_goes_on() {
    use qaren::reclaim::{ReclaimBudget, Stage};
    use reclaim_rows::*;
    let mut mock = MockRunner::new();
    stays(&mut mock, runner(4242, None));
    proven(&mut mock, 4242);
    mock.expect_run(&format!("simctl terminate {SIM} {STANDIN}"), CmdOutput::success(""));
    // Started again under a new pid: removed.
    stays(&mut mock, runner(4243, None));
    proven(&mut mock, 4243);
    mock.expect_run(&format!("simctl terminate {SIM} {STANDIN}"), CmdOutput::success(""));
    mock.expect_run(&format!("simctl uninstall {SIM} {STANDIN}"), CmdOutput::success(""));
    mock.expect_run("fresh-install-preflight.js", clear());
    let (mut budget, mut held) = (ReclaimBudget::default(), 0);
    let notes = check(&mut mock, Stage::Preflight, &mut budget, &mut held, true).unwrap();
    assert_eq!(mock.remaining(), 0);
    assert_eq!(held, 2);
    assert_eq!(mock.calls.iter().filter(|c| c.label == "simctl-uninstall").count(), 1);
    assert_eq!(note(&notes, "driver_preflight_reclaim"), Some("reclaimed"));
    assert_eq!(
        note(&notes, "driver_preflight_reclaim_detail"),
        Some("reclaim=terminate,uninstall; reclaim_results=ok,ok; reclaim_targets=maestro_ios_runner:4242,maestro_ios_runner:4243; host_session=none")
    );
    assert!(note(&notes, "driver_preflight_detail").unwrap().starts_with("scans=7; "));
}

#[test]
fn reclaim_refuses_a_runner_app_found_again_after_both_rungs_across_the_run() {
    use qaren::reclaim::{ReclaimBudget, Stage};
    use reclaim_rows::*;
    let both = "wait for the other automation session on this device to finish, then run the same command again; QaReN asked the simulator to stop the runner app it found there and then to remove it, and a UI driver was found again; QaReN did not stop any host process and did not restart or erase the device";
    // Within one check.
    let mut mock = MockRunner::new();
    stays(&mut mock, runner(4242, None));
    proven(&mut mock, 4242);
    mock.expect_run("simctl terminate", CmdOutput::success(""));
    stays(&mut mock, runner(4243, None));
    proven(&mut mock, 4243);
    mock.expect_run("simctl terminate", CmdOutput::success(""));
    mock.expect_run("simctl uninstall", CmdOutput::failed(1, "fixture"));
    stays(&mut mock, runner(4244, Some(("maestro_cli", 4101))));
    // A fourth answer, or a third action, is never asked for.
    mock.expect_run("fresh-install-preflight.js", clear());
    let (mut budget, mut held) = (ReclaimBudget::default(), 0);
    let refused = check(&mut mock, Stage::Preflight, &mut budget, &mut held, true).unwrap_err();
    let failure = &refused.failure;
    assert_eq!(mock.remaining(), 1);
    assert_eq!(held, 2);
    assert_eq!(
        (failure.phase.as_str(), failure.code, failure.subreason.as_deref()),
        ("preflight", FailureCode::DeviceBusy, Some("foreign-driver"))
    );
    assert!(
        failure.detail.starts_with("a Maestro iOS UI-test runner (host process 4244) was found on the selected device before dependencies and no later scan proved it gone; driver=maestro_ios_runner; driver_pid=4244; scans=9; driver_scans=9; last_answer=driver; observed_ms="),
        "{}",
        failure.detail
    );
    assert!(
        failure.detail.ends_with("; host_session=maestro_cli; host_session_pid=4101; reclaim=terminate,uninstall; reclaim_results=ok,failed; reclaim_targets=maestro_ios_runner:4242,maestro_ios_runner:4243; reclaim_reason=came_back"),
        "{}",
        failure.detail
    );
    assert_eq!(failure.next_action.as_str(), both);
    let recovery = failure.build_recovery().unwrap();
    assert_eq!(recovery.action, qaren::failure::RecoveryAction::WaitForOwner);
    assert_eq!(recovery.next_rung, Some(0));
    assert!(!recovery.destroys_state && !recovery.requires_user_ok);
    private_free(&format!("{} {}", failure.detail, failure.next_action));
    // The refusal keeps the record of what the run did.
    assert_eq!(note(&refused.notes, "driver_preflight_reclaim"), Some("refused"));
    assert_eq!(
        note(&refused.notes, "driver_preflight_reclaim_detail"),
        Some("reclaim=terminate,uninstall; reclaim_results=ok,failed; reclaim_targets=maestro_ios_runner:4242,maestro_ios_runner:4243; host_session=none")
    );
    private_free(&format!("{:?}", refused.notes));

    // Across the run: stopped before dependencies, back before the walk, removed, back again: refused there.
    let mut mock = MockRunner::new();
    let (mut budget, mut held) = (ReclaimBudget::default(), 0);
    stays(&mut mock, runner(4242, None));
    proven(&mut mock, 4242);
    mock.expect_run("simctl terminate", CmdOutput::success(""));
    mock.expect_run("fresh-install-preflight.js", clear());
    check(&mut mock, Stage::Preflight, &mut budget, &mut held, true).unwrap();
    stays(&mut mock, runner(4250, None));
    proven(&mut mock, 4250);
    mock.expect_run("simctl terminate", CmdOutput::success(""));
    mock.expect_run("simctl uninstall", CmdOutput::success(""));
    stays(&mut mock, runner(4251, None));
    let refused = check(&mut mock, Stage::Attach, &mut budget, &mut held, true).unwrap_err();
    let failure = &refused.failure;
    assert_eq!(note(&refused.notes, "driver_attach_reclaim"), Some("refused"));
    assert_eq!(mock.remaining(), 0);
    assert_eq!(failure.phase, "attach");
    assert!(failure.detail.starts_with("a Maestro iOS UI-test runner (host process 4251) was found on the selected device before the walk and no later scan proved it gone; driver=maestro_ios_runner; driver_pid=4251; scans=6; driver_scans=6; "), "{}", failure.detail);
    assert!(failure.detail.ends_with("; host_session=none; reclaim=terminate,uninstall; reclaim_results=ok,ok; reclaim_targets=maestro_ios_runner:4242,maestro_ios_runner:4250; reclaim_reason=came_back"), "{}", failure.detail);
    assert_eq!(failure.next_action.as_str(), both);
    assert_eq!(mock.calls.iter().filter(|c| c.label == "driver-attach-check").count(), 6);
}

#[test]
fn reclaim_never_stops_a_host_session_and_names_it() {
    use qaren::reclaim::{ReclaimBudget, Stage};
    use reclaim_rows::*;
    let mut mock = MockRunner::new();
    stays(&mut mock, session(4100));
    let (mut budget, mut held) = (ReclaimBudget::default(), 0);
    let refused = check(&mut mock, Stage::Preflight, &mut budget, &mut held, true).unwrap_err();
    assert!(refused.notes.is_empty(), "nothing was done, so there is no reclaim note");
    let failure = refused.failure;
    assert_eq!(labels(&mock), ["driver-preflight"; 3]);
    assert_eq!(held, 0);
    assert_eq!(
        failure.detail,
        "an xcodebuild test session (host process 4100) was found on the selected device before dependencies and no later scan proved it gone; driver=xcodebuild_test; driver_pid=4100; scans=3; driver_scans=3; last_answer=driver; observed_ms=4000; reclaim=none; reclaim_reason=host_session"
    );
    assert_eq!(failure.next_action.as_str(), WAIT);

    // After QaReN stopped the runner app, its host session is still there: refused, and the advice says so.
    let mut mock = MockRunner::new();
    stays(&mut mock, runner(4242, Some(("xcodebuild_test", 4100))));
    proven(&mut mock, 4242);
    mock.expect_run("simctl terminate", CmdOutput::success(""));
    stays(&mut mock, session(4100));
    let (mut budget, mut held) = (ReclaimBudget::default(), 0);
    let failure = check(&mut mock, Stage::Preflight, &mut budget, &mut held, true).unwrap_err().failure;
    assert_eq!(mock.remaining(), 0);
    assert!(!labels(&mock).contains(&"simctl-uninstall"));
    assert!(failure.detail.ends_with("; driver=xcodebuild_test; driver_pid=4100; scans=6; driver_scans=6; last_answer=driver; observed_ms=13000; reclaim=terminate; reclaim_results=ok; reclaim_targets=maestro_ios_runner:4242; reclaim_reason=host_session"), "{}", failure.detail);
    assert_eq!(
        failure.next_action.as_str(),
        "wait for the other automation session on this device to finish, then run the same command again; QaReN asked the simulator to stop the runner app it found there, and a UI driver was found again; QaReN did not stop any host process and did not restart or erase the device"
    );
}

#[test]
fn reclaim_acts_only_on_a_proven_test_runner_app_of_this_simulator() {
    use qaren::reclaim::{ReclaimBudget, ReclaimScope, Stage};
    use reclaim_rows::*;
    let ours = "dev.lykhoyda.rndevagent.fastrunner.uitests.xctrunner";
    let mut no_birth = runner(4242, None);
    no_birth.stdout = no_birth.stdout.replace(",\"birth\":{\"micros\":123,\"seconds\":1700004242}", "").replace("\"birth\":{\"micros\":123,\"seconds\":1700004242},", "");
    assert!(!no_birth.stdout.contains("birth"), "{}", no_birth.stdout);
    let job = |label: String| listing(&[(4242, &label)]);
    // (case, scan answer, launchctl answer, observer answer, lease held, reason, commands after the scans)
    type Case<'a> = (&'a str, CmdOutput, Option<CmdOutput>, Option<CmdOutput>, bool, &'a str);
    let cases: Vec<Case> = vec![
        ("no birth in the answer", no_birth, None, None, true, "identity_unproven"),
        ("launchctl failed", runner(4242, None), Some(CmdOutput::failed(1, "boom")), None, true, "bundle_unproven"),
        ("no row with the pid", runner(4242, None), Some(listing(&[(4300, &app_job(STANDIN))])), None, true, "bundle_unproven"),
        // A launchd job of the simulator that is not an app, even one whose label looks like a runner's bundle.
        ("the pid is not an app", runner(4242, None), Some(job(STANDIN.into())), None, true, "bundle_unproven"),
        (
            "two app jobs with the pid",
            runner(4242, None),
            Some(listing(&[(4242, &app_job(STANDIN)), (4242, &app_job("dev.qaren.other.xctrunner"))])),
            None,
            true,
            "bundle_unproven",
        ),
        ("not a test runner app", runner(4242, None), Some(job(app_job("dev.qaren.standin"))), None, true, "bundle_unproven"),
        ("the app under test", runner(4242, None), Some(job(app_job("com.rndevagent.testapp"))), None, true, "bundle_unproven"),
        ("QaReN's own runner", runner(4242, None), Some(job(app_job(ours))), None, true, "bundle_unproven"),
        (
            "a listing without its header",
            runner(4242, None),
            Some(CmdOutput::success(&format!("1\t0\tcom.apple.SpringBoard\n4242\t0\t{}\n", app_job(STANDIN)))),
            None,
            true,
            "bundle_unproven",
        ),
        (
            "a listing cut before its last newline",
            runner(4242, None),
            Some(CmdOutput::success(listing(&[(4242, &app_job(STANDIN))]).stdout.trim_end())),
            None,
            true,
            "bundle_unproven",
        ),
        (
            "launchctl exits non-zero with a listing",
            runner(4242, None),
            Some(CmdOutput { exit_code: Some(1), ..job(app_job(STANDIN)) }),
            None,
            true,
            "bundle_unproven",
        ),
        ("the observer failed", runner(4242, None), Some(job(app_job(STANDIN))), Some(CmdOutput::failed(1, "")), true, "identity_unproven"),
        (
            "an observer answer over 32 KiB",
            runner(4242, None),
            Some(job(app_job(STANDIN))),
            Some(CmdOutput::success(&identity(4242, 1_700_004_242, SIM).stdout.replacen('{', &format!("{{\"pad\":\"{}\",", "x".repeat(33_000)), 1))),
            true,
            "identity_unproven",
        ),
        ("another birth", runner(4242, None), Some(job(app_job(STANDIN))), Some(identity(4242, 1_700_009_999, SIM)), true, "identity_unproven"),
        ("another pid", runner(4242, None), Some(job(app_job(STANDIN))), Some(identity(4243, 1_700_004_242, SIM)), true, "identity_unproven"),
        ("another simulator", runner(4242, None), Some(job(app_job(STANDIN))), Some(identity(4242, 1_700_004_242, "AAAAAAAA-1111-2222-3333-BBBBBBBBBBBB")), true, "identity_unproven"),
        ("the lease is not proven", runner(4242, None), Some(job(app_job(STANDIN))), Some(identity(4242, 1_700_004_242, SIM)), false, "lease_unproven"),
    ];
    for (case, found, launchctl, observed, lease, reason) in cases {
        let mut mock = MockRunner::new();
        stays(&mut mock, found);
        let expected_calls = 3 + usize::from(launchctl.is_some()) + usize::from(observed.is_some());
        if let Some(launchctl) = launchctl {
            mock.expect_run("launchctl list", launchctl);
        }
        if let Some(observed) = observed {
            mock.expect_run("--internal-process-observation 4242", observed);
        }
        let (mut budget, mut held) = (ReclaimBudget::default(), 0);
        let failure = check(&mut mock, Stage::Preflight, &mut budget, &mut held, lease).unwrap_err().failure;
        assert_eq!((mock.calls.len(), mock.remaining()), (expected_calls, 0), "{case}");
        assert!(!labels(&mock).iter().any(|l| l.starts_with("simctl-t") || l.starts_with("simctl-u")), "{case}: acted");
        assert_eq!(failure.code, FailureCode::DeviceBusy, "{case}");
        assert!(failure.detail.starts_with("a Maestro iOS UI-test runner (host process 4242) was found on the selected device before dependencies and no later scan proved it gone; driver=maestro_ios_runner; driver_pid=4242; scans=3; driver_scans=3; last_answer=driver; observed_ms=4000; host_session=none; reclaim=none; reclaim_reason="), "{case}: {}", failure.detail);
        assert!(failure.detail.ends_with(&format!("; reclaim_reason={reason}")), "{case}: {}", failure.detail);
        if reason == "lease_unproven" {
            assert_eq!(
                failure.next_action.as_str(),
                "run the same command again; this run could no longer prove that it holds the device lease, so QaReN did not act on the device and did not restart or erase it",
                "{case}"
            );
        } else {
            assert_eq!(failure.next_action.as_str(), WAIT, "{case}");
        }
        private_free(&failure.detail);
    }
    // The app under test is never stopped, even when its bundle looks like a UI-test runner's.
    let mut mock = MockRunner::new();
    stays(&mut mock, runner(4242, None));
    mock.expect_run("launchctl list", listing(&[(4242, &app_job(STANDIN))]));
    let scope = ReclaimScope {
        node: Path::new("/node"),
        runtime_dir: Path::new("/runtime"),
        worktree: Path::new("/app"),
        udid: SIM,
        app_id: STANDIN,
    };
    let failure = qaren::reclaim::check_and_reclaim(&mut mock, Stage::Preflight, &scope, &mut ReclaimBudget::default(), &mut || true).unwrap_err().failure;
    assert_eq!((mock.calls.len(), mock.remaining()), (4, 0));
    assert!(failure.detail.ends_with("; reclaim_reason=bundle_unproven"), "{}", failure.detail);
    // A selected device that is not a canonical simulator id: nothing is read or done.
    let mut mock = MockRunner::new();
    stays(&mut mock, CmdOutput { stdout: runner(4242, None).stdout.replace(SIM, &SIM.to_lowercase()), ..runner(4242, None) });
    let scope = ReclaimScope {
        node: Path::new("/node"),
        runtime_dir: Path::new("/runtime"),
        worktree: Path::new("/app"),
        udid: &SIM.to_lowercase(),
        app_id: "com.rndevagent.testapp",
    };
    let failure = qaren::reclaim::check_and_reclaim(&mut mock, Stage::Preflight, &scope, &mut ReclaimBudget::default(), &mut || true).unwrap_err().failure;
    assert_eq!(mock.calls.len(), 3);
    assert!(failure.detail.ends_with("; reclaim_reason=device_ineligible"), "{}", failure.detail);
}

#[test]
fn reclaim_keeps_the_driver_checks_own_outcomes_when_nothing_stays() {
    use qaren::reclaim::{ReclaimBudget, Stage};
    use reclaim_rows::*;
    // Clear, a driver that leaves by itself, and an answer that proves nothing: no reclaim note, nothing done.
    for (answers, result) in [
        (vec![clear()], "clear"),
        (vec![runner(4242, None), clear()], "clear_after_recheck"),
        (vec![answer("unknown", Some(serde_json::json!({"reason": "scan_timeout"})))], "unproven"),
    ] {
        let mut mock = MockRunner::new();
        for answer in answers {
            mock.expect_run("fresh-install-preflight.js", answer);
        }
        let (mut budget, mut held) = (ReclaimBudget::default(), 0);
        let notes = check(&mut mock, Stage::Attach, &mut budget, &mut held, true).unwrap();
        assert_eq!(mock.remaining(), 0);
        assert_eq!(held, 0);
        assert!(mock.calls.iter().all(|c| c.label == "driver-attach-check"));
        assert_eq!(notes.iter().map(|(k, _)| k.as_str()).collect::<Vec<_>>(), ["driver_attach", "driver_attach_detail"]);
        assert_eq!(note(&notes, "driver_attach"), Some(result));
    }
}

#[test]
fn reclaim_reads_a_birth_and_host_session_only_where_they_belong() {
    use qaren::reclaim::{ReclaimBudget, Stage};
    use reclaim_rows::*;
    let d = "driver_on_selected_device";
    let birth = serde_json::json!({"seconds": 1_700_004_242u64, "micros": 123});
    for (case, evidence) in [
        ("a birth on a host session", serde_json::json!({"reason": d, "pid": 4100, "driver": "xcodebuild_test", "birth": birth})),
        ("a host session on a host session", serde_json::json!({"reason": d, "pid": 4100, "driver": "xcodebuild_test", "host": {"pid": 4101, "driver": "maestro_cli"}})),
        ("a runner app as the host", serde_json::json!({"reason": d, "pid": 4242, "driver": "maestro_ios_runner", "birth": birth, "host": {"pid": 4100, "driver": "xctest_runner"}})),
        ("the runner's own pid as the host", serde_json::json!({"reason": d, "pid": 4242, "driver": "maestro_ios_runner", "birth": birth, "host": {"pid": 4242, "driver": "xcodebuild_test"}})),
        ("a zero host pid", serde_json::json!({"reason": d, "pid": 4242, "driver": "maestro_ios_runner", "birth": birth, "host": {"pid": 0, "driver": "xcodebuild_test"}})),
        ("a null host pid", serde_json::json!({"reason": d, "pid": 4242, "driver": "maestro_ios_runner", "birth": birth, "host": {"pid": null, "driver": "xcodebuild_test"}})),
        ("an extra host member", serde_json::json!({"reason": d, "pid": 4242, "driver": "maestro_ios_runner", "birth": birth, "host": {"pid": 4100, "driver": "xcodebuild_test", "name": "/private"}})),
        ("a zero birth", serde_json::json!({"reason": d, "pid": 4242, "driver": "maestro_ios_runner", "birth": {"seconds": 0, "micros": 1}})),
        ("a birth past a second", serde_json::json!({"reason": d, "pid": 4242, "driver": "maestro_ios_runner", "birth": {"seconds": 1, "micros": 1_000_000}})),
        ("an extra birth member", serde_json::json!({"reason": d, "pid": 4242, "driver": "maestro_ios_runner", "birth": {"seconds": 1, "micros": 1, "tz": 0}})),
        ("a birth on a build", serde_json::json!({"reason": d, "pid": 4300, "driver": "xcodebuild_build", "birth": birth})),
    ] {
        let mut mock = MockRunner::new();
        mock.expect_run("fresh-install-preflight.js", answer("busy", Some(evidence)));
        let (mut budget, mut held) = (ReclaimBudget::default(), 0);
        let notes = check(&mut mock, Stage::Preflight, &mut budget, &mut held, true).unwrap();
        assert_eq!(note(&notes, "driver_preflight"), Some("unproven"), "{case}");
        assert!(note(&notes, "driver_preflight_detail").unwrap().ends_with("last_answer=invalid_evidence"), "{case}");
        assert_eq!(mock.calls.len(), 1, "{case}");
    }
    // An unknown answer carries neither.
    for evidence in [
        serde_json::json!({"reason": "scan_timeout", "birth": birth}),
        serde_json::json!({"reason": "scan_timeout", "host": {"pid": 4100, "driver": "xcodebuild_test"}}),
    ] {
        let mut mock = MockRunner::new();
        mock.expect_run("fresh-install-preflight.js", answer("unknown", Some(evidence)));
        let notes = check(&mut mock, Stage::Preflight, &mut ReclaimBudget::default(), &mut 0, true).unwrap();
        assert!(note(&notes, "driver_preflight_detail").unwrap().ends_with("last_answer=invalid_response"), "{notes:?}");
    }
}

#[test]
fn reclaim_after_an_action_a_check_that_proves_nothing_is_not_a_reclaim() {
    use qaren::reclaim::{ReclaimBudget, Stage};
    use reclaim_rows::*;
    // Stopped, then the check after the stop establishes nothing: the run goes on, and the receipt says so.
    for unproven in [
        answer("unknown", Some(serde_json::json!({"reason": "scan_timeout"}))),
        CmdOutput::failed(1, "fixture"),
    ] {
        let mut mock = MockRunner::new();
        stays(&mut mock, runner(4242, None));
        proven(&mut mock, 4242);
        mock.expect_run("simctl terminate", CmdOutput::success(""));
        mock.expect_run("fresh-install-preflight.js", unproven);
        let notes = check(&mut mock, Stage::Preflight, &mut ReclaimBudget::default(), &mut 0, true).unwrap();
        assert_eq!(mock.remaining(), 0);
        assert_eq!(note(&notes, "driver_preflight"), Some("unproven"));
        assert_eq!(note(&notes, "driver_preflight_reclaim"), Some("unproven"));
        assert_eq!(
            note(&notes, "driver_preflight_reclaim_detail"),
            Some("reclaim=terminate; reclaim_results=ok; reclaim_targets=maestro_ios_runner:4242; host_session=none")
        );
    }
}

#[test]
fn reclaim_removes_only_a_runner_app_it_already_stopped() {
    use qaren::reclaim::{ReclaimBudget, Stage};
    use reclaim_rows::*;
    let other = "dev.qaren.ai468.other.xctrunner";
    let mut budget = ReclaimBudget::default();
    let mut mock = MockRunner::new();
    // A Maestro runner app is stopped; then a WebDriverAgent runner app, seen for the first time, is stopped too.
    stays(&mut mock, runner(4242, None));
    proven(&mut mock, 4242);
    mock.expect_run(&format!("simctl terminate {SIM} {STANDIN}"), CmdOutput::success(""));
    let mut wda = runner(4250, None);
    wda.stdout = wda.stdout.replace("maestro_ios_runner", "webdriveragent");
    stays(&mut mock, wda);
    mock.expect_run("launchctl list", listing(&[(4250, &app_job(other))]));
    mock.expect_run("--internal-process-observation 4250", identity(4250, 1_700_004_250, SIM));
    mock.expect_run(&format!("simctl terminate {SIM} {other}"), CmdOutput::success(""));
    mock.expect_run("fresh-install-preflight.js", clear());
    let notes = check(&mut mock, Stage::Preflight, &mut budget, &mut 0, true).unwrap();
    assert_eq!(mock.remaining(), 0);
    assert!(!labels(&mock).contains(&"simctl-uninstall"), "an app never stopped is not removed");
    assert_eq!(
        note(&notes, "driver_preflight_reclaim_detail"),
        Some("reclaim=terminate,terminate; reclaim_results=ok,ok; reclaim_targets=maestro_ios_runner:4242,webdriveragent:4250; host_session=none")
    );
    // The first app is back before the walk: the run's two actions are spent.
    stays(&mut mock, runner(4260, None));
    let refused = check(&mut mock, Stage::Attach, &mut budget, &mut 0, true).unwrap_err();
    assert_eq!(mock.remaining(), 0);
    assert!(refused.failure.detail.ends_with("; reclaim_reason=came_back"), "{}", refused.failure.detail);
    assert_eq!(
        refused.failure.next_action.as_str(),
        "wait for the other automation session on this device to finish, then run the same command again; QaReN asked the simulator to stop the two runner apps it found there, and a UI driver was found again; QaReN did not stop any host process and did not restart or erase the device"
    );
    private_free(&format!("{} {:?}", refused.failure.detail, notes));
}

#[test]
fn reclaim_cancelled_after_an_action_keeps_its_record() {
    use qaren::reclaim::{ReclaimBudget, Stage};
    use reclaim_rows::*;
    let mut mock = MockRunner::new();
    let started = mock.monotonic_ms();
    stays(&mut mock, runner(4242, None));
    proven(&mut mock, 4242);
    mock.expect_run("simctl terminate", CmdOutput::success(""));
    // The signal arrives while the stop runs: no further scan is dispatched.
    mock.advance_on = Some(("simctl terminate".into(), 1_000));
    mock.cancel_at_ms = Some((started + 4_500, "SIGINT".into()));
    mock.expect_run("fresh-install-preflight.js", clear());
    let refused = check(&mut mock, Stage::Preflight, &mut ReclaimBudget::default(), &mut 0, true).unwrap_err();
    assert_eq!(mock.remaining(), 1);
    assert_eq!((refused.failure.phase.as_str(), refused.failure.code), ("preflight", FailureCode::RunCancelled));
    assert_eq!(note(&refused.notes, "driver_preflight_reclaim"), Some("cancelled"));
    assert_eq!(
        note(&refused.notes, "driver_preflight_reclaim_detail"),
        Some("reclaim=terminate; reclaim_results=ok; reclaim_targets=maestro_ios_runner:4242; host_session=none")
    );

    // The app is back and the signal arrives while its second stop runs: it is not removed, and the record says
    // that the second action was a stop.
    let mut mock = MockRunner::new();
    let started = mock.monotonic_ms();
    stays(&mut mock, runner(4242, None));
    proven(&mut mock, 4242);
    mock.expect_run("simctl terminate", CmdOutput::success(""));
    stays(&mut mock, runner(4243, None));
    proven(&mut mock, 4243);
    mock.expect_run("simctl terminate", CmdOutput::success(""));
    mock.advance_on = Some(("simctl terminate".into(), 1_000));
    // Three answers (4 s), the first stop (1 s) and its settle (5 s), three answers (4 s): the second stop starts at
    // 14 s and ends at 15 s.
    mock.cancel_at_ms = Some((started + 14_500, "SIGINT".into()));
    let refused = check(&mut mock, Stage::Preflight, &mut ReclaimBudget::default(), &mut 0, true).unwrap_err();
    assert_eq!(mock.remaining(), 0);
    assert_eq!(mock.calls.iter().filter(|c| c.label == "simctl-terminate").count(), 2);
    assert!(!labels(&mock).contains(&"simctl-uninstall"));
    assert_eq!((refused.failure.phase.as_str(), refused.failure.code), ("preflight", FailureCode::RunCancelled));
    assert_eq!(note(&refused.notes, "driver_preflight_reclaim"), Some("cancelled"));
    assert_eq!(
        note(&refused.notes, "driver_preflight_reclaim_detail"),
        Some("reclaim=terminate,terminate; reclaim_results=ok,ok; reclaim_targets=maestro_ios_runner:4242,maestro_ios_runner:4243; host_session=none")
    );
}

#[test]
fn reclaim_waits_before_the_scan_that_proves_an_app_gone() {
    use qaren::reclaim::{ReclaimBudget, Stage, RECLAIM_SETTLE_MS};
    use reclaim_rows::*;
    assert_eq!(RECLAIM_SETTLE_MS, 5_000);
    // The scan after each action is dispatched only after the settle: an owner that starts its runner app again
    // within it is seen by this check. Here the app is back after the stop, removed, and then gone.
    let mut mock = MockRunner::new();
    let started = mock.now_epoch_ms();
    stays(&mut mock, runner(4242, None));
    proven(&mut mock, 4242);
    mock.expect_run("simctl terminate", CmdOutput::success(""));
    stays(&mut mock, runner(4243, None));
    proven(&mut mock, 4243);
    mock.expect_run("simctl terminate", CmdOutput::success(""));
    mock.expect_run("simctl uninstall", CmdOutput::success(""));
    mock.expect_run("fresh-install-preflight.js", clear());
    let notes = check(&mut mock, Stage::Preflight, &mut ReclaimBudget::default(), &mut 0, true).unwrap();
    assert_eq!(mock.remaining(), 0);
    assert_eq!(note(&notes, "driver_preflight_reclaim"), Some("reclaimed"));
    // Two checks of three answers (two pauses each) and two settles.
    assert_eq!(mock.now_epoch_ms() - started, 2 * 4_000 + 2 * RECLAIM_SETTLE_MS);
    assert_eq!(
        note(&notes, "driver_preflight_detail"),
        Some(format!("scans=7; elapsed_ms={}; last_answer=clear", 2 * 4_000 + 2 * RECLAIM_SETTLE_MS).as_str())
    );
}

#[test]
fn reclaim_a_lease_lost_after_an_action_says_what_was_done() {
    use qaren::reclaim::{ReclaimBudget, ReclaimScope, Stage};
    use reclaim_rows::*;
    // The lease holds for the stop; the app comes back, and the lease is lost before the removal.
    let mut mock = MockRunner::new();
    stays(&mut mock, runner(4242, None));
    proven(&mut mock, 4242);
    mock.expect_run("simctl terminate", CmdOutput::success(""));
    stays(&mut mock, runner(4243, None));
    proven(&mut mock, 4243);
    let scope = ReclaimScope {
        node: Path::new("/node"),
        runtime_dir: Path::new("/runtime"),
        worktree: Path::new("/app"),
        udid: SIM,
        app_id: "com.rndevagent.testapp",
    };
    let mut proofs = 0;
    let refused = qaren::reclaim::check_and_reclaim(&mut mock, Stage::Preflight, &scope, &mut ReclaimBudget::default(), &mut || {
        proofs += 1;
        proofs == 1
    })
    .unwrap_err();
    assert_eq!(mock.remaining(), 0);
    assert_eq!(proofs, 2);
    assert_eq!(mock.calls.iter().filter(|c| c.label == "simctl-terminate").count(), 1);
    assert!(!mock.calls.iter().any(|c| c.label == "simctl-uninstall"));
    let failure = &refused.failure;
    assert!(failure.detail.ends_with("; reclaim=terminate; reclaim_results=ok; reclaim_targets=maestro_ios_runner:4242; reclaim_reason=lease_unproven"), "{}", failure.detail);
    assert_eq!(
        failure.next_action.as_str(),
        "run the same command again; this run could no longer prove that it holds the device lease, so QaReN took no further action; earlier in this run QaReN asked the simulator to stop the runner app it found there; it did not stop any host process and did not restart or erase the device"
    );
    assert_eq!(note(&refused.notes, "driver_preflight_reclaim"), Some("refused"));
}

#[test]
fn reclaim_cancelled_right_before_an_action_records_none() {
    use qaren::reclaim::{ReclaimBudget, Stage};
    use reclaim_rows::*;
    // The signal arrives after the proof reads and the lease proof: nothing is dispatched or recorded.
    let mut mock = MockRunner::new();
    stays(&mut mock, runner(4242, None));
    proven(&mut mock, 4242);
    mock.cancel_after = Some(("--internal-process-observation".into(), "SIGINT".into()));
    let mut held = 0;
    let refused = check(&mut mock, Stage::Preflight, &mut ReclaimBudget::default(), &mut held, true).unwrap_err();
    assert_eq!(mock.remaining(), 0);
    assert_eq!(held, 1);
    assert!(!mock.calls.iter().any(|c| c.label == "simctl-terminate"));
    assert_eq!((refused.failure.phase.as_str(), refused.failure.code), ("preflight", FailureCode::RunCancelled));
    assert!(refused.notes.is_empty(), "{:?}", refused.notes);
}

fn play_protect_wire() -> serde_json::Value {
    serde_json::json!({
        "autoDecline": false, "status": "left_to_operator", "promptShown": true,
        "shown": 1, "pressed": 0, "declined": 0, "leftToOperator": 1, "unresolved": 0,
        "outcomes": [{"phase": "open", "outcome": "left_to_operator", "pressed": false,
            "declined": false, "reason": "auto_decline_disabled"}]
    })
}

#[test]
fn play_protect_accounting_is_kept_on_each_result_and_rejects_inconsistent_input() {
    let wire = play_protect_wire();
    for (verdict, exit) in [("PASS", 0), ("FAIL", 1), ("REFUSED", 4)] {
        let mut result = block_ledger("walk", "discovered");
        result["verdict"] = verdict.into();
        if verdict == "REFUSED" {
            result["code"] = "ANDROID_WALK_PLAY_PROTECT_IN_FRONT".into();
        }
        result["playProtect"] = wire.clone();
        let outcome = run_result(&result, exit);
        assert!(outcome.failure.is_none(), "{:?}", outcome.failure);
        let ledger = serde_json::to_value(outcome.ledger).unwrap();
        assert_eq!(ledger["playProtect"]["status"], "left_to_operator");
        assert_eq!(ledger["playProtect"]["outcomes"], wire["outcomes"]);
    }
    for (key, bad) in [
        ("shown", 2.into()),
        ("autoDecline", true.into()),
        ("untrusted", "private-wire-field".into()),
        ("status", "private-wire-field".into()),
    ] {
        let mut malformed = wire.clone();
        malformed[key] = bad;
        let result = serde_json::json!({"verdict": "REFUSED", "playProtect": malformed});
        let failure = run_result(&result, 4).failure.unwrap();
        assert_eq!(failure.code, FailureCode::CoreResultMissing);
        assert!(!failure.detail.contains("private-wire-field"));
    }
}

#[test]
fn play_protect_accounting_survives_a_result_received_during_cancellation() {
    let repo = common::temp_repo();
    let summary = play_protect_wire();
    let result =
        serde_json::json!({"verdict":"REFUSED","code":"RUN_CANCELLED","playProtect":summary});
    let mut mock = MockRunner::new();
    mock.expect_spawn_piped_holding(
        "walk.js",
        9000,
        &format!("{}\n", envelope(2, "result", &result.to_string())),
        None,
        HoldStdout::UntilKill,
    );
    mock.cancel_at_ms = Some((mock.monotonic_ms() + 50, "received SIGTERM".into()));
    let outcome = run_child(&mut mock, &repo.join("core.log"));
    assert_eq!(outcome.failure.unwrap().code, FailureCode::RunCancelled);
    assert_eq!(
        serde_json::to_value(outcome.ledger).unwrap()["playProtect"],
        summary
    );
}

fn named_mock() -> Option<core::CoreMockScenario> {
    Some(core::CoreMockScenario {
        v: 1,
        name: "comments-roundtrip".into(),
        nonce: "0123456789abcdef0123456789abcdef".into(),
        login_steps: Vec::new(),
    })
}

// The approved design of `check --mock-scenario`: a line with one byte that is not text ends the walk, and
// a runner the core names after it is still recorded, so it can be stopped.
#[test]
fn a_mocked_walk_refuses_a_line_that_is_not_text_and_keeps_the_runner_it_started() {
    use qaren::exec::RealRunner;
    // Only the byte is wrong: an ordinary walk reads another in its place and goes on.
    let note = envelope(2, "diagnostic", r#"{"kind":"?"}"#);
    let driver = envelope(3, "resource", r#"{"kind":"runner_driver","pid":4242}"#);
    for mocked in [false, true] {
        let repo = common::temp_repo();
        let mut said = format!("{note}\n{driver}\n").into_bytes();
        let byte = said.iter().position(|byte| *byte == b'?').unwrap();
        said[byte] = 0xff;
        std::fs::write(repo.join("said"), said).unwrap();
        let args = ["-c", "read -r _; cat said; exec sleep 5"];
        let mut spec = CmdSpec::new("core fixture", "/bin/sh", &args, 20);
        spec.cwd = Some(repo.to_path_buf());
        let mut request = request();
        request.mock_scenario = named_mock().filter(|_| mocked);
        let mut runner = RealRunner::with_log_executable(env!("CARGO_BIN_EXE_qaren").into());
        let child = core::spawn(&mut runner, &spec, &repo.join("core.log"), &request).unwrap();
        let mut drivers = Vec::new();
        let brief = Budgets {
            walk_seconds: 1,
            step_seconds: 1,
        };
        let outcome = core::wait(&mut runner, child, brief, &mut |_, pid| drivers.push(pid));
        assert_eq!(drivers, [4242]);
        let refused = matches!(&outcome.verdict, Verdict::Refused { code, .. } if code == "MOCK_PROTOCOL_UNAVAILABLE");
        assert_eq!(refused, mocked, "{:?}", outcome.verdict);
    }
}

// The approved design of `check --mock-scenario`: what ended the run first stays its cause, even over a
// line that its stopped child cut short.
#[test]
fn a_cancelled_mocked_walk_keeps_its_cause_over_a_broken_line() {
    for (kind, payload) in [("row", "{}"), ("result", r#"{"verdict":"PASS"}"#)] {
        let repo = common::temp_repo();
        let mut request = request();
        request.mock_scenario = named_mock();
        let mut mock = MockRunner::new();
        let line = envelope(2, kind, payload) + "\n";
        mock.expect_spawn_piped("walk.js", 9000, &line, None);
        let child = core::spawn(&mut mock, &spec(), &repo.join("core.log"), &request).unwrap();
        mock.cancel_at_ms = Some((0, "received SIGTERM".into()));
        let outcome = core::wait(&mut mock, child, budgets(), &mut |_, _| {});
        let failure = outcome.failure.expect(kind);
        assert_eq!(failure.code, FailureCode::RunCancelled, "{kind}");
    }
}

fn request_fault_wire() -> serde_json::Value {
    serde_json::json!({
        "rules": [
            {"line": 2, "action": "status", "status": 503, "method": "POST", "scope": "next", "count": 1, "matched": 1},
            {"line": 4, "action": "delay", "delayMs": 4000, "scope": "every", "matched": 0}
        ],
        "cleanup": "cleared",
        "rearmed": 1
    })
}

fn request_fault_row() -> String {
    let mut row: serde_json::Value = serde_json::from_str(&row(2, 1, "pass")).unwrap();
    row["requestFault"] = serde_json::json!(
        {"line": 2, "action": "status", "status": 503, "method": "POST", "scope": "next", "count": 1}
    );
    row.to_string()
}

#[test]
fn request_fault_accounting_is_kept_on_each_result_and_rejects_inconsistent_input() {
    let wire = request_fault_wire();
    for (verdict, exit) in [("PASS", 0), ("FAIL", 1), ("REFUSED", 4)] {
        let mut result = block_ledger("walk", "discovered");
        result["verdict"] = verdict.into();
        if verdict == "REFUSED" {
            result["code"] = "REQUEST_FAULT_UNAVAILABLE".into();
        }
        result["requestFaults"] = wire.clone();
        let outcome = run_result(&result, exit);
        assert!(
            outcome.failure.is_none() || verdict != "PASS",
            "{:?}",
            outcome.failure
        );
        assert_ne!(
            outcome.failure.as_ref().map(|failure| failure.code),
            Some(FailureCode::CoreResultMissing)
        );
        let ledger = serde_json::to_value(&outcome.ledger).unwrap();
        assert_eq!(ledger["requestFaults"], wire, "{verdict}");
        let summary = qaren::report::summarize(&outcome.ledger);
        assert_eq!(
            summary.request_faults.unwrap().summary_line(),
            "line 2: 1 of 1 POST request failed with 503; line 4: 0 requests delayed by 4000 ms; \
             rules cleared in the app; set again 1 time after the app's JavaScript restarted"
        );
    }
    for (rule, bad) in [
        ("status", serde_json::json!(200)),
        ("status", serde_json::json!(null)),
        ("count", serde_json::json!(21)),
        ("untrusted", serde_json::json!("private-wire-field")),
        ("method", serde_json::json!("private-wire-field")),
    ] {
        let mut malformed = wire.clone();
        malformed["rules"][0][rule] = bad;
        if malformed["rules"][0][rule].is_null() {
            malformed["rules"][0].as_object_mut().unwrap().remove(rule);
        }
        let mut result = block_ledger("walk", "discovered");
        result["requestFaults"] = malformed;
        let failure = run_result(&result, 0).failure.unwrap();
        assert_eq!(failure.code, FailureCode::CoreResultMissing, "{rule}");
        assert!(!failure.detail.contains("private-wire-field"));
    }
    let mut empty = block_ledger("walk", "discovered");
    empty["requestFaults"] = serde_json::json!({"rules": [], "cleanup": "cleared"});
    assert_eq!(
        run_result(&empty, 0).failure.unwrap().code,
        FailureCode::CoreResultMissing
    );
}

// Intent: a bug report showed React Native's LogBox bar over an error view a forced failure opened. The report says in
// words that QaReN kept the bar off, how many messages it held back, and when it could not.
#[test]
fn a_log_box_reading_is_kept_in_the_ledger_and_named_in_the_report() {
    use qaren::report::{self, ReportInput};
    let off = "; React Native's LogBox bar was kept off the screen";
    let hidden = |logs: u32, rejections: u32| {
        serde_json::json!({"bar": "hidden", "hiddenLogs": logs, "unhandledRejections": rejections})
    };
    for (cleanup, log_box, words) in [
        ("cleared", hidden(0, 0), off.to_string()),
        (
            "cleared",
            hidden(1, 0),
            format!("{off}, with 1 development log message behind it"),
        ),
        (
            "cleared",
            hidden(2, 1),
            format!("{off}, with 2 development log messages behind it, 1 of them an unhandled promise rejection"),
        ),
        (
            "cleared",
            hidden(2, 2),
            format!("{off}, with 2 development log messages behind it, 2 of them unhandled promise rejections"),
        ),
        (
            "reloaded",
            hidden(1, 0),
            format!("{off}, with 1 development log message behind it, until the app's JavaScript restarted"),
        ),
        (
            "cleared",
            serde_json::json!({"bar": "unavailable"}),
            "; React Native's LogBox bar could not be turned off and may cover part of a screen".into(),
        ),
    ] {
        let mut result = block_ledger("walk", "discovered");
        result["requestFaults"] = request_fault_wire();
        result["requestFaults"]["cleanup"] = cleanup.into();
        result["requestFaults"]["logBox"] = log_box.clone();
        let outcome = run_result(&result, 0);
        assert!(outcome.failure.is_none(), "{log_box}: {:?}", outcome.failure);
        assert_eq!(
            serde_json::to_value(&outcome.ledger).unwrap()["requestFaults"]["logBox"],
            log_box
        );
        let line = report::summarize(&outcome.ledger)
            .request_faults
            .unwrap()
            .summary_line();
        assert!(line.ends_with(&words), "{line}");
        let report = report::render(&ReportInput {
            installed_app: None,
            run_id: RUN,
            platform: "ios",
            app_id: "com.example",
            device: "test-device",
            ledger: &outcome.ledger,
            video: None,
        });
        assert!(report.contains(&words), "{report}");
    }
    for bad in [
        serde_json::json!({"bar": "shown"}),
        serde_json::json!({"bar": "hidden", "hiddenLogs": 1}),
        serde_json::json!({"bar": "hidden", "hiddenLogs": 1, "unhandledRejections": 2}),
        serde_json::json!({"bar": "hidden", "hiddenLogs": 1, "unhandledRejections": 0, "text": "private-wire-field"}),
        serde_json::json!({"bar": "unavailable", "text": "private-wire-field"}),
    ] {
        let mut result = block_ledger("walk", "discovered");
        result["requestFaults"] = request_fault_wire();
        result["requestFaults"]["logBox"] = bad.clone();
        let failure = run_result(&result, 0).failure.expect("an unknown reading");
        assert_eq!(failure.code, FailureCode::CoreResultMissing, "{bad}");
        assert!(!failure.detail.contains("private-wire-field"));
    }
}

#[test]
fn a_rule_whose_count_the_app_lost_is_kept_without_a_count_and_never_reads_as_unmatched() {
    let mut wire = request_fault_wire();
    wire["rules"][0].as_object_mut().unwrap().remove("matched");
    wire["cleanup"] = "reloaded".into();
    let mut result = block_ledger("walk", "discovered");
    result["verdict"] = "REFUSED".into();
    result["code"] = "REQUEST_FAULT_COUNT_UNKNOWN".into();
    result["requestFaults"] = wire.clone();
    let outcome = run_result(&result, 4);
    assert_ne!(
        outcome.failure.as_ref().map(|failure| failure.code),
        Some(FailureCode::CoreResultMissing)
    );
    assert_eq!(serde_json::to_value(&outcome.ledger).unwrap()["requestFaults"], wire);
    let faults = outcome.ledger.request_faults.unwrap();
    assert_eq!(faults.unmatched_lines(), vec![4]);
    assert_eq!(
        faults.summary_line(),
        "line 2: an unknown number of POST requests failed with 503; line 4: 0 requests delayed by 4000 ms; \
         the app's JavaScript had restarted and held no rules; set again 1 time after the app's JavaScript restarted"
    );
}

#[test]
fn armed_rules_without_a_settled_count_are_reported_as_lapsed_with_unknown_counts() {
    let repo = common::temp_repo();
    let fault = request_fault_row();
    let stdout = format!(
        "{}\n{}\n",
        envelope(2, "row", &fault),
        envelope(3, "row", &row(3, 1, "pass")),
    );
    let mut mock = MockRunner::new();
    mock.expect_spawn_piped("walk.js", 9000, &stdout, Some(1));
    let outcome = run_child(&mut mock, &repo.join("core.log"));
    assert_eq!(
        outcome.failure.as_ref().map(|failure| failure.code),
        Some(FailureCode::CoreResultMissing)
    );
    let faults = outcome
        .ledger
        .request_faults
        .expect("rules read from the rows");
    assert_eq!(
        serde_json::to_value(&faults).unwrap(),
        serde_json::json!({
            "rules": [{"line": 2, "action": "status", "status": 503, "method": "POST", "scope": "next", "count": 1}],
            "cleanup": "lapsed"
        })
    );
    assert_eq!(
        faults.summary_line(),
        "line 2: an unknown number of POST requests failed with 503; the end got no answer it could trust; \
         any rules still in the app stop on their own within 8 s"
    );

    let mut result: serde_json::Value = serde_json::from_str(&pass_ledger(&[fault])).unwrap();
    result["verdict"] = "PASS".into();
    let outcome = run_result(&result, 0);
    assert_eq!(
        outcome.ledger.request_faults.map(|faults| faults.cleanup),
        Some(core::RequestFaultCleanup::Lapsed)
    );
}

#[test]
fn request_fault_accounting_survives_a_result_received_during_cancellation() {
    let repo = common::temp_repo();
    let summary = request_fault_wire();
    let result =
        serde_json::json!({"verdict":"REFUSED","code":"RUN_CANCELLED","requestFaults":summary});
    let mut mock = MockRunner::new();
    mock.expect_spawn_piped_holding(
        "walk.js",
        9000,
        &format!("{}\n", envelope(2, "result", &result.to_string())),
        None,
        HoldStdout::UntilKill,
    );
    mock.cancel_at_ms = Some((mock.monotonic_ms() + 50, "received SIGTERM".into()));
    let outcome = run_child(&mut mock, &repo.join("core.log"));
    assert_eq!(outcome.failure.unwrap().code, FailureCode::RunCancelled);
    assert_eq!(
        serde_json::to_value(outcome.ledger).unwrap()["requestFaults"],
        summary
    );
}

// Intent of the two tests below: the receipt names a late failure exactly as its plan line, its arm row and the
// final count agree on it, and a run whose late failure is unaccounted for is never a pass.
const LATE_PLAN: &str =
    "1. Fail the next POST request to \"/save\" with status 500 after 250 ms\n";

fn late_request() -> CoreRequest {
    prepared_request(LATE_PLAN)
}

fn prepared_request(plan: &str) -> CoreRequest {
    let module = Path::new(env!("CARGO_MANIFEST_DIR")).join("../qaren-core/dist/qa/plan.js");
    let script = "const {parsePlan, preparePlan} = await import('file://' + process.argv[1]); \
         const plan = process.argv[2]; console.log(JSON.stringify(preparePlan(plan, parsePlan(plan).blocks)));";
    let output = std::process::Command::new("node")
        .args(["--input-type=module", "-e", script])
        .args([module.to_str().unwrap(), plan])
        .output()
        .unwrap();
    CoreRequest {
        plan: plan.into(),
        prepared: serde_json::from_slice(&output.stdout).unwrap(),
        ..request()
    }
}

#[test]
fn a_late_failure_crosses_the_real_core_pipe_and_ends_as_a_pass_only_once_the_app_got_it() {
    use qaren::exec::RealRunner;
    let core = Path::new(env!("CARGO_MANIFEST_DIR")).join("../qaren-core");
    // The app is a scripted JavaScript realm that saves right after the rule is armed; the entry, walker, session,
    // in-app hook, writer and this pipe are real.
    let script = r#"
        const [core, wait] = process.argv.slice(1);
        const load = (path) => import('file://' + core + path);
        const vm = await import('node:vm');
        const { mainRequest } = await load('/dist/qa/walk.js');
        const { ObservedPrivacy } = await load('/dist/qa/privacy.js');
        const { RequestFaultSession } = await load('/dist/qa/request-faults.js');
        const { walker, screen, element, scriptedJudge } = await load('/test/unit/qa/judgment-fixtures.ts');
        const app = vm.createContext({ setTimeout, clearTimeout });
        vm.runInContext('function fetch() { throw 1; } fetch.polyfill = true; function Response() {}', app);
        const reader = (await import('node:readline')).createInterface({ input: process.stdin });
        reader.once('line', async (line) => {
            const request = JSON.parse(line).payload;
            process.env.QAREN_DEVICE_LEASE = request.lease;
            const session = new RequestFaultSession(async (expression) => {
                if (expression.includes('S.finish(')) await new Promise((r) => setTimeout(r, Number(wait)));
                const value = JSON.parse(JSON.stringify(vm.runInContext(expression, app)));
                if (expression.includes('S.add(')) vm.runInContext("fetch('/save', { method: 'POST' }).catch(() => {})", app);
                return { value };
            });
            const privacy = new ObservedPrivacy();
            const { deps } = walker([], scriptedJudge(() => ({})));
            deps.captureScreen = async () => screen([element('@save', 'Save')]);
            await mainRequest(request, privacy, process.ppid, undefined, async (_request, row) => {
                Object.assign(deps, { privacy, row, requestFaults: session });
                return { deps, requestFaults: session, admittedAtMs: request.t0, close: async () => {} };
            });
        });
    "#;
    for (wait, passes) in [("400", true), ("0", false)] {
        let repo = common::temp_repo();
        let args = ["--input-type=module", "-e", script, core.to_str().unwrap(), wait];
        let spec = CmdSpec::new("core fixture", "node", &args, 20)
            .env("QAREN_HOME", repo.join("home").to_str().unwrap());
        let mut runner = RealRunner::with_log_executable(env!("CARGO_BIN_EXE_qaren").into());
        let log = repo.join("core.log");
        let child =
            core::spawn_private(&mut runner, &spec, &log, &late_request(), None, None, None, &[]).unwrap();
        let outcome = core::wait(&mut runner, child, budgets(), &mut |_, _| {});
        match &outcome.verdict {
            Verdict::Pass => assert!(passes),
            Verdict::Refused { code, message } => {
                assert!(!passes, "{message}");
                assert_eq!(code, "REQUEST_FAULT_UNAVAILABLE");
                assert!(message.contains("line 1 was still waiting"), "{message}");
            }
            Verdict::Fail => panic!("{:?}", outcome.failure),
        }
        let faults = qaren::report::summarize(&outcome.ledger).request_faults.unwrap();
        assert_eq!(
            faults.summary_line(),
            "line 1: 1 of 1 POST request held to fail with 500 after 250 ms; rules cleared in the app"
        );
        std::fs::remove_dir_all(repo).unwrap();
    }
}

// Intent: the ask that a fixture's content reaches the app only through the private pipe and stays out of every log,
// and that an answer the receipt cannot account for is never a pass.
const ANSWER_PLAN: &str =
    "1. Answer the next GET request to \"/items\" with fixture \"held.json\"\n";
const ANSWER_TEXT: &str = "{\"title\":\"PRIVATE-MARKER-ALPHA\"}";

#[test]
fn a_fixture_crosses_the_real_core_pipe_and_the_app_gets_its_text() {
    use qaren::exec::RealRunner;
    let core = Path::new(env!("CARGO_MANIFEST_DIR")).join("../qaren-core");
    // The app is a scripted JavaScript realm that asks right after the rule is armed; the stdin entry, table, walker,
    // session, in-app hook, writer and this pipe are real.
    let script = r#"
        const [core, change] = process.argv.slice(1);
        const load = (path) => import('file://' + core + path);
        const vm = await import('node:vm');
        const { runWalkStdin, makeRequestFaultSession } = await load('/dist/qa/walk.js');
        const { walker, screen, element, scriptedJudge } = await load('/test/unit/qa/judgment-fixtures.ts');
        if (change) {
            const write = process.stdout.write.bind(process.stdout);
            const edit = { status: (r) => { r.status = 201; }, file: (r) => { r.fixtureFile = 'other.json'; },
                type: (r) => { r.action = 'status'; }, body: (r) => { r.text = 'PRIVATE-MARKER-ALPHA'; },
                summary: (_r, payload) => { delete payload.requestFaults; }, input: () => {} }[change];
            process.stdout.write = (chunk, ...rest) => {
                const lines = String(chunk).split('\n').map((line) => {
                    if (!line.includes('"type":"result"')) return line;
                    const message = JSON.parse(line);
                    edit(message.payload.requestFaults.rules[0], message.payload);
                    return JSON.stringify(message);
                });
                return write(lines.join('\n'), ...rest);
            };
        }
        const app = vm.createContext({ setTimeout, clearTimeout, got: '' });
        vm.runInContext(`
            function fetch() { throw 1; } fetch.polyfill = true;
            function Response(body, init) { this.body = body; this.status = init.status; }
            Response.prototype.text = function () { return Promise.resolve(this.body); };
        `, app);
        await runWalkStdin(undefined, async (request, row, _start, _close, privacy) => {
            const session = makeRequestFaultSession(request, async (expression) => {
                const value = JSON.parse(JSON.stringify(vm.runInContext(expression, app)));
                if (expression.includes('S.add(')) {
                    await vm.runInContext("fetch('/items').then((r) => r.text()).then((t) => { got = t; }, (e) => { got = String(e); })", app);
                    process.stderr.write('the app got ' + app.got + '\n');
                    if (app.got !== '{"title":"PRIVATE-MARKER-ALPHA"}') throw new Error('wrong answer');
                }
                return { value };
            });
            const { deps } = walker([], scriptedJudge(() => ({})));
            deps.captureScreen = async () => screen([element('@row', 'Row'), element('@code', 'code', { kind: 'input' })]);
            Object.assign(deps, { privacy, row, requestFaults: session });
            return { deps, requestFaults: session, admittedAtMs: request.t0, close: async () => {} };
        });
    "#;
    let good = BTreeMap::from([("held.json".to_string(), ANSWER_TEXT.to_string())]);
    let unnamed = BTreeMap::from([("other.json".to_string(), ANSWER_TEXT.to_string())]);
    for (change, table) in [
        ("", Some(&good)),
        ("", None),
        ("", Some(&unnamed)),
        ("status", Some(&good)),
        ("file", Some(&good)),
        ("type", Some(&good)),
        ("body", Some(&good)),
        ("summary", Some(&good)),
        ("input", Some(&good)),
    ] {
        let repo = common::temp_repo();
        let args = [
            "--input-type=module",
            "-e",
            script,
            core.to_str().unwrap(),
            change,
        ];
        let spec = CmdSpec::new("core fixture", "node", &args, 20)
            .env("QAREN_DEVICE_LEASE", &request().lease)
            .env("QAREN_HOME", repo.join("home").to_str().unwrap());
        let mut runner = RealRunner::with_log_executable(env!("CARGO_BIN_EXE_qaren").into());
        let log = repo.join("core.log");
        let mut request = prepared_request(ANSWER_PLAN);
        let mut entries = vec![];
        let mut names = vec![];
        let mut snapshot = None;
        if change == "input" {
            // With a filled input and a login snapshot on the same private line.
            request = prepared_request(&format!(
                "{ANSWER_PLAN}2. Fill \"code\" with input CODE (test-pii)\n"
            ));
            request.login_block = Some("sign-in".into());
            request.login_marker =
                serde_json::from_value(serde_json::json!({"id": "login-screen"})).unwrap();
            entries.push(("QAREN_INPUT_CODE".into(), "synthetic-code-123456".into()));
            names.push("CODE".to_string());
            snapshot = Some(serde_json::json!({"slug": "sign-in", "content": null}));
        }
        let scope = std::sync::Arc::new(qaren::redact::InputValues::from_entries(entries));
        let outcome = qaren::redact::with_input_scope(scope.clone(), || {
            let resolved = scope.admit(&names).unwrap();
            qaren::redact::withhold_for_request_fixtures();
            let child = core::spawn_private(
                &mut runner,
                &spec,
                &log,
                &request,
                Some(&resolved),
                snapshot.as_ref(),
                table,
                &[],
            )
            .unwrap();
            core::wait(&mut runner, child, budgets(), &mut |_, _| {})
        });
        let core_log = std::fs::read_to_string(&log).unwrap_or_default();
        assert!(!core_log.contains("PRIVATE-MARKER"), "{core_log}");
        assert!(
            !format!("{outcome:?}").contains("PRIVATE-MARKER"),
            "{change}"
        );
        match (&outcome.verdict, change, table) {
            (Verdict::Pass, "" | "input", Some(files)) if files == &good => assert_eq!(
                qaren::report::summarize(&outcome.ledger)
                    .request_faults
                    .unwrap()
                    .summary_line(),
                "line 1: 1 of 1 GET request matched fixture held.json (200); rules cleared in the app"
            ),
            (Verdict::Refused { code, message }, "", files) if files != Some(&good) => {
                assert_eq!((code.as_str(), message.as_str()), ("CORE_REFUSED", "request fixtures are invalid"));
            }
            (Verdict::Fail, "status" | "file" | "type" | "body" | "summary", _) => assert_eq!(
                outcome.failure.as_ref().unwrap().detail.as_str(),
                "invalid request fault accounting",
                "{change}"
            ),
            other => panic!("{other:?} {:?}", outcome.failure),
        }
        std::fs::remove_dir_all(repo).unwrap();
    }
}

#[test]
fn a_late_failure_whose_row_or_total_differs_in_one_field_is_never_accepted() {
    let rule = serde_json::json!({"line": 1, "action": "status", "status": 500, "afterMs": 250, "method": "POST", "scope": "next", "count": 1});
    let mut total = rule.clone();
    total["matched"] = 1.into();
    let request = late_request();
    let armed = |rule: &serde_json::Value| {
        let mut row: serde_json::Value = serde_json::from_str(&row(1, 1, "pass")).unwrap();
        row["requestFault"] = rule.clone();
        row.to_string()
    };
    let run = |streamed: &serde_json::Value, step: &serde_json::Value, total: Option<&serde_json::Value>| {
        let mut result: serde_json::Value = serde_json::from_str(&pass_ledger(&[armed(step)])).unwrap();
        if let Some(total) = total {
            result["requestFaults"] = serde_json::json!({"rules": [total], "cleanup": "cleared"});
        }
        let lines = [envelope(2, "row", &armed(streamed)), envelope(3, "result", &result.to_string())];
        let repo = common::temp_repo();
        let mut mock = MockRunner::new();
        mock.expect_spawn_piped("walk.js", 9000, &format!("{}\n", lines.join("\n")), Some(0));
        let child = core::spawn(&mut mock, &spec(), &repo.join("core.log"), &request).unwrap();
        let outcome = core::wait(&mut mock, child, budgets(), &mut |_, _| {});
        let mut rules = outcome.ledger.request_faults.iter().flat_map(|faults| &faults.rules);
        assert_eq!(rules.any(|rule| rule.matched.is_some()), outcome.verdict == Verdict::Pass, "only a pass shows a count");
        outcome.verdict
    };
    assert_eq!(run(&rule, &rule, Some(&total)), Verdict::Pass);
    assert_eq!(run(&rule, &rule, None), Verdict::Fail);
    for (field, value) in [
        ("line", serde_json::json!(2)),
        ("status", serde_json::json!(503)),
        ("afterMs", serde_json::json!(251)),
        ("afterMs", serde_json::Value::Null),
        ("url", serde_json::json!("/save")),
    ] {
        let changed = |from: &serde_json::Value| {
            let mut to = from.clone();
            to[field] = value.clone();
            to
        };
        let (other, other_total) = (changed(&rule), changed(&total));
        // A streamed row drops a rule of a shape the CLI does not know, so nothing of it is kept.
        let streamed = if field == "url" { Verdict::Pass } else { Verdict::Fail };
        assert_eq!(run(&other, &rule, Some(&total)), streamed, "row {field}");
        assert_eq!(run(&rule, &rule, Some(&other_total)), Verdict::Fail, "total {field}");
        assert_eq!(run(&rule, &other, Some(&other_total)), Verdict::Fail, "both {field}");
    }
    assert_eq!(run(&total, &rule, Some(&total)), Verdict::Fail, "a count on the arm row");
}

// Source: AI-799. The list reaches the core on its private line, with or without runtime inputs, and never the log;
// a core that does not say it applied the whole list cannot clear a clip or the failing step's picture. A refused walk
// is judged by the same facts as a finished one, and its ledger keeps them.
#[test]
fn a_private_list_travels_on_stdin_and_an_unconfirmed_list_holds_clip_and_picture() {
    use qaren::exec::RealRunner;
    let script = r#"
      require('node:readline').createInterface({input: process.stdin}).once('line', input => {
        const { payload, runId } = JSON.parse(input);
        const texts = payload.privateOnScreen?.texts;
        if (JSON.stringify(texts) !== '["Robin","Tim"]') process.exit(3);
        const listed = JSON.parse(process.argv[1]);
        const refused = process.argv[2] === 'refused';
        process.stdout.write(JSON.stringify({v: 1, runId, seq: 2, type: 'result', payload: {
          ...(refused ? {verdict: 'REFUSED', code: 'DEVICE_UNAVAILABLE', message: 'launcher'} : {verdict: 'PASS'}),
          path: 'walk', blocks: [], steps: [], jev: {calls: 0, medianMs: 0}, llmTurns: 0,
          escapes: 0, recoveries: 0, videoPublication: 'eligible', ...(listed ? { listed } : {})}}) + '\n');
        process.exit(refused ? 4 : 0);
      });
    "#;
    let texts = ["Robin".to_string(), "Tim".to_string()];
    // (what the core reports, the clip may be published, the failing picture is held)
    let cases = [
        (r#"{"texts":2}"#, true, false),
        (r#"{"texts":2,"before":true}"#, true, false),
        (r#"{"texts":2,"seen":{"source":"listed-text","line":3}}"#, true, true),
        (r#"{"texts":2,"unread":{"line":0}}"#, true, true),
        ("null", false, true),
        (r#"{"texts":1}"#, false, true),
        (r#"{"texts":2,"value":"Robin"}"#, false, true),
    ];
    for (listed, eligible, held, end) in cases
        .iter()
        .flat_map(|&(listed, eligible, held)| ["passed", "refused"].map(|end| (listed, eligible, held, end)))
    {
        let case = format!("{end} {listed}");
        let repo = common::temp_repo();
        let log = repo.join("core.log");
        let mut runner = RealRunner::with_log_executable(env!("CARGO_BIN_EXE_qaren").into());
        let spec = CmdSpec::new("core fixture", "node", &["-e", script, listed, end], 20);
        let child =
            core::spawn_private(&mut runner, &spec, &log, &request(), None, None, None, &texts).unwrap();
        let mut outcome = core::wait(&mut runner, child, budgets(), &mut |_, _| {});
        assert_eq!(outcome.exit, Some(if end == "refused" { 4 } else { 0 }), "{case} {:?}", outcome.failure);
        assert_eq!(matches!(outcome.verdict, Verdict::Refused { .. }), end == "refused", "{case}");
        assert!(!format!("{:?}", outcome.ledger).contains("Robin"), "{case}");
        outcome.ledger.keep_back_an_unapplied_list(texts.len());
        assert_eq!(
            outcome.ledger.video_publication,
            Some(if eligible {
                qaren::record::VideoPublication::Eligible
            } else {
                qaren::record::VideoPublication::Unknown
            }),
            "{case}"
        );
        assert_eq!(outcome.ledger.holds_failing_picture(texts.len()), held, "{case}");
        std::fs::remove_dir_all(repo).unwrap();
    }
}

// Source: AI-799. A project without a list must notice nothing.
#[test]
fn without_a_private_list_an_eligible_clip_and_the_picture_stay_as_they_were() {
    let mut ledger = core::synthesized_ledger(&[], "PASS", "");
    ledger.video_publication = Some(qaren::record::VideoPublication::Eligible);
    ledger.keep_back_an_unapplied_list(0);
    assert_eq!(ledger.video_publication, Some(qaren::record::VideoPublication::Eligible));
    assert!(!ledger.holds_failing_picture(0));
}
