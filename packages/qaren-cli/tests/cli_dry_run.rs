mod common;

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
    let output = Command::new(env!("CARGO_BIN_EXE_qaren"))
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
    let output = Command::new(env!("CARGO_BIN_EXE_qaren"))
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
