mod common;

use qaren::core::{self, Budgets, CoreRequest, CoreTarget};
use qaren::exec::{CmdOutput, MockRunner};
use qaren::redact::scrub_secret_env;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::Path;
use std::process::Command;

const SWITCH: &str = "QAREN_RECOVERY_FIXTURE";
const READER: &str = "RN_QAREN_FIXTURE";
const XCTEST: &str = "TEST_RUNNER_RN_QAREN_FIXTURE";

// Recovery verification must stop outside the Test App before even reading a plan.
#[test]
fn fixture_admission_checks_presence_and_exact_app_before_the_plan() {
    let home = common::temp_dir("fixture-admission");
    let config = home.join("config.yaml");
    for (app, switch, expected) in [
        (
            "com.example.fixture",
            Some(""),
            "FIXTURE_ENV_OUTSIDE_TEST_APP",
        ),
        (
            "com.rndevagent.testapp.beta",
            Some("malformed"),
            "FIXTURE_ENV_OUTSIDE_TEST_APP",
        ),
        (
            "com.rndevagent.testapp",
            Some("malformed"),
            "PLAN_UNPARSEABLE",
        ),
        ("com.example.fixture", None, "PLAN_UNPARSEABLE"),
    ] {
        std::fs::write(
            &config,
            format!("appId: {app}\ndevClientScheme: rndatest\n"),
        )
        .unwrap();
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_qaren"));
        cmd.current_dir(&home)
            .env("QAREN_HOME", &home)
            .env_remove(SWITCH);
        if let Some(value) = switch {
            cmd.env(SWITCH, value);
        }
        let output = cmd
            .args(["check", "--plan-file", "missing", "--json", "--config"])
            .arg(&config)
            .output()
            .unwrap();
        let receipt: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
        assert_eq!(output.status.code(), Some(4));
        assert_eq!(receipt["run_id"], "none");
        assert_eq!(receipt["failure"]["code"], expected);
        assert!(!receipt.to_string().contains("malformed"));
        if expected == "FIXTURE_ENV_OUTSIDE_TEST_APP" {
            assert!(receipt["failure"]["next_action"]
                .as_str()
                .unwrap()
                .contains(SWITCH));
        }
    }
}

#[test]
fn doctor_warns_about_fixture_settings_without_showing_values() {
    let home = common::temp_dir("fixture-doctor");
    for name in [
        SWITCH,
        READER,
        XCTEST,
        "RN_QAREN_FIXTURE_PORT",
        "TEST_RUNNER_RN_QAREN_FIXTURE_PORT",
    ] {
        let output = Command::new(env!("CARGO_BIN_EXE_qaren"))
            .env_clear()
            .current_dir(&home)
            .env("HOME", &home)
            .env("PATH", &home)
            .env(name, "private-setting")
            .args(["doctor", "--json"])
            .output()
            .unwrap();
        let report: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
        assert!(!report.to_string().contains("private-setting"));
        assert!(
            report["checks"].as_array().unwrap().iter().any(|row| {
                row["status"] == "warn"
                    && row["id"] == "recovery-fixture"
                    && row["fix"].as_str().unwrap().contains("unset")
            }),
            "{name}"
        );
    }
}

#[test]
fn only_the_walk_can_receive_the_switch_and_no_child_inherits_reader_keys() {
    for label in ["core-walk", "plan-preflight", "pnpm-install", "metro", ""] {
        let mut cmd = Command::new("/bin/sh");
        for name in [
            SWITCH,
            READER,
            XCTEST,
            "RN_QAREN_FIXTURE_PORT",
            "TEST_RUNNER_RN_QAREN_FIXTURE_PORT",
        ] {
            cmd.env(name, "set");
        }
        scrub_secret_env(&mut cmd, label, &[SWITCH.into()]);
        let output = cmd.args(["-c", "printf %s \"${QAREN_RECOVERY_FIXTURE+x}${RN_QAREN_FIXTURE+y}${TEST_RUNNER_RN_QAREN_FIXTURE+y}${RN_QAREN_FIXTURE_PORT+y}${TEST_RUNNER_RN_QAREN_FIXTURE_PORT+y}\""])
            .output().unwrap();
        assert!(output.status.success());
        assert_eq!(
            output.stdout,
            if label == "core-walk" { "x" } else { "" }.as_bytes(),
            "{label}"
        );
    }
}

