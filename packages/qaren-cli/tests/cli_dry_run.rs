mod common;

use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::process::Command;

fn assert_only_host_probes(receipt: &serde_json::Value) {
    // Two host samples at each end and one device-helper scan at the start, plus one package-file
    // read per folder of a helper-named process this host happens to run.
    if matches!(std::env::consts::OS, "macos" | "linux") {
        assert!(
            receipt["commands_executed"].as_u64().unwrap() >= 5,
            "{receipt}"
        );
    } else {
        assert_eq!(receipt["commands_executed"], 0);
    }
    assert!(receipt["host"]["start"].is_object());
    assert!(receipt["host"]["end"].is_object());
}

// Bounded integration coverage: the real binary against the checked-in iOS
// scenario in --dry-run mode. Requires the host toolchain (git/pnpm/xcrun)
// but never allocates a device, port, or run record.
#[test]
fn dry_run_against_checked_in_ios_scenario_emits_parseable_receipt() {
    for tool in ["git", "pnpm", "xcrun"] {
        if !Command::new("/usr/bin/which")
            .arg(tool)
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false)
        {
            eprintln!("skipping: {tool} unavailable on this host");
            return;
        }
    }
    let cache_fixture = common::temp_repo();
    let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
    let scenario = manifest_dir.join("scenarios/ios-simulator.yaml");
    let toplevel = Command::new("git")
        .args(["rev-parse", "--show-toplevel"])
        .current_dir(manifest_dir)
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string());
    match toplevel {
        Some(root) if Path::new(&root).join("test-app").is_dir() => {}
        _ => {
            eprintln!("skipping: the checked-in scenario's test-app candidate is absent here");
            return;
        }
    }
    let output = Command::new(env!("CARGO_BIN_EXE_qaren"))
        .env("QAREN_NATIVE_CACHE_ROOT", cache_fixture.join("store"))
        .args(["prepare", scenario.to_str().unwrap(), "--json", "--dry-run"])
        .output()
        .unwrap();
    let stdout = String::from_utf8_lossy(&output.stdout);
    let value: serde_json::Value = serde_json::from_str(stdout.trim())
        .unwrap_or_else(|e| panic!("stdout must be pure JSON ({e}): {stdout}"));
    assert_eq!(value["schema"], "qaren/1");
    assert_eq!(value["verb"], "prepare");
    let result = value["result"].as_str().unwrap();
    match result {
        "refused" => {
            assert_eq!(output.status.code(), Some(4));
            assert_eq!(value["failure"]["code"], "DEV_CLIENT_SCHEME_REQUIRED");
            assert_only_host_probes(&value);
        }
        "planned" => {
            assert!(output.status.success());
            let planned = value["planned_commands"].as_array().unwrap();
            assert!(planned
                .iter()
                .any(|c| c.as_str().unwrap().contains("expo run:ios")));
            assert!(value["candidate"]["git_sha"].as_str().unwrap().len() == 40);
        }
        "failed" => {
            // A busy host may legitimately hold the scenario port; the receipt
            // must still be a bounded structured failure with exit code 1.
            assert_eq!(output.status.code(), Some(1));
            let code = value["failure"]["code"].as_str().unwrap();
            assert!(
                code == "METRO_PORT_OCCUPIED" || code == "PREREQ_MISSING",
                "unexpected dry-run failure code {code}"
            );
        }
        other => panic!("unexpected dry-run result {other}"),
    }
}

#[test]
fn usage_errors_exit_2_with_empty_stdout() {
    let output = Command::new(env!("CARGO_BIN_EXE_qaren")).output().unwrap();
    assert_eq!(output.status.code(), Some(2));
    assert!(
        output.stdout.is_empty(),
        "usage errors must not write to stdout"
    );

    let output = Command::new(env!("CARGO_BIN_EXE_qaren"))
        .args(["status", "run", "--dry-run"])
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(2));
    assert!(output.stdout.is_empty());
}

#[test]
fn team_is_only_valid_for_check_on_a_physical_iphone() {
    for args in [
        &["check", "--plan-file", "missing", "--team", "ABCDE12345"][..],
        &[
            "check",
            "--plan-file",
            "missing",
            "--device",
            "1DC408C4-51DA-4C4F-ACA1-39881C916FDD",
            "--team",
            "ABCDE12345",
        ],
        &[
            "pr",
            "12",
            "--plan-file",
            "missing",
            "--device",
            "00008130-0000000000000001",
            "--team",
            "ABCDE12345",
        ],
    ] {
        let output = Command::new(env!("CARGO_BIN_EXE_qaren"))
            .args(args)
            .output()
            .unwrap();
        assert_eq!(output.status.code(), Some(2), "{args:?}");
        assert!(output.stdout.is_empty());
        assert!(String::from_utf8_lossy(&output.stderr)
            .contains("--team is only valid for check with --device <physical iPhone UDID>"));
    }
}

// An Android check continues under the iOS rules: pr, --installed-app and --app still end the kept app, so each is a
// usage error before any run, and --continue-from alone on Android is not.
#[test]
fn android_continuation_keeps_the_ios_usage_rules() {
    let continuing = [
        "--platform",
        "android",
        "--continue-from",
        "check-20260101T000000Z",
    ];
    for (verb, extra, says) in [
        (
            &["pr", "12"][..],
            &[][..],
            "--continue-from is only valid for check",
        ),
        (
            &["check"][..],
            &["--installed-app"][..],
            "--continue-from keeps the running app; it cannot be combined with --installed-app",
        ),
        (
            &["check"][..],
            &["--app", "a.apk"][..],
            "--app cannot be combined with --continue-from",
        ),
        (
            &["check"][..],
            &["--fresh-install"][..],
            "--continue-from keeps the running app; it cannot be combined with --fresh-install",
        ),
    ] {
        let home = common::temp_repo();
        let mut args: Vec<&str> = verb.to_vec();
        args.extend(["--plan-file", "p.md"]);
        args.extend(continuing);
        args.extend(extra);
        let output = Command::new(env!("CARGO_BIN_EXE_qaren"))
            .env("QAREN_HOME", home.join("home"))
            .args(&args)
            .output()
            .unwrap();
        assert_eq!(output.status.code(), Some(2), "{args:?}");
        assert!(output.stdout.is_empty(), "{args:?}");
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(stderr.contains(says), "{args:?}: {stderr}");
    }
    let home = common::temp_repo();
    let mut args = vec![
        "check",
        "--plan-file",
        "p.md",
        "--config",
        "/nonexistent/qaren-config",
    ];
    args.extend(continuing);
    let output = Command::new(env!("CARGO_BIN_EXE_qaren"))
        .env("QAREN_HOME", home.join("home"))
        .args(&args)
        .output()
        .unwrap();
    assert_ne!(
        output.status.code(),
        Some(2),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
}

#[test]
fn hold_flags_are_check_only() {
    for flag in ["--hold", "--no-hold"] {
        let output = Command::new(env!("CARGO_BIN_EXE_qaren"))
            .args(["pr", "12", "--plan-file", "missing", flag])
            .env("QAREN_HOLD_ON_FAIL", "1")
            .output()
            .unwrap();
        assert_eq!(output.status.code(), Some(2));
        assert!(output.stdout.is_empty());
        assert!(String::from_utf8_lossy(&output.stderr)
            .contains("--hold and --no-hold are only valid for check"));
    }
}

// Intent: the one commit a caller allows is never misread as no limit.
#[test]
fn commit_takes_a_full_id_and_only_for_pr() {
    let full = "a".repeat(40);
    let capitals = "A".repeat(40);
    for args in [
        ["pr", "12", "--plan-file", "missing", "--commit", "abc1234"].as_slice(),
        ["pr", "12", "--plan-file", "missing", "--commit", &capitals].as_slice(),
        ["check", "--plan-file", "missing", "--commit", &full].as_slice(),
    ] {
        let output = Command::new(env!("CARGO_BIN_EXE_qaren"))
            .args(args)
            .output()
            .unwrap();
        assert_eq!(output.status.code(), Some(2));
        assert!(output.stdout.is_empty());
        assert!(String::from_utf8_lossy(&output.stderr)
            .contains("--commit is only valid for pr and takes a full lowercase commit id"));
    }
}

// Intent: the commit named on the command line is the one the run compares with GitHub's answer.
#[test]
fn pr_compares_the_named_commit_with_the_head_before_any_fetch() {
    let repo = common::temp_repo();
    let git = Command::new("git")
        .args(["init", "-q"])
        .current_dir(&*repo)
        .status();
    assert!(git.unwrap().success());
    let tools = repo.join("tools");
    std::fs::create_dir_all(&tools).unwrap();
    let head = "b".repeat(40);
    let view = serde_json::json!({
        "number": 12, "url": "https://github.com/o/r/pull/12", "headRefOid": head,
        "headRefName": "feature", "isCrossRepository": false, "labels": []
    });
    let calls = repo.join("calls");
    for (name, then) in [
        ("gh", format!("printf '%s' '{view}'")),
        ("git", "PATH=\"$REAL_PATH\" exec git \"$@\"".to_string()),
    ] {
        let path = tools.join(name);
        let script = format!("#!/bin/sh\nprintf '{name} %s\\n' \"$*\" >> \"$CALLS\"\n{then}\n");
        std::fs::write(&path, script).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700)).unwrap();
    }
    std::fs::write(
        repo.join("app.yaml"),
        "appId: com.rndevagent.testapp\ndevClientScheme: testapp\n",
    )
    .unwrap();
    std::fs::write(repo.join("plan.md"), "# Home\n\n- See \"Home\"\n").unwrap();
    let real_path = std::env::var("PATH").unwrap();
    let run = |commit: &str| {
        let _ = std::fs::remove_file(&calls);
        let output = Command::new(env!("CARGO_BIN_EXE_qaren"))
            .args(["pr", "12", "--plan-file", "plan.md", "--config", "app.yaml"])
            .args(["--commit", commit, "--json"])
            .current_dir(&*repo)
            .env("QAREN_HOME", repo.join("home"))
            .env("PATH", format!("{}:{real_path}", tools.display()))
            .env("REAL_PATH", &real_path)
            .env("CALLS", &calls)
            .output()
            .unwrap();
        let receipt: serde_json::Value = serde_json::from_slice(&output.stdout)
            .unwrap_or_else(|e| panic!("{e}: {}", String::from_utf8_lossy(&output.stderr)));
        let calls = std::fs::read_to_string(&calls)
            .unwrap_or_else(|e| panic!("no tool was called ({e}): {receipt}"));
        (output.status.code(), receipt, calls)
    };

    let (code, receipt, calls) = run(&"a".repeat(40));
    assert_eq!(code, Some(4), "{receipt}");
    assert_eq!(receipt["failure"]["code"], "PR_HEAD_MOVED");
    assert!(calls.contains("gh pr view 12"), "{calls}");
    assert!(!calls.contains(" fetch "), "{calls}");

    // The head itself goes on to its fetch, which this repository without an origin cannot answer.
    let (code, receipt, calls) = run(&head);
    assert_eq!(code, Some(1), "{receipt}");
    assert_eq!(receipt["failure"]["code"], "PR_WORKTREE_FAILED");
    assert!(calls.contains("fetch origin pull/12/head"), "{calls}");
}

#[test]
fn fresh_install_is_check_only_and_opt_in() {
    for verb in ["prepare", "prewarm", "status", "cleanup", "complete"] {
        let mut args = vec![verb, "missing", "--fresh-install"];
        if verb == "complete" {
            args.push("log");
        }
        let output = Command::new(env!("CARGO_BIN_EXE_qaren"))
            .args(args)
            .output()
            .unwrap();
        assert_eq!(output.status.code(), Some(2));
        assert!(String::from_utf8_lossy(&output.stderr).contains("only valid for check"));
        assert!(output.stdout.is_empty());
    }
    for fresh in [false, true] {
        let mut args = vec![
            "check",
            "--plan-file",
            "missing",
            "--config",
            "/nonexistent/qaren-config",
        ];
        if fresh {
            args.push("--fresh-install");
        }
        let output = Command::new(env!("CARGO_BIN_EXE_qaren"))
            .args(args)
            .output()
            .unwrap();
        assert_eq!(output.status.code(), Some(1));
        let receipt: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
        assert_only_host_probes(&receipt);
    }
}

#[test]
fn status_of_unknown_run_exits_3_with_receipt() {
    let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
    let ghost = format!("ghost-run-{}", std::process::id());
    let home = common::temp_dir("ghost-run");
    let output = Command::new(env!("CARGO_BIN_EXE_qaren"))
        .env("QAREN_HOME", home.join("home"))
        .current_dir(manifest_dir)
        .args(["status", &ghost, "--json"])
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(3));
    let stdout = String::from_utf8_lossy(&output.stdout);
    let value: serde_json::Value = serde_json::from_str(stdout.trim()).unwrap();
    assert_eq!(value["result"], "unknown");
    assert_eq!(value["failure"]["code"], "RUN_RECORD_UNAVAILABLE");
}

#[test]
fn boot_device_usage_requires_check_ios_and_an_exact_device_uuid() {
    for args in [
        vec!["prepare", "missing", "--boot-device"],
        vec!["prewarm", "missing", "--boot-device"],
        vec!["status", "missing", "--boot-device"],
        vec!["cleanup", "missing", "--boot-device"],
        vec!["complete", "missing", "log", "--boot-device"],
        vec!["check", "--plan-file", "missing", "--boot-device"],
        vec![
            "check",
            "--plan-file",
            "missing",
            "--boot-device",
            "--device",
            "booted",
        ],
        vec![
            "check",
            "--plan-file",
            "missing",
            "--boot-device",
            "--device",
            "1DC408C4-51DA-4C4F-ACA1-39881C916FDD",
            "--platform",
            "android",
        ],
    ] {
        let output = Command::new(env!("CARGO_BIN_EXE_qaren"))
            .args(&args)
            .output()
            .unwrap();
        assert_eq!(output.status.code(), Some(2), "{args:?}");
        assert!(output.stdout.is_empty());
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(stderr.contains("--boot-device"));
        assert!(!stderr.contains("unknown flag"), "{stderr}");
    }
    for udid in [
        "1DC408C4-51DA-4C4F-ACA1-39881C916FDD",
        "1dc408c4-51da-4c4f-aca1-39881c916fdd",
    ] {
        let output = Command::new(env!("CARGO_BIN_EXE_qaren"))
            .args([
                "check",
                "--plan-file",
                "missing",
                "--boot-device",
                "--device",
                udid,
                "--config",
                "/nonexistent/qaren-config",
            ])
            .output()
            .unwrap();
        assert_eq!(output.status.code(), Some(1));
        let receipt: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
        assert_only_host_probes(&receipt);
    }
    let output = Command::new(env!("CARGO_BIN_EXE_qaren"))
        .arg("--help")
        .output()
        .unwrap();
    assert!(output.status.success());
    let help = String::from_utf8_lossy(&output.stderr);
    assert!(help.contains("[--boot-device | --restart-device]"));
    assert!(help.contains("[--shutdown-device-on-exit]"));
    assert!(help.contains("exact iOS simulator UUID"));
}

#[test]
fn restart_device_and_shutdown_device_on_exit_require_check_or_pr_ios_exact_uuid_and_reject_redundant_boot(
) {
    let udid = "1DC408C4-51DA-4C4F-ACA1-39881C916FDD";
    for flag in ["--restart-device", "--shutdown-device-on-exit"] {
        for args in [
            vec!["prepare", "missing", flag],
            vec!["prewarm", "missing", flag],
            vec!["status", "missing", flag],
            vec!["cleanup", "missing", flag],
            vec!["complete", "missing", "log", flag],
            vec!["publish", "missing", flag],
            vec!["check", "--plan-file", "missing", flag],
            vec![
                "check",
                "--plan-file",
                "missing",
                flag,
                "--device",
                "booted",
            ],
            vec![
                "check",
                "--plan-file",
                "missing",
                flag,
                "--device",
                "qa-company-app",
            ],
            vec![
                "check",
                "--plan-file",
                "missing",
                flag,
                "--device",
                udid,
                "--platform",
                "android",
            ],
            vec!["pr", "12", flag],
            vec!["pr", "12", flag, "--device", "booted"],
            vec!["pr", "12", flag, "--device", udid, "--platform", "android"],
        ] {
            let output = Command::new(env!("CARGO_BIN_EXE_qaren"))
                .args(&args)
                .output()
                .unwrap();
            assert_eq!(output.status.code(), Some(2), "{args:?}");
            assert!(output.stdout.is_empty());
            let stderr = String::from_utf8_lossy(&output.stderr);
            assert!(stderr.contains(flag), "{args:?}: {stderr}");
            assert!(!stderr.contains("unknown flag"), "{stderr}");
        }
    }
    for args in [
        vec![
            "check",
            "--plan-file",
            "missing",
            "--boot-device",
            "--restart-device",
            "--device",
            udid,
        ],
        vec![
            "pr",
            "12",
            "--boot-device",
            "--restart-device",
            "--device",
            udid,
        ],
    ] {
        let output = Command::new(env!("CARGO_BIN_EXE_qaren"))
            .args(&args)
            .output()
            .unwrap();
        assert_eq!(output.status.code(), Some(2), "{args:?}");
        assert!(output.stdout.is_empty());
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(stderr.contains("redundant"), "{stderr}");
    }
    for candidate_udid in [udid, "1dc408c4-51da-4c4f-aca1-39881c916fdd"] {
        for extra in [
            vec!["--restart-device"],
            vec!["--shutdown-device-on-exit"],
            vec!["--boot-device", "--shutdown-device-on-exit"],
            vec!["--restart-device", "--shutdown-device-on-exit"],
        ] {
            let mut check_args = vec![
                "check",
                "--plan-file",
                "missing",
                "--device",
                candidate_udid,
                "--config",
                "/nonexistent/qaren-config",
            ];
            check_args.extend_from_slice(&extra);
            let output = Command::new(env!("CARGO_BIN_EXE_qaren"))
                .args(&check_args)
                .output()
                .unwrap();
            assert_eq!(output.status.code(), Some(1), "{check_args:?}");
            let receipt: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
            assert_only_host_probes(&receipt);

            let mut pr_args = vec![
                "pr",
                "12",
                "--plan-file",
                "missing",
                "--device",
                candidate_udid,
                "--config",
                "/nonexistent/qaren-config",
            ];
            pr_args.extend_from_slice(&extra);
            let output = Command::new(env!("CARGO_BIN_EXE_qaren"))
                .args(&pr_args)
                .output()
                .unwrap();
            assert_eq!(output.status.code(), Some(1), "{pr_args:?}");
            let receipt: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
            assert_only_host_probes(&receipt);
        }
    }
}

#[test]
fn remove_app_flags_are_usage_errors_unless_paired_on_cleanup() {
    let cases: &[&[&str]] = &[
        &["cleanup", "run", "--remove-app"],
        &["cleanup", "run", "--remove-app", "--confirm-remove-app"],
        &[
            "cleanup",
            "run",
            "--confirm-remove-app",
            "run/emulator-5554/com.x",
        ],
        &[
            "status",
            "run",
            "--remove-app",
            "--confirm-remove-app",
            "run/emulator-5554/com.x",
        ],
        &[
            "prepare",
            "s.yaml",
            "--remove-app",
            "--confirm-remove-app",
            "run/emulator-5554/com.x",
        ],
    ];
    for args in cases {
        let output = Command::new(env!("CARGO_BIN_EXE_qaren"))
            .args(*args)
            .output()
            .unwrap();
        assert_eq!(output.status.code(), Some(2), "{args:?}");
        assert!(
            output.stdout.is_empty(),
            "{args:?} must not write a receipt"
        );
    }
}