#[test]
fn a_driver_reset_is_not_a_step_and_only_an_armed_walk_keeps_the_clock_record() {
    for history in ["absent", "private", "link", "shared"] {
        let armed = history == "private";
        let dir = common::temp_dir("fixture-wait");
        let request = request(&dir);
        let run = &request.run_id;
        let spec = core::spawn_spec(
            std::path::Path::new("node"),
            &dir,
            &dir,
            &request.lease,
            None,
        );
        let mut runner = MockRunner::new();
        runner
            .environment
            .insert(SWITCH.into(), "private-setting".into());
        let mut wire = String::new();
        for (i,(kind, payload)) in [
            ("admitted", serde_json::json!({})),
            ("row", serde_json::json!({"line":13,"attempt":1,"block":"plan","kind":"step","text":"Tap Tasks","resolvedBy":"exact","t":1320,"outcome":"pass"})),
            ("resource", serde_json::json!({"kind":"runner_driver","pid":9001})),
            ("result", serde_json::json!({"verdict":"REFUSED","code":"NATIVE_CAPTURE_UNAVAILABLE","lease":request.lease,"message":"reader unavailable"})),
        ].into_iter().enumerate() {
            wire.push_str(&format!("{}\n",serde_json::json!({"v":1,"runId":run,"seq":i+2,"type":kind,"payload":payload})));
        }
        runner.expect_spawn_piped("walk.js", 9000, &wire, Some(4));
        let child = core::spawn(&mut runner, &spec, &dir.join("core.log"), &request).unwrap();
        let ledger = dir.join("recovery-sends.jsonl");
        assert!(!ledger.exists());
        assert!(runner.calls[0]
            .env
            .contains(&("QAREN_RECOVERY_LEDGER".into(), ledger.display().to_string())));
        if history == "link" {
            std::os::unix::fs::symlink(dir.join("other"), &ledger).unwrap();
        } else if history != "absent" {
            std::fs::OpenOptions::new()
                .create_new(true)
                .write(true)
                .mode(0o600)
                .open(&ledger)
                .unwrap();
            if history == "shared" {
                std::fs::hard_link(&ledger, dir.join("other")).unwrap();
            }
        }
        runner.expect_run("pgid=", CmdOutput::success("9001"));
        runner.expect_run("lstart=", CmdOutput::success("Mon Sep 21 10:00:00 2026"));
        runner.expect_run(
            "command=",
            CmdOutput::success("xcodebuild test-without-building -destination id=AAAA-1111"),
        );
        let mut drivers = vec![];
        core::wait(
            &mut runner,
            child,
            Budgets {
                walk_seconds: 60,
                step_seconds: 10,
            },
            &mut |runner, pid| {
                let driver =
                    qaren::run::runner_driver(runner, pid, &request.target.device_id).unwrap();
                drivers.push(driver.pgid);
            },
        );
        assert_eq!(drivers, [9001]);
        assert_eq!(
            runner
                .calls
                .iter()
                .map(|call| call.program.as_str())
                .collect::<Vec<_>>(),
            ["node", "ps", "ps", "ps"],
            "even unlabelled launches in the wait loop must not reach a device"
        );
        let path = dir.join("recovery-watchdog.json");
        assert_eq!(path.exists(), armed);
        if armed {
            assert_eq!(path.metadata().unwrap().permissions().mode() & 0o777, 0o600);
            let clock: serde_json::Value =
                serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
            assert_eq!(clock["stepMs"], 10000);
            assert_eq!(clock["walkMs"], 60000);
            assert_eq!(clock["verdict"], "REFUSED");
            assert_eq!(clock["exit"], 4);
            let events = clock["events"].as_array().unwrap();
            assert_eq!(
                events
                    .iter()
                    .map(|e| e["kind"].as_str().unwrap())
                    .collect::<Vec<_>>(),
                ["wait", "admitted", "row", "driver", "result", "eof"]
            );
            let ticks: Vec<_> = events.iter().map(|e| e["host"].as_u64().unwrap()).collect();
            assert!(ticks[0] > 0 && ticks.windows(2).all(|p| p[0] <= p[1]));
        }
    }
}

fn request(dir: &Path) -> CoreRequest {
    let run = "check-20260921T100000Z";
    CoreRequest {
        run_id: run.into(),
        t0: 1_770_000_000_000,
        walk_budget_ms: 60_000,
        step_budget_ms: None,
        attach_budget_ms: 30_000,
        plan: "1. Tap \"Tasks\"\n".into(),
        prepared: serde_json::json!({"blocks": []}),
        preflight_calls: vec![],
        platform: "ios".into(),
        app_id: "com.rndevagent.testapp".into(),
        app_root: dir.to_path_buf(),
        own_blocks_only: false,
        run_dir: dir.to_path_buf(),
        lease: format!("{run}:abcdef0123456789"),
        login_block: None,
        video_policy: Default::default(),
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
            device_id: "AAAA-1111".into(),
            device_name: "qaren-check".into(),
            metro_port: 8791,
            metro_url_for_device: "http://127.0.0.1:8791".into(),
            worktree: dir.to_path_buf(),
            metro_bundle_requests: None,
            manifest_warm: None,
            warm_lane: false,
            android_launch_url: None,
            ios_physical: None,
        },
    }
}

// A protocol violation is not evidence that the walk exhausted its time.
#[test]
fn a_broken_wire_and_an_expired_walk_do_not_report_the_same_kill() {
    for (wire, kill) in [("invalid\n", "wire-kill"), ("", "watchdog-kill")] {
        let dir = common::temp_dir("fixture-kill");
        let request = request(&dir);
        let spec = core::spawn_spec(Path::new("node"), &dir, &dir, &request.lease, None);
        let mut runner = MockRunner::new();
        runner
            .environment
            .insert(SWITCH.into(), "private-setting".into());
        runner.expect_spawn_piped("walk.js", 9000, wire, None);
        let child = core::spawn(&mut runner, &spec, &dir.join("core.log"), &request).unwrap();
        std::fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .open(dir.join("recovery-sends.jsonl"))
            .unwrap();
        let outcome = core::wait(
            &mut runner,
            child,
            Budgets {
                walk_seconds: if wire.is_empty() { 0 } else { 60 },
                step_seconds: 10,
            },
            &mut |_, _| panic!("unexpected driver"),
        );
        assert!(outcome.failure.is_some());
        assert!(*runner.piped_killed[0].lock().unwrap());
        let clock: serde_json::Value =
            serde_json::from_slice(&std::fs::read(dir.join("recovery-watchdog.json")).unwrap())
                .unwrap();
        assert_eq!(clock["events"][1]["kind"], kill);
        assert_eq!(clock["verdict"], outcome.ledger.verdict);
    }
}