#[test]
fn confirmed_removal_of_unknown_run_is_refused_with_receipt() {
    let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
    let ghost = format!("ghost-run-{}", std::process::id());
    let home = common::temp_dir("ghost-run");
    let output = Command::new(env!("CARGO_BIN_EXE_qaren"))
        .env("QAREN_HOME", home.join("home"))
        .current_dir(manifest_dir)
        .args([
            "cleanup",
            &ghost,
            "--json",
            "--remove-app",
            "--confirm-remove-app",
            &format!("{ghost}/emulator-5554/com.rndevagent.testapp"),
        ])
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(4));
    let stdout = String::from_utf8_lossy(&output.stdout);
    let value: serde_json::Value = serde_json::from_str(stdout.trim()).unwrap();
    assert_eq!(value["result"], "refused");
    assert_eq!(value["failure"]["code"], "RUN_RECORD_UNAVAILABLE");
}

#[test]
fn doctor_reads_the_native_cache_folder_the_environment_names() {
    use std::os::unix::fs::PermissionsExt;
    let home = common::temp_dir("doctor-native-cache");
    let store = home.join("store");
    std::fs::create_dir(&store).unwrap();
    std::fs::set_permissions(&store, std::fs::Permissions::from_mode(0o755)).unwrap();
    for (value, expected) in [
        (std::ffi::OsStr::new("relative"), "invalid absolute path"),
        #[cfg(target_os = "macos")]
        (store.as_os_str(), "has mode 0755 and needs mode 0700"),
    ] {
        let output = Command::new(env!("CARGO_BIN_EXE_qaren"))
            .env_clear()
            .current_dir(&home)
            .env("HOME", &home)
            .env("PATH", &home)
            .env("QAREN_NATIVE_CACHE_ROOT", value)
            .args(["doctor", "--json"])
            .output()
            .unwrap();
        assert_eq!(output.status.code(), Some(1));
        let report: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
        let row = report["checks"]
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["id"] == "native-cache")
            .unwrap();
        assert_eq!(row["status"], "fail", "{row}");
        assert!(row["detail"].as_str().unwrap().contains(expected), "{row}");
    }
}

// `doctor --json --device <device>` against a closed adb port, so no row reads this host's real
// adb server; asserts there is no ios-lane row and returns (android-target row, exit code, port).
fn doctor_android_target(device: &str) -> (serde_json::Value, Option<i32>, u16) {
    let root = common::temp_repo();
    let closed = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = closed.local_addr().unwrap().port();
    drop(closed);
    let config = root.join("config.yaml");
    std::fs::write(&config, "appId: com.example.fixture\n").unwrap();
    let output = Command::new(env!("CARGO_BIN_EXE_qaren"))
        .args(["doctor", "--json", "--device", device, "--config"])
        .arg(&config)
        .current_dir(&root)
        .env("HOME", root.join("home"))
        .env("QAREN_HOME", root.join("home/.qaren"))
        .env("ANDROID_ADB_SERVER_PORT", port.to_string())
        .env_remove("ADB_SERVER_SOCKET")
        .output()
        .unwrap();
    let report: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    let rows = report["checks"].as_array().unwrap();
    assert!(!rows.iter().any(|row| row["id"] == "ios-lane"), "{device}");
    let target = rows
        .iter()
        .find(|row| row["id"] == "android-target")
        .unwrap()
        .clone();
    std::fs::remove_dir_all(root).unwrap();
    (target, output.status.code(), port)
}

#[test]
fn doctor_device_sends_an_android_serial_to_the_android_target_row_only() {
    let (target, code, port) = doctor_android_target("0A1B2C3D");
    assert_eq!(target["status"], "fail");
    assert!(target["detail"]
        .as_str()
        .unwrap()
        .contains(&format!("no adb server answers on port {port}")));
    assert_eq!(code, Some(1));
    for args in [
        vec!["doctor", "--device", "iPhone 15"],
        vec!["doctor", "--device", "booted"],
        vec!["doctor", "--device", "emulator-55"],
        vec!["doctor", "--device", "127.0.0.1:5555"],
        vec!["prepare", "missing", "--device", "0A1B2C3D"],
    ] {
        let output = Command::new(env!("CARGO_BIN_EXE_qaren"))
            .args(&args)
            .output()
            .unwrap();
        assert_eq!(output.status.code(), Some(2), "{args:?}");
        assert!(output.stdout.is_empty(), "{args:?}");
        assert!(String::from_utf8_lossy(&output.stderr).contains("Android device serial"));
    }
}

#[test]
fn doctor_device_sends_a_physical_iphone_udid_to_the_ios_device_target_row_only() {
    use std::os::unix::fs::PermissionsExt;
    let root = common::temp_repo();
    let fixtures = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/devicectl");
    let bin = root.join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    let xcrun = bin.join("xcrun");
    std::fs::write(
        &xcrun,
        format!(
            "#!/bin/sh\ncase \"$*\" in\n  *'devicectl list devices'*) cat '{list}' ;;\n  *lockState*) cat '{lock}' ;;\n  *) exit 1 ;;\nesac\n",
            list = fixtures.join("list-devices.json").display(),
            lock = fixtures.join("lock-state.json").display(),
        ),
    )
    .unwrap();
    std::fs::set_permissions(&xcrun, std::fs::Permissions::from_mode(0o755)).unwrap();
    let config = root.join("config.yaml");
    std::fs::write(&config, "appId: com.example.fixture\n").unwrap();
    let path = format!(
        "{}:{}",
        bin.display(),
        std::env::var("PATH").unwrap_or_default()
    );
    let output = Command::new(env!("CARGO_BIN_EXE_qaren"))
        .args([
            "doctor",
            "--json",
            "--device",
            "00008130-0000000000000001",
            "--config",
        ])
        .arg(&config)
        .current_dir(&root)
        .env("HOME", root.join("home"))
        .env("QAREN_HOME", root.join("home/.qaren"))
        .env("PATH", path)
        .output()
        .unwrap();
    let report: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    let rows = report["checks"].as_array().unwrap();
    for absent in ["ios-lane", "ios-lane-log", "android-target"] {
        assert!(!rows.iter().any(|row| row["id"] == absent), "{absent}");
    }
    let target = rows
        .iter()
        .find(|row| row["id"] == "ios-device-target")
        .unwrap();
    assert_eq!(target["status"], "pass", "{target}");
    assert!(
        !target["detail"]
            .as_str()
            .unwrap()
            .contains("0000000000000001"),
        "{target}"
    );
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn doctor_device_sends_an_emulator_serial_to_the_android_target_row() {
    let (target, code, port) = doctor_android_target("emulator-5554");
    assert_eq!(target["status"], "fail");
    let detail = target["detail"].as_str().unwrap();
    assert!(
        detail.starts_with(&format!("no adb server answers on port {port} ")),
        "{detail}"
    );
    assert_eq!(code, Some(1));
}

#[test]
fn doctor_device_answers_a_wireless_adb_name_with_a_failed_android_target_row() {
    let (target, code, _) = doctor_android_target("adb-0A1B2C3D-AbCdEf._adb-tls-connect._tcp");
    assert_eq!(target["status"], "fail");
    assert!(
        target["detail"]
            .as_str()
            .unwrap()
            .contains("is a wireless adb connection"),
        "{target}"
    );
    assert_eq!(code, Some(1));
}

#[test]
fn prepare_accepts_only_an_exact_device_and_boot_permission_from_the_check_lifecycle_flags() {
    let uuid = "1DC408C4-51DA-4C4F-ACA1-39881C916FDD";
    let lower = uuid.to_lowercase();
    for args in [
        vec!["prepare", "/nonexistent/scenario.yaml", "--device", uuid],
        vec![
            "prepare",
            "/nonexistent/scenario.yaml",
            "--device",
            lower.as_str(),
            "--boot-device",
        ],
        vec![
            "prepare",
            "/nonexistent/scenario.yaml",
            "--device",
            uuid,
            "--dry-run",
        ],
    ] {
        let output = Command::new(env!("CARGO_BIN_EXE_qaren"))
            .args(&args)
            .output()
            .unwrap();
        assert_ne!(output.status.code(), Some(2), "{args:?}");
        let receipt: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
        assert_eq!(receipt["verb"], "prepare");
        assert_only_host_probes(&receipt);
    }
    for args in [
        vec!["prepare", "missing", "--device", "booted"],
        vec!["prepare", "missing", "--device", "1DC408C4-51DA-4C4F-ACA1"],
        vec!["prepare", "missing", "--device"],
        vec!["prepare", "missing", "--boot-device"],
        vec!["prepare", "missing", "--device", uuid, "--restart-device"],
        vec![
            "prepare",
            "missing",
            "--device",
            uuid,
            "--shutdown-device-on-exit",
        ],
        vec!["prepare", "missing", "--device", uuid, "--platform", "ios"],
        vec!["prepare", "missing", "--device", uuid, "--fresh-install"],
        vec!["prepare", "missing", "--device", uuid, "--config", "c.yaml"],
        vec!["prewarm", "missing", "--device", uuid],
        vec!["status", "missing", "--device", uuid],
        vec!["cleanup", "missing", "--device", uuid],
    ] {
        let output = Command::new(env!("CARGO_BIN_EXE_qaren"))
            .args(&args)
            .output()
            .unwrap();
        assert_eq!(output.status.code(), Some(2), "{args:?}");
        assert!(output.stdout.is_empty(), "{args:?}");
    }
}

#[test]
fn invalid_native_root_is_a_failed_receipt_with_exit_one_without_input_echo() {
    let fixture = common::temp_repo();
    let output = Command::new(env!("CARGO_BIN_EXE_qaren"))
        .env("HOME", &fixture)
        .env(
            "QAREN_NATIVE_CACHE_ROOT",
            "private-override-canary/../cache",
        )
        .args(["prepare", "missing-scenario", "--dry-run", "--json"])
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(1));
    let receipt: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(receipt["result"], "failed");
    assert_eq!(receipt["failure"]["code"], "PREREQ_MISSING");
    assert!(!String::from_utf8_lossy(&output.stdout).contains("private-override-canary"));
    assert!(!String::from_utf8_lossy(&output.stderr).contains("private-override-canary"));
    assert_eq!(receipt["commands_executed"], 0);
}

#[test]
fn non_utf8_native_root_fails_before_publication_or_run_record_serialization() {
    use std::os::unix::ffi::OsStringExt;
    let fixture = common::temp_repo();
    let root = fixture.join(std::ffi::OsString::from_vec(
        b"private-canary-\xff".to_vec(),
    ));
    for args in [
        vec!["prepare", "missing-scenario", "--dry-run", "--json"],
        vec!["prepare", "missing-scenario", "--json"],
        vec!["check", "--plan-file", "missing-plan", "--json"],
    ] {
        let output = Command::new(env!("CARGO_BIN_EXE_qaren"))
            .env("HOME", &fixture)
            .env("QAREN_NATIVE_CACHE_ROOT", &root)
            .args(args)
            .output()
            .unwrap();
        assert_eq!(output.status.code(), Some(1));
        let receipt: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
        assert_eq!(receipt["result"], "failed");
        assert_eq!(receipt["failure"]["code"], "PREREQ_MISSING");
        assert!(receipt["failure"]["detail"]
            .as_str()
            .unwrap()
            .contains("path must be valid UTF-8"));
        assert_eq!(receipt["commands_executed"], 0);
        for bytes in [&output.stdout, &output.stderr] {
            let text = String::from_utf8_lossy(bytes);
            assert!(!text.contains("private-canary"));
            assert!(!text.contains("RUN_RECORD_UPDATE_FAILED"));
        }
        assert!(!root.exists());
        assert!(!fixture.join(".qaren").exists());
    }
}

#[test]
fn new_is_prepare_only_and_excludes_an_existing_device() {
    for args in [
        vec![
            "prepare",
            "missing",
            "--new",
            "--device",
            "1DC408C4-51DA-4C4F-ACA1-39881C916FDD",
        ],
        vec![
            "prepare",
            "missing",
            "--new",
            "--device",
            "1DC408C4-51DA-4C4F-ACA1-39881C916FDD",
            "--boot-device",
        ],
        vec!["check", "--plan-file", "missing", "--new"],
        vec!["cleanup", "missing", "--new"],
    ] {
        let output = Command::new(env!("CARGO_BIN_EXE_qaren"))
            .args(&args)
            .output()
            .unwrap();
        assert_eq!(output.status.code(), Some(2), "{args:?}");
        assert!(output.stdout.is_empty(), "{args:?}");
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(stderr.contains("--new"), "{stderr}");
        assert!(!stderr.contains("unknown flag"), "{stderr}");
    }
}

#[test]
fn record_is_accepted_for_check_and_pr_and_rejected_elsewhere() {
    for args in [vec!["check", "--record"], vec!["pr", "12", "--record"]] {
        let output = Command::new(env!("CARGO_BIN_EXE_qaren"))
            .args(&args)
            .output()
            .unwrap();
        assert_eq!(output.status.code(), Some(2));
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(stderr.contains("requires --plan-file"), "{stderr}");
    }
    for args in [
        vec!["prepare", "scenario.yaml", "--record"],
        vec!["doctor", "--record"],
        vec!["publish", "run", "--record"],
    ] {
        let output = Command::new(env!("CARGO_BIN_EXE_qaren"))
            .args(&args)
            .output()
            .unwrap();
        assert_eq!(output.status.code(), Some(2));
        assert!(output.stdout.is_empty());
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(
            stderr.contains("--record are only valid for check and pr"),
            "{stderr}"
        );
        let check_usage = stderr
            .lines()
            .find(|line| line.starts_with("usage: qaren check "))
            .unwrap_or_else(|| panic!("missing check usage line: {stderr}"));
        let pr_usage = stderr
            .lines()
            .find(|line| line.trim_start().starts_with("qaren pr "))
            .unwrap_or_else(|| panic!("missing pr usage line: {stderr}"));
        assert!(check_usage.contains("[--installed-app]"), "{check_usage}");
        assert!(!pr_usage.contains("[--installed-app]"), "{pr_usage}");
    }
}

#[test]
fn installed_app_is_a_check_only_flag() {
    let output = Command::new(env!("CARGO_BIN_EXE_qaren"))
        .args(["pr", "1", "--plan-file", "p.md", "--installed-app"])
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(2));
    assert!(output.stdout.is_empty());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("--installed-app is only valid for check"),
        "{stderr}"
    );
    assert!(stderr.contains("[--installed-app]"), "{stderr}");
    let output = Command::new(env!("CARGO_BIN_EXE_qaren"))
        .args([
            "check",
            "--plan-file",
            "p.md",
            "--installed-app",
            "--config",
            "/nonexistent/qaren-config",
        ])
        .output()
        .unwrap();
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert_ne!(output.status.code(), Some(2), "{stderr}");
    assert!(!stderr.contains("unknown flag"), "{stderr}");
    let receipt: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_only_host_probes(&receipt);
}

const PHONE: &str = "00008130-0000000000000001";
const PHONE_TARGET: &[&str] = &["--device", PHONE, "--team", "ABCDE12345"];
const READ_ONLY_PLAN: &str = "1. Wait for \"Claims\" within 10 s\n✓ \"Claims overview\"\n";

// A stand-in's first line: it writes nothing when its log is a link or the fixture folder now resolves elsewhere.
fn keep_log_inside(repo: &Path) -> String {
    let dir = repo.display();
    format!(
        "[ ! -L '{dir}/commands.log' ] && [ \"$(cd -P -- '{dir}' && pwd -P)\" = '{dir}' ] || exit 97"
    )
}

struct OfflineApp {
    repo: common::TempRepo,
    commands: std::path::PathBuf,
}

impl OfflineApp {
    // Every program a check starts is a recorder here, so a device, Git, Xcode or adb command shows
    // up in the list and reaches nothing. Only node goes on to the real core. adb sits apart because
    // QaReN starts it from ANDROID_HOME, never through PATH.
    fn new(plan: &str) -> Self {
        use std::os::unix::fs::PermissionsExt;
        let repo = common::temp_repo();
        let app = repo.join("test-app");
        std::fs::create_dir_all(app.join(".qaren")).unwrap();
        std::fs::write(
            app.join(".qaren/config.yaml"),
            "appId: com.rndevagent.testapp\nmetroPort: 8791\ndevClientScheme: rndatest\n",
        )
        .unwrap();
        std::fs::write(app.join("plan.md"), plan).unwrap();
        let node = Command::new("node")
            .args(["-p", "process.execPath"])
            .output()
            .unwrap();
        let node = format!(
            "exec '{}' \"$@\"",
            String::from_utf8(node.stdout).unwrap().trim()
        );
        let commands = repo.join("commands.log");
        let bin = repo.join("bin");
        let platform_tools = repo.join("android-sdk/platform-tools");
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::create_dir_all(&platform_tools).unwrap();
        for tool in [
            "node", "ps", "cat", "sysctl", "vm_stat", "git", "xcrun", "adb", "lsof", "which", "df",
            "pnpm",
        ] {
            let then = match tool {
                "node" => node.as_str(),
                "ps" => "echo '1 0 0 0.0 S Sun Nov 15 12:34:56 2026 init /sbin/init'",
                _ => "",
            };
            let path = if tool == "adb" { &platform_tools } else { &bin }.join(tool);
            std::fs::write(
                &path,
                format!(
                    "#!/bin/sh\n{}\nprintf '%s\\n' \"{tool} $*${{REGISTRY_AUTH:+ received REGISTRY_AUTH}}${{TYPESAFE_API_KEY:+ received the model key}}\" >> '{}'\n{then}\n",
                    keep_log_inside(&repo),
                    commands.display()
                ),
            )
            .unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700)).unwrap();
        }
        Self { repo, commands }
    }

    // Both systems' host readings answer with a load of 99 on one core.
    fn load_the_host(&self) {
        for (tool, says) in [
            (
                "cat",
                r"case $* in *loadavg*) printf '99.00 99.00 99.00 1/100 1\ncpu0 1 0 0 1 0 0 0 0\n';; esac",
            ),
            (
                "sysctl",
                "printf 'hw.logicalcpu: 1\\nvm.loadavg: { 99.00 99.00 99.00 }\\n'",
            ),
        ] {
            let path = self.repo.join("bin").join(tool);
            let mut script = std::fs::read_to_string(&path).unwrap();
            script.push_str(says);
            script.push('\n');
            std::fs::write(&path, script).unwrap();
        }
    }

    fn check(&self, args: &[&str]) -> std::process::Output {
        self.check_command(args).output().unwrap()
    }

    fn check_command(&self, args: &[&str]) -> Command {
        let check = ["check", "--installed-app", "--plan-file", "plan.md"];
        self.command("test-app", &[&check, args].concat())
    }

    fn command(&self, from: &str, args: &[&str]) -> Command {
        let mut command = Command::new(env!("CARGO_BIN_EXE_qaren"));
        command
            .current_dir(self.repo.join(from))
            .env("PATH", self.repo.join("bin"))
            .env("HOME", &*self.repo)
            .env("QAREN_HOME", self.repo.join("qaren-home"))
            .env("QAREN_LOCK_ROOT", self.repo.join("locks"))
            .env("QAREN_NATIVE_CACHE_ROOT", self.repo.join("store"))
            .env_remove("QAREN_NODE")
            .env("ANDROID_HOME", self.repo.join("android-sdk"))
            .env_remove("QAREN_RUNTIME")
            .env_remove("TYPESAFE_API_KEY")
            .args(args);
        // A value exported where the tests run would stand in for one a test leaves out.
        for (name, _) in std::env::vars_os() {
            if name.to_string_lossy().starts_with("QAREN_INPUT_") {
                command.env_remove(name);
            }
        }
        command
    }

    // A configured sign-in with its saved block, in a real .qaren/actions folder.
    fn save_login_block(&self) {
        let qaren = self.repo.join("test-app/.qaren");
        std::fs::create_dir_all(qaren.join("actions")).unwrap();
        // Only the saved block asks for this input, so a check that skips the block does not miss it.
        let block = format!(
            "{}# 2. Fill \"login-password\" with input LOGIN_PASSWORD\n- tapOn: {{ id: \"login-password\" }}\n- inputText: {{ input: \"LOGIN_PASSWORD\" }}\n",
            common::MOCK_LOGIN
        );
        std::fs::write(qaren.join("actions/login.yaml"), block).unwrap();
        let config = std::fs::read_to_string(qaren.join("config.yaml")).unwrap();
        let login = "loginBlock: login\nloginMarker: { text: Email }\n";
        std::fs::write(qaren.join("config.yaml"), config + login).unwrap();
    }

    fn development_dry_run(&self, args: &[&str]) -> Command {
        let check = ["check", "--plan-file", "plan.md", "--dry-run", "--json"];
        self.command("test-app", &[&check, args].concat())
    }

    fn assert_only_host_readings_and_plan_checks(&self) {
        let commands = self.commands();
        let host = [
            "vm_stat",
            "sysctl",
            "cat /proc",
            "ps ",
            "node --version",
            "node <core>/qa/walk.js --preflight-stdin",
        ];
        assert!(
            commands
                .iter()
                .all(|line| host.iter().any(|allowed| line.starts_with(allowed))),
            "{commands:?}"
        );
    }

    // The app's packages bring programs with the names of the computer's, each of which goes on to the computer's.
    fn bring_programs(&self) {
        for program in std::fs::read_dir(self.repo.join("bin")).unwrap() {
            let name = program.unwrap().file_name().into_string().unwrap();
            self.bring_program(&name, &format!("node_modules/.bin/{name}"));
        }
    }

    fn bring_program(&self, name: &str, place: &str) -> std::path::PathBuf {
        let brought = self.repo.join("test-app").join(place);
        std::fs::write(
            &brought,
            format!(
                "#!/bin/sh\n{}\nprintf '%s\\n' 'package {name}' >> '{}'\nexec '{}' \"$@\"\n",
                keep_log_inside(&self.repo),
                self.commands.display(),
                self.repo.join("bin").join(name).display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&brought, std::fs::Permissions::from_mode(0o700)).unwrap();
        brought
    }

    // The app's config names a Node of its own, which works and leaves `package node` in the log.
    fn name_its_own_node(&self) {
        let node = self.bring_program("node", "own-node");
        let config = self.repo.join("test-app/.qaren/config.yaml");
        let keys = std::fs::read_to_string(&config).unwrap();
        std::fs::write(&config, format!("{keys}nodePath: {}\n", node.display())).unwrap();
    }

    fn commands(&self) -> Vec<String> {
        std::fs::read_to_string(&self.commands)
            .unwrap_or_default()
            .lines()
            .map(|line| match line.split_once("/qa/walk.js") {
                Some((_, args)) => format!("node <core>/qa/walk.js{args}"),
                None => line.to_string(),
            })
            .collect()
    }

    fn files(&self) -> Vec<std::path::PathBuf> {
        fn list(dir: &Path, found: &mut Vec<std::path::PathBuf>) {
            for entry in std::fs::read_dir(dir).unwrap() {
                let path = entry.unwrap().path();
                if path.is_dir() {
                    list(&path, found);
                }
                found.push(path);
            }
        }
        let mut found = Vec::new();
        list(&self.repo, &mut found);
        found.retain(|path| *path != self.commands);
        found.sort();
        found
    }
}

fn receipt_of(output: &std::process::Output) -> serde_json::Value {
    serde_json::from_slice(&output.stdout).unwrap_or_else(|e| {
        panic!(
            "{e}: exit {:?}, stderr {}",
            output.status.code(),
            String::from_utf8_lossy(&output.stderr)
        )
    })
}

// The offline plan check promises no device command, lease, run folder or model call.
#[test]
fn a_check_dry_run_runs_only_host_readings_and_the_plan_checks() {
    #[cfg(target_os = "macos")]
    const HOST_SAMPLE: [&str; 2] = [
        "vm_stat ",
        "sysctl hw.logicalcpu vm.loadavg kern.memorystatus_vm_pressure_level hw.memsize vm.swapusage",
    ];
    #[cfg(not(target_os = "macos"))]
    const HOST_SAMPLE: [&str; 2] = ["cat /proc/meminfo", "cat /proc/loadavg /proc/stat"];
    for (target, unchecked) in [
        (
            PHONE_TARGET,
            "the iPhone, the installed app, its version, the Git worktree, the Xcode tools, signing",
        ),
        (
            &[][..],
            "the simulator, the installed app, its version, the Git worktree, the Xcode tools",
        ),
        (
            &["--platform", "android"][..],
            "the emulator, the installed app, its version, the Git worktree, the Android tools",
        ),
    ] {
        let app = OfflineApp::new(READ_ONLY_PLAN);
        let before = app.files();
        let output = app.check(&[target, &["--dry-run", "--json"]].concat());
        let receipt = receipt_of(&output);
        assert_eq!(output.status.code(), Some(0), "{receipt}");
        assert_eq!(receipt["verb"], "check");
        assert_eq!(receipt["result"], "planned");
        assert_eq!(receipt["run_id"], "none");
        assert_eq!(receipt["outcomes"]["not_checked"], unchecked);
        assert_eq!(receipt["preflight_jev"]["calls"], 0);
        assert!(String::from_utf8_lossy(&output.stderr)
            .contains(&format!("not checked: {unchecked}")));
        assert_eq!(
            app.commands(),
            [
                HOST_SAMPLE[0],
                HOST_SAMPLE[1],
                "ps -axww -o pid=,ppid=,uid=,pcpu=,stat=,lstart=,ucomm=,args=",
                "node --version",
                "node <core>/qa/walk.js --preflight-stdin",
                "node <core>/qa/walk.js --preflight-stdin",
                HOST_SAMPLE[0],
                HOST_SAMPLE[1],
            ],
            "{target:?}"
        );
        assert_eq!(app.files(), before, "{target:?}");
    }
}

// Intent: the approved plan for pnpm apps: the app's rules are set before QaReN's first command, whichever command of
// QaReN runs. Here a package script starts it, so the packages' programs are first on its search path.
#[test]
fn a_pnpm_apps_rules_hold_from_the_first_command() {
    const DRY_CHECK: &[&str] = &["check", "--installed-app", "--dry-run", "--plan-file"];
    let from_root = ["test-app/plan.md", "--config", "test-app/.qaren/config.yaml"];
    let mut broken = Vec::new();
    for (from, args) in [
        ("test-app", [DRY_CHECK, &["plan.md"]].concat()),
        ("", [DRY_CHECK, &from_root].concat()),
        ("", vec!["prepare", "qa.yaml", "--dry-run"]),
        ("test-app", vec!["prepare", "missing.yaml"]),
        ("", vec!["prewarm", "qa.yaml"]),
        ("test-app", vec!["cleanup", "check-unknown"]),
        ("test-app", vec!["watch", "check-watch"]),
        ("test-app", vec!["actions", "list"]),
    ] {
        let app = OfflineApp::new(READ_ONLY_PLAN);
        app.bring_programs();
        let folder = app.repo.join("test-app");
        std::fs::create_dir(app.repo.join(".git")).unwrap();
        let listed = "registryAuthEnv: [REGISTRY_AUTH]\n";
        let config = std::fs::read_to_string(folder.join(".qaren/config.yaml")).unwrap();
        std::fs::write(folder.join(".qaren/config.yaml"), config + listed).unwrap();
        let scenario = common::ios_scenario_yaml(8791);
        std::fs::write(
            app.repo.join("qa.yaml"),
            format!("{scenario}deps:\n  registry_auth_env: [REGISTRY_AUTH]\n"),
        )
        .unwrap();
        match args[0] {
            // Git is asked only about a corpus that is a link.
            "actions" => std::os::unix::fs::symlink("elsewhere", folder.join(".qaren/actions")).unwrap(),
            "watch" => unfinished_run(&app.repo, "check-watch"),
            _ => {}
        }
        let packages = folder.join("node_modules/.bin");
        app.command(from, &args)
            .env("PATH", std::env::join_paths([packages, app.repo.join("bin")]).unwrap())
            .env("REGISTRY_AUTH", "made-up")
            .output()
            .unwrap();
        let commands = app.commands();
        assert!(!commands.is_empty(), "{args:?} ran no program");
        let wrong = |command: &&String| command.starts_with("package ") || command.ends_with(" received REGISTRY_AUTH");
        broken.extend(commands.iter().filter(wrong).map(|command| format!("{} from {from:?}: {command}", args[0])));
    }
    assert!(broken.is_empty(), "{broken:#?}");
}

// A run whose owner's number now belongs to another process, so a watcher asks who has it, once, and ends.
fn unfinished_run(repo: &Path, run_id: &str) {
    let dir = repo.join("qaren-home/runs").join(run_id);
    std::fs::create_dir_all(dir.join("logs")).unwrap();
    std::fs::write(dir.join("logs/events.jsonl"), "").unwrap();
    let phase = qaren::runrecord::Phase::Walking;
    let mut record = common::base_record(repo, &common::ios_scenario_yaml(8791), run_id, phase);
    let mut owner = common::identity(std::process::id() as i32, "Sun Nov 15 12:00:00 2026");
    owner.started_utc = Some(owner.started_at.clone());
    record.prepare = Some(owner);
    std::fs::write(dir.join("run.json"), serde_json::to_vec(&record).unwrap()).unwrap();
}

// Intent: a caller that closed stderr still gets the check's receipt and exit code when the check prints
// notices before the receipt.
#[test]
fn a_check_that_prints_notices_answers_when_stderr_has_no_reader() {
    let app = OfflineApp::new(READ_ONLY_PLAN);
    std::fs::write(
        app.repo.join("test-app/.qaren/config.yaml"),
        "appId: com.rndevagent.testapp\ndevClientScheme: rndatest\nvideo: non-strict\nloginBlock: sign-in\nloginMarker: { id: home }\n",
    )
    .unwrap();
    let args = ["--navigation-only", "--dry-run", "--json"];
    let readable = app.check(&args);
    let said = String::from_utf8_lossy(&readable.stderr);
    for notice in [
        "navigation-only mode:",
        "strict video rules apply",
        "the login block is not replayed",
    ] {
        assert!(said.contains(notice), "{notice}: {said}");
    }
    let output = common::readerless(&mut app.check_command(&args), libc::STDERR_FILENO)
        .output()
        .unwrap();
    let receipt = receipt_of(&output);
    assert_eq!(receipt["result"], "planned", "{receipt}");
    assert_eq!(output.status.code(), Some(0));
}

// Ask: run QaReN on hosted Linux CI. An iOS check there runs only what its dry run runs, the
// host readings and the plan checks, then refuses as unsupported before any device tool, lease
// or run folder.
#[cfg(not(target_os = "macos"))]
#[test]
fn an_ios_check_off_macos_is_refused_before_any_device_command() {
    for (target, installed) in [
        (&[][..], false),
        (&["--platform", "ios"][..], false),
        (PHONE_TARGET, true),
    ] {
        let app = OfflineApp::new(READ_ONLY_PLAN);
        let before = app.files();
        let output = app
            .command("test-app", &["check", "--plan-file", "plan.md", "--json"])
            .args(installed.then_some("--installed-app"))
            .args(target)
            .output()
            .unwrap();
        let receipt = receipt_of(&output);
        assert_eq!(output.status.code(), Some(4), "{target:?} {receipt}");
        assert_eq!(receipt["result"], "refused");
        assert_eq!(receipt["run_id"], "none");
        assert_eq!(receipt["failure"]["code"], "PLATFORM_UNSUPPORTED");
        assert_eq!(
            receipt["failure"]["detail"],
            format!(
                "iOS checks need Xcode on a Mac; this host runs {}",
                std::env::consts::OS
            )
        );
        assert_eq!(
            app.commands(),
            [
                "cat /proc/meminfo",
                "cat /proc/loadavg /proc/stat",
                "ps -axww -o pid=,ppid=,uid=,pcpu=,stat=,lstart=,ucomm=,args=",
                "node --version",
                "node <core>/qa/walk.js --preflight-stdin",
                "node <core>/qa/walk.js --preflight-stdin",
                "cat /proc/meminfo",
                "cat /proc/loadavg /proc/stat",
            ],
            "{target:?}"
        );
        assert_eq!(app.files(), before, "{target:?}");
    }
}

// The offline plan check gives the refusal, code and line numbers the run itself gives.
#[test]
fn a_check_dry_run_refuses_what_the_run_refuses() {
    for (plan, target, code, says) in [
        (
            "1. Wait for \"Claims\"\n2. Tap \"Claims\"\n",
            PHONE_TARGET,
            "INSTALLED_APP_UNSUPPORTED",
            "plan line 2 would act on the app",
        ),
        (
            "1. Wait for \"Claims\"\n✓ the claims look right\n",
            PHONE_TARGET,
            "PLAN_UNPARSEABLE",
            "line 2: this line needs the model",
        ),
        (
            "1. Wait for \"Home\"\n2. Wait for \"Claims\" within 60 s\n",
            PHONE_TARGET,
            "PLAN_UNPARSEABLE",
            "line 2: a Wait time limit must lie between 1 s and the default allowance",
        ),
        (
            READ_ONLY_PLAN,
            &["--device", PHONE],
            "IOS_RUNNER_SIGNING_FAILED",
            "needs the Apple development team",
        ),
        (
            READ_ONLY_PLAN,
            &["--device", PHONE, "--team", "ABCDE12345", "--boot-device"],
            "INSTALLED_APP_UNSUPPORTED",
            "--boot-device is not available on a physical iPhone",
        ),
        (
            "1. Wait for \"Claims\"\n2. Tap \"Claims\"\n",
            &["--navigation-only"],
            "PLAN_NOT_NAVIGATION_ONLY",
            "line 2",
        ),
        (
            "1. Wait for \"Claims\"\n2. Ask the person to \"open Claims\" and wait for \"Claim list\"\n",
            &["--navigation-only"],
            "PLAN_NOT_NAVIGATION_ONLY",
            "line 2: navigation-only mode asks no person to act",
        ),
        (
            READ_ONLY_PLAN,
            &["--fresh-install"],
            "INSTALLED_APP_UNSUPPORTED",
            "--fresh-install uninstalls the app",
        ),
    ] {
        let app = OfflineApp::new(plan);
        let outputs = [&["--json"][..], &["--json", "--dry-run"]]
            .map(|mode| app.check(&[target, mode].concat()));
        for output in &outputs {
            let receipt = receipt_of(output);
            assert_eq!(output.status.code(), Some(4), "{receipt}");
            assert_eq!(receipt["result"], "refused");
            assert_eq!(receipt["failure"]["code"], code);
            let detail = receipt["failure"]["detail"].as_str().unwrap();
            assert!(detail.contains(says), "{detail}");
        }
        let [real, dry] = outputs.map(|output| receipt_of(&output)["next_action"].clone());
        assert_eq!(real, dry);
    }
}

// On Linux the core lists a saved-actions folder through a private copy of its helper, which it must delete.
fn reader_copies() -> Vec<std::path::PathBuf> {
    let native = Path::new(env!("CARGO_MANIFEST_DIR")).join("../qaren-core/dist/native");
    let mut copies: Vec<_> = std::fs::read_dir(native)
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .filter(|path| path.to_string_lossy().contains(".read."))
        .collect();
    copies.sort();
    copies
}

// Intent: a user can check a development-build plan while no device is free: the run's own plan checks, with no
// device, install, build or Metro command, no file left and no model call.
#[test]
fn a_development_build_dry_run_checks_the_plan_and_names_the_lines_that_need_the_model() {
    const IOS: &str = "the simulator, the Git worktree, the Xcode tools, the dependencies, the native build, Metro";
    const ANDROID: &str = "the Android device, the Git worktree, the Android tools, the dependencies, the native build, Metro";
    const MIXED: &str = "1. Wait for \"Claims\"\n2. \u{2713} \"Claims overview\"\n3. Tap the first claim\n\u{2713} \"Claim 1\"\n";
    const FAULT: &str =
        "1. Fail the next request to \"/claims\" with status 500\n2. Tap \"Claims\"\n";
    const SIMULATOR: &str = "1DC408C4-51DA-4C4F-ACA1-39881C916FDD";
    let with_apk = format!("{ANDROID}, the APK file");
    let with_login = format!("{IOS}, the saved sign-in");
    let named = Some("made-up-key");
    for (plan, target, key, login, unchecked, model) in [
        (READ_ONLY_PLAN, &[][..], None, false, IOS, None),
        (
            READ_ONLY_PLAN,
            &["--device", SIMULATOR, "--no-hold", "--no-build"][..],
            None,
            false,
            IOS,
            None,
        ),
        (
            READ_ONLY_PLAN,
            &["--platform", "android"][..],
            None,
            false,
            ANDROID,
            None,
        ),
        (
            READ_ONLY_PLAN,
            &["--platform", "android", "--app", "app.apk"][..],
            None,
            false,
            &with_apk,
            None,
        ),
        (READ_ONLY_PLAN, &[][..], None, true, &with_login, None),
        (FAULT, &[][..], None, false, IOS, None),
        (MIXED, &[][..], named, false, IOS, Some("lines 2, 3: ")),
        (
            "1. Wait for \"Claims\"\n2. \u{2713} \"Claims overview\"\n",
            &[][..],
            Some("0"),
            false,
            IOS,
            Some("line 2: "),
        ),
        (
            "1. Wait for \"Claims\"\n2. \u{2713} \"Claims overview\"\n",
            &[][..],
            Some("2"),
            false,
            IOS,
            Some("line 2: "),
        ),
        (
            "1. Wait for \"Claims\"\n2. \u{2713} \"Claims overview\"\n",
            &[][..],
            Some("Metro"),
            false,
            IOS,
            Some("line 2: "),
        ),
        (
            MIXED,
            &[][..],
            named,
            true,
            &with_login,
            Some("lines 2, 3: "),
        ),
    ] {
        let app = OfflineApp::new(plan);
        if login {
            app.save_login_block();
        }
        let before = app.files();
        let copies = reader_copies();
        let mut command = app.development_dry_run(target);
        // An input no plan names, whose value spells a line number.
        command.env("QAREN_INPUT_COUNT", "2");
        if login {
            let refused = receipt_of(&app.development_dry_run(target).output().unwrap());
            assert_eq!(
                refused["failure"]["code"], "PLAN_INPUT_MISSING",
                "{refused}"
            );
            let detail = refused["failure"]["detail"].as_str().unwrap();
            assert!(detail.contains("LOGIN_PASSWORD"), "{detail}");
            command.env("QAREN_INPUT_LOGIN_PASSWORD", "made-up-password");
        }
        if let Some(key) = key {
            command.env("TYPESAFE_API_KEY", key);
        }
        let output = command.output().unwrap();
        let receipt = receipt_of(&output);
        assert_eq!(output.status.code(), Some(0), "{receipt}");
        assert_eq!(receipt["result"], "planned");
        assert_eq!(receipt["outcomes"]["not_checked"], unchecked);
        let said = String::from_utf8_lossy(&output.stderr);
        assert!(
            said.contains(&format!("not checked: {unchecked}\n")),
            "{said}"
        );
        let needs = receipt["outcomes"]
            .get("needs_model")
            .map(|lines| lines.as_str().unwrap());
        assert_eq!(needs.is_some(), model.is_some(), "{receipt}");
        assert!(
            needs
                .unwrap_or_default()
                .starts_with(model.unwrap_or_default()),
            "{receipt}"
        );
        assert_eq!(
            said.contains("needs the model: "),
            model.is_some(),
            "{said}"
        );
        assert!(
            model.is_none_or(|lines| said.contains(&format!("needs the model: {lines}"))),
            "{said}"
        );
        app.assert_only_host_readings_and_plan_checks();
        // The inventory children read no plan line for the model; the child that judges the plan holds no key.
        assert_eq!(receipt["preflight_jev"]["calls"], 0);
        let keyless = app
            .commands()
            .iter()
            .filter(|line| line.contains("--preflight-stdin") && !line.contains("the model key"))
            .count();
        assert!(keyless >= 1, "{:?}", app.commands());
        assert_eq!(app.files(), before);
        assert_eq!(reader_copies(), copies);
    }
}

// Intent: nodePath comes from the project under test, so no check starts the program it names. Naming that program in
// QAREN_NODE starts it, which shows that the marker would be seen.
#[test]
fn a_check_never_starts_the_node_the_config_names() {
    const REFUSED: &str = "1. Wait for \"Home\"\n2. Wait for \"Claims\" within 60 s\n";
    let started = |app: &OfflineApp| app.commands().contains(&"package node".to_string());
    for mode in [
        &[][..],
        &["--platform", "android"],
        &["--installed-app"],
        &["--installed-app", "--platform", "android"],
    ] {
        let app = OfflineApp::new(READ_ONLY_PLAN);
        app.name_its_own_node();
        let output = app.development_dry_run(mode).output().unwrap();
        let receipt = receipt_of(&output);
        assert_eq!(output.status.code(), Some(0), "{mode:?} {receipt}");
        assert_eq!(receipt["result"], "planned", "{mode:?}");
        app.assert_only_host_readings_and_plan_checks();
        assert!(app.commands().contains(&"node --version".to_string()));

        std::fs::write(app.repo.join("test-app/plan.md"), REFUSED).unwrap();
        let check = ["check", "--plan-file", "plan.md", "--json"];
        for extra in [&["--dry-run"][..], &[]] {
            let args = [&check, mode, extra].concat();
            let receipt = receipt_of(&app.command("test-app", &args).output().unwrap());
            assert_eq!(receipt["failure"]["code"], "PLAN_UNPARSEABLE", "{receipt}");
            assert!(!started(&app), "{args:?}: {:?}", app.commands());
        }
        let own = app.repo.join("test-app/own-node");
        let args = [&check, mode].concat();
        app.command("test-app", &args)
            .env("QAREN_NODE", own)
            .output()
            .unwrap();
        assert!(started(&app), "{args:?}: {:?}", app.commands());
    }
}

// Intent: every check takes Node from QAREN_NODE or PATH alone, so a refused Node never sends the reader to nodePath.
#[test]
fn a_check_without_a_usable_node_names_where_it_looks() {
    let app = OfflineApp::new(READ_ONLY_PLAN);
    let usable = app.repo.join("node-24");
    let on_path = app.repo.join("bin/node");
    std::fs::rename(&on_path, &usable).unwrap();
    app.name_its_own_node();
    let check = ["check", "--plan-file", "plan.md", "--json"];
    let refused = |code: &str, exit: i32| {
        for extra in [&["--dry-run"][..], &[]] {
            let args = [&check, extra].concat();
            // An empty QAREN_NODE counts as not set.
            for empty in [false, true] {
                let mut command = app.command("test-app", &args);
                if empty {
                    command.env("QAREN_NODE", "");
                }
                let output = command.output().unwrap();
                let receipt = receipt_of(&output);
                assert_eq!(output.status.code(), Some(exit), "{args:?} {receipt}");
                assert_eq!(receipt["failure"]["code"], code, "{args:?} {receipt}");
                assert_eq!(
                    receipt["next_action"],
                    "put Node 24 or newer on PATH; if PATH must keep an older Node, set QAREN_NODE to the path of Node 24; nodePath in the config is not used"
                );
            }
        }
    };
    refused("PREREQ_MISSING", 1);
    std::fs::write(&on_path, "#!/bin/sh\necho v18.20.0\n").unwrap();
    std::fs::set_permissions(&on_path, std::fs::Permissions::from_mode(0o700)).unwrap();
    refused("NODE_UNSUPPORTED", 4);
    let output = app
        .development_dry_run(&[])
        .env("QAREN_NODE", &usable)
        .output()
        .unwrap();
    let receipt = receipt_of(&output);
    assert_eq!(receipt["result"], "planned", "{receipt}");
    app.assert_only_host_readings_and_plan_checks();
}

#[test]
fn a_recorder_writes_nothing_through_a_log_that_leads_elsewhere() {
    let app = OfflineApp::new(READ_ONLY_PLAN);
    app.bring_programs();
    let elsewhere = common::temp_dir("qaren-elsewhere");
    std::os::unix::fs::symlink(elsewhere.join("commands.log"), &app.commands).unwrap();
    for program in ["bin/ps", "test-app/node_modules/.bin/ps"] {
        let status = Command::new(app.repo.join(program)).status().unwrap();
        assert_eq!(status.code(), Some(97), "{program}");
    }
    assert!(!elsewhere.join("commands.log").exists());
}

// Only a dry run's receipt keeps field names a key spells; every other receipt masks them.
#[test]
fn a_normal_receipt_masks_a_model_key_that_spells_a_field_name() {
    let app = OfflineApp::new("1. Wait for \"Claims\"\n");
    let output = app
        .command("test-app", &["status", "no-such-run", "--json"])
        .env("TYPESAFE_API_KEY", "commands_executed")
        .output()
        .unwrap();
    let receipt = receipt_of(&output);
    assert!(receipt["failure"].is_object(), "{receipt}");
    assert!(receipt.get("[REDACTED_SECRET]").is_some(), "{receipt}");
    assert!(receipt.get("commands_executed").is_none(), "{receipt}");
}

// Only a dry run masks a key value by value and takes a blank one for none; other runs mask over the whole text.
#[test]
fn a_refused_dry_run_keeps_its_format_and_an_ordinary_run_masks_a_blank_key() {
    let app = OfflineApp::new("1. Wait for \"Claims\"\n");
    let refused = ["--config", "missing.yaml"];
    let dry = [&refused[..], &["--dry-run"]].concat();
    // A key that equals a number in the receipt would break its format if masked over the whole text.
    let count = receipt_of(&app.check(&dry))["commands_executed"]
        .as_u64()
        .unwrap();
    for key in [count.to_string(), " ".to_string()] {
        let output = app
            .check_command(&dry)
            .env("TYPESAFE_API_KEY", &key)
            .output()
            .unwrap();
        let receipt = receipt_of(&output);
        assert_eq!(receipt["result"], "failed", "{key:?} {receipt}");
        assert_eq!(receipt["commands_executed"], count, "{key:?} {receipt}");
        let next = receipt["next_action"].as_str().unwrap();
        assert!(next.contains(' '), "{key:?} {receipt}");
    }
    let status = ["status", "no-such-run", "--json"];
    for mut command in [
        app.check_command(&refused),
        app.command("test-app", &status),
    ] {
        let output = command.env("TYPESAFE_API_KEY", " ").output().unwrap();
        let said = String::from_utf8_lossy(&output.stdout);
        assert!(said.contains("[REDACTED_SECRET]"), "{said}");
        assert!(!said.contains(' '), "{said}");
    }
}

// Intent: the dry run gives the refusal the run gives, and without a model key it names the lines the model must read.
#[test]
fn a_development_build_dry_run_refuses_what_the_run_refuses() {
    for (plan, code, says) in [
        (
            "1. Wait for \"Home\"\n2. Wait for \"Claims\" within 60 s\n",
            "PLAN_UNPARSEABLE",
            "line 2: a Wait time limit",
        ),
        (
            "1. Ask the person to \"open Claims\" and wait for \"Claim list\"\n",
            "PLAN_UNPARSEABLE",
            "line 1: ",
        ),
        (
            "1. Fill \"login-email\" with input USERNAME\n2. Tap \"Claims\"\n",
            "PLAN_INPUT_MISSING",
            "USERNAME",
        ),
    ] {
        let app = OfflineApp::new(plan);
        let real = ["check", "--plan-file", "plan.md", "--json"];
        let outputs = [
            app.command("test-app", &real).output().unwrap(),
            app.development_dry_run(&[]).output().unwrap(),
        ];
        for output in &outputs {
            let receipt = receipt_of(output);
            assert_eq!(output.status.code(), Some(4), "{receipt}");
            assert_eq!(receipt["failure"]["code"], code, "{receipt}");
            let detail = receipt["failure"]["detail"].as_str().unwrap();
            assert!(detail.contains(says), "{detail}");
        }
    }
    let app = OfflineApp::new("1. Wait for \"Claims\"\n2. \u{2713} \"Claims overview\"\n");
    // A usable key is what the core's Jev client accepts: not blank by JavaScript's trim, and one line.
    for key in [None, Some(" "), Some("\n"), Some("\t"), Some("\u{feff}")] {
        let mut command = app.development_dry_run(&[]);
        command.env("QAREN_INPUT_COUNT", "2");
        if let Some(key) = key {
            command.env("TYPESAFE_API_KEY", key);
        }
        let output = command.output().unwrap();
        let receipt = receipt_of(&output);
        assert_eq!(output.status.code(), Some(4), "{key:?} {receipt}");
        assert_eq!(receipt["failure"]["code"], "JEV_UNREACHABLE", "{key:?}");
        let detail = receipt["failure"]["detail"].as_str().unwrap();
        assert!(
            detail.starts_with("the model must read line 2 of the plan"),
            "{key:?} {detail}"
        );
        let said = String::from_utf8_lossy(&output.stderr);
        assert!(
            said.contains("failure: the model must read line 2 of the plan"),
            "{key:?} {said}"
        );
    }
    let output = app
        .development_dry_run(&[])
        .env("TYPESAFE_API_KEY", "\u{85}")
        .output()
        .unwrap();
    assert_eq!(receipt_of(&output)["result"], "planned");
    app.assert_only_host_readings_and_plan_checks();

    // On a busy host other refusals say so; this one keeps its text, and so its line number.
    app.load_the_host();
    let output = app
        .development_dry_run(&[])
        .env("QAREN_INPUT_COUNT", "2")
        .output()
        .unwrap();
    let receipt = receipt_of(&output);
    assert_eq!(receipt["host"]["end"]["load_1m"], 99.0, "{receipt}");
    assert_eq!(
        receipt["failure"]["detail"],
        "the model must read line 2 of the plan, and no usable TYPESAFE_API_KEY is set"
    );
    let said = String::from_utf8_lossy(&output.stderr);
    assert!(
        said.contains("failure: the model must read line 2 of the plan"),
        "{said}"
    );
    std::fs::write(
        app.repo.join("test-app/plan.md"),
        "1. Ask the person to \"open Claims\" and wait for \"Claim list\"\n",
    )
    .unwrap();
    let receipt = receipt_of(&app.development_dry_run(&[]).output().unwrap());
    let detail = receipt["failure"]["detail"].as_str().unwrap();
    assert!(detail.contains("; the host was under load: "), "{detail}");
}

#[test]
fn a_check_dry_run_rejects_flags_it_cannot_honor() {
    let only = "--dry-run is only valid for prepare and check";
    let conflict = "check --dry-run reads no device, so it cannot be combined with";
    let simulator = "1DC408C4-51DA-4C4F-ACA1-39881C916FDD";
    for (args, says) in [
        (&["pr", "12"][..], only),
        (
            &["check", "--continue-from", "check-20261229T072214Z"],
            conflict,
        ),
        (&["check", "--mock-scenario", "empty-claims"], conflict),
        (&["check", "--installed-app", "--hold"], conflict),
        (
            &[
                "check",
                "--installed-app",
                "--device",
                simulator,
                "--boot-device",
            ],
            conflict,
        ),
        (
            &[
                "check",
                "--installed-app",
                "--device",
                simulator,
                "--restart-device",
            ],
            conflict,
        ),
        (
            &[
                "check",
                "--installed-app",
                "--device",
                simulator,
                "--shutdown-device-on-exit",
            ],
            conflict,
        ),
    ] {
        let output = Command::new(env!("CARGO_BIN_EXE_qaren"))
            .args(args)
            .args(["--plan-file", "plan.md", "--dry-run"])
            .output()
            .unwrap();
        assert_eq!(output.status.code(), Some(2), "{args:?}");
        assert!(output.stdout.is_empty(), "{args:?}");
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(stderr.starts_with(says), "{args:?}: {stderr}");
    }
}

// Each pairing that cannot honour --no-build is a usage error before any run starts.
#[test]
fn no_build_pairings_are_usage_errors_before_any_run() {
    for (args, says) in [
        (
            &["pr", "12", "--plan-file", "p.md", "--no-build"][..],
            "--no-build is not available for qaren pr",
        ),
        (
            &["check", "--plan-file", "p.md", "--installed-app", "--no-build"][..],
            "--no-build cannot be combined with --installed-app",
        ),
        (
            &["check", "--plan-file", "p.md", "--fresh-install", "--no-build"][..],
            "--no-build cannot be combined with --fresh-install",
        ),
        (
            &["prepare", "scenario.yaml", "--no-build"][..],
            "--no-build is only valid for check",
        ),
    ] {
        let home = common::temp_repo();
        let output = Command::new(env!("CARGO_BIN_EXE_qaren"))
            .env("QAREN_HOME", home.join("home"))
            .args(args)
            .output()
            .unwrap();
        assert_eq!(output.status.code(), Some(2), "{args:?}");
        assert!(output.stdout.is_empty(), "{args:?}");
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(stderr.contains(says), "{args:?}: {stderr}");
        assert!(!home.join("home").join("runs").exists(), "{args:?}");
    }
}

// Intent: the mode limits a walk of an installed app; on any other run the flag would promise a limit that is not there.
#[test]
fn navigation_only_needs_installed_app() {
    for args in [
        vec!["check", "--plan-file", "p.md", "--navigation-only"],
        vec!["pr", "1", "--plan-file", "p.md", "--navigation-only"],
    ] {
        let output = Command::new(env!("CARGO_BIN_EXE_qaren"))
            .args(&args)
            .output()
            .unwrap();
        assert_eq!(output.status.code(), Some(2), "{args:?}");
        assert!(output.stdout.is_empty());
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(
            stderr.contains("--navigation-only is only valid for check --installed-app"),
            "{stderr}"
        );
    }
}

// Intent: --pace takes whole seconds from 1 to 10 on check only; anything else is a usage error before a run exists.
#[test]
fn a_pace_outside_1_to_10_whole_seconds_or_another_verb_is_a_usage_error() {
    let home = common::temp_repo();
    let range = "--pace takes a whole number of seconds from 1 to 10";
    for (args, says) in [
        (&["check", "--plan-file", "p.md", "--pace", "0"][..], range),
        (&["check", "--plan-file", "p.md", "--pace", "11"][..], range),
        (&["check", "--plan-file", "p.md", "--pace", "x"][..], range),
        (&["check", "--plan-file", "p.md", "--pace", "2.5"][..], range),
        (&["check", "--plan-file", "p.md", "--pace", "+4"][..], range),
        (&["check", "--plan-file", "p.md", "--pace"][..], range),
        (
            &["pr", "12", "--plan-file", "p.md", "--pace", "4"][..],
            "--pace is not available for qaren pr",
        ),
        (
            &["status", "check-1", "--pace", "4"][..],
            "--pace is only valid for check",
        ),
    ] {
        let output = Command::new(env!("CARGO_BIN_EXE_qaren"))
            .env("QAREN_HOME", home.join("home"))
            .args(args)
            .output()
            .unwrap();
        assert_eq!(output.status.code(), Some(2), "{args:?}");
        assert!(output.stdout.is_empty(), "{args:?}");
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(stderr.contains(says), "{args:?}: {stderr}");
        assert!(!home.join("home").join("runs").exists(), "{args:?}");
    }
}

// `--app` names an Android development APK for check; each pairing that cannot use it is a usage error before any run.
#[test]
fn app_pairings_are_usage_errors_before_any_run() {
    for (args, says) in [
        (
            &[
                "pr",
                "12",
                "--plan-file",
                "p.md",
                "--platform",
                "android",
                "--app",
                "a.apk",
            ][..],
            "--app is not available for qaren pr",
        ),
        (
            &["check", "--plan-file", "p.md", "--app", "a.apk"][..],
            "--app takes an Android APK and needs --platform android",
        ),
        (
            &[
                "check",
                "--plan-file",
                "p.md",
                "--platform",
                "ios",
                "--app",
                "a.apk",
            ][..],
            "--app takes an Android APK and needs --platform android",
        ),
        (
            &[
                "check",
                "--plan-file",
                "p.md",
                "--platform",
                "android",
                "--installed-app",
                "--app",
                "a.apk",
            ][..],
            "--app cannot be combined with --installed-app",
        ),
        (
            &[
                "check",
                "--plan-file",
                "p.md",
                "--platform",
                "android",
                "--continue-from",
                "check-20260101T000000Z",
                "--app",
                "a.apk",
            ][..],
            "--app cannot be combined with --continue-from",
        ),
        (
            &[
                "check",
                "--plan-file",
                "p.md",
                "--platform",
                "android",
                "--app",
            ][..],
            "--app",
        ),
    ] {
        let home = common::temp_repo();
        let output = Command::new(env!("CARGO_BIN_EXE_qaren"))
            .env("QAREN_HOME", home.join("home"))
            .args(args)
            .output()
            .unwrap();
        assert_eq!(output.status.code(), Some(2), "{args:?}");
        assert!(output.stdout.is_empty(), "{args:?}");
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(stderr.contains(says), "{args:?}: {stderr}");
        assert!(!home.join("home").join("runs").exists(), "{args:?}");
    }
}

// --no-build beside --app is no usage error: the run goes on to read its config.
#[test]
fn app_with_no_build_is_accepted() {
    let home = common::temp_repo();
    let output = Command::new(env!("CARGO_BIN_EXE_qaren"))
        .env("QAREN_HOME", home.join("home"))
        .current_dir(&*home)
        .args([
            "check",
            "--plan-file",
            "p.md",
            "--platform",
            "android",
            "--app",
            "a.apk",
            "--no-build",
            "--json",
        ])
        .output()
        .unwrap();
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert_eq!(output.status.code(), Some(1), "{stdout}");
    assert!(stdout.contains("SCENARIO_UNREADABLE"), "{stdout}");
}

// Intent (review of the dry run): an ordinary receipt is masked as before, even when a saved failure is worded like a
// dry run's answer. Only the command decides what stays readable.
#[test]
fn an_ordinary_status_masks_a_saved_failure_worded_like_a_dry_runs() {
    let app = OfflineApp::new(READ_ONLY_PLAN);
    let cases = [
        (
            "worded",
            "the model must read line 1 of the plan, and no usable TYPESAFE_API_KEY is set",
        ),
        (
            "other",
            "the model must read line 1, and no usable key is set",
        ),
    ];
    for (run_id, detail) in cases {
        let dir = app.repo.join("qaren-home/runs").join(run_id);
        std::fs::create_dir_all(&dir).unwrap();
        let mut record = common::base_record(
            &app.repo,
            &common::ios_scenario_yaml(8791),
            run_id,
            qaren::runrecord::Phase::Failed,
        );
        record.failure = Some(qaren::failure::Failure::new(
            "preflight",
            qaren::failure::FailureCode::JevUnreachable,
            detail,
            "set the key",
        ));
        std::fs::write(dir.join("run.json"), serde_json::to_vec(&record).unwrap()).unwrap();
        let output = app
            .command("test-app", &["status", run_id, "--json"])
            .env("QAREN_INPUT_WORD", "failure")
            .output()
            .unwrap();
        let said = String::from_utf8_lossy(&output.stderr);
        let shown = String::from_utf8_lossy(&output.stdout);
        // The input spells a field name and the stderr label, which an ordinary receipt masks like any other text.
        assert!(!shown.contains("\"failure\""), "{run_id}: {shown}");
        assert!(!said.contains("failure:"), "{run_id}: {said}");
        assert!(said.contains("set the key"), "{run_id}: {said}");
    }
}

// Intent (review of the dry run): a dry run that fails before the run starts still answers in readable JSON, whatever a
// short or blank key spells.
#[test]
fn a_dry_run_that_finds_no_state_root_answers_in_readable_json() {
    let app = OfflineApp::new(READ_ONLY_PLAN);
    for key in ["0", " "] {
        for mode in [&[][..], &["--installed-app"][..]] {
            let output = app
                .development_dry_run(mode)
                .env("QAREN_NATIVE_CACHE_ROOT", "relative/store")
                .env("TYPESAFE_API_KEY", key)
                .output()
                .unwrap();
            let receipt = receipt_of(&output);
            assert_eq!(receipt["failure"]["code"], "PREREQ_MISSING", "{receipt}");
            assert_eq!(receipt["commands_executed"], 0, "{key:?} {mode:?}");
            assert_eq!(output.status.code(), Some(1), "{key:?} {mode:?}");
            let detail = receipt["failure"]["detail"].as_str().unwrap();
            assert!(
                detail.starts_with("no host-level state root is available"),
                "{key:?}: {detail}"
            );
        }
    }
}
