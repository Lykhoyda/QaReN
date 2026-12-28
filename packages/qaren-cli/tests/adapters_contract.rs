mod common;

use qaren::adapters::{android, ios, metro};
use qaren::exec::CmdOutput;
use std::num::NonZeroU32;
use std::path::Path;

const OWN_PROCESS_TEST: &str = "QAREN_TEST_ADAPTERS_OWN_PROCESS";

// A test that writes an executable and then execs it runs in a test process of its own.
// A sibling test's spawn copies this process's descriptors, and they close only when that
// copy execs: a write handle open at the copy keeps the file busy (ETXTBSY) until then,
// and no close, chmod or rename by the writer retires it. The parent's spawns cannot hold
// a file that only the child process creates.
// Returns true in the parent once the child passed exactly this test; false in the child.
fn ran_in_own_test_process(name: &str) -> bool {
    if std::env::var_os(OWN_PROCESS_TEST).is_some_and(|test| test == name) {
        return false;
    }
    let output = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", name, "--test-threads=1"])
        .env(OWN_PROCESS_TEST, name)
        .output()
        .unwrap();
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        output.status.success() && stdout.contains("test result: ok. 1 passed"),
        "{name}: {stdout}{}",
        String::from_utf8_lossy(&output.stderr)
    );
    true
}

#[test]
fn swift_probe_is_bounded_and_preserves_the_selected_build_environment() {
    if ran_in_own_test_process(
        "swift_probe_is_bounded_and_preserves_the_selected_build_environment",
    ) {
        return;
    }
    use qaren::exec::{RealRunner, Runner};
    use std::os::unix::fs::PermissionsExt;
    let fixture = common::temp_repo();
    let bin = fixture.join("bin");
    std::fs::create_dir(&bin).unwrap();
    let executable = bin.join("xcrun");
    std::fs::write(&executable, "#!/bin/sh\n[ \"$1\" = swift ] && [ \"$2\" = --version ] && [ \"$#\" = 2 ] || exit 2\n[ \"$DEVELOPER_DIR\" = /synthetic/Xcode ] && [ \"$TOOLCHAINS\" = synthetic-toolchain ] || exit 3\n[ \"$EXPO_USE_PRECOMPILED_MODULES\" = 0 ] && [ \"$RCT_USE_PREBUILT_RNCORE\" = 0 ] || exit 4\nprintf 'Apple Swift version 6.4 (swiftlang-synthetic clang-synthetic)\\n'\n").unwrap();
    std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o700)).unwrap();
    let spec = ios::swift_version_spec()
        .env("PATH", &bin.to_string_lossy())
        .env("DEVELOPER_DIR", "/synthetic/Xcode")
        .env("TOOLCHAINS", "synthetic-toolchain")
        .env("EXPO_USE_PRECOMPILED_MODULES", "0")
        .env("RCT_USE_PREBUILT_RNCORE", "0");
    assert!(spec.timeout_seconds <= 10);
    let result = RealRunner::new().run_private(&spec, &[]);
    assert!(result.clean(), "{}", result.summary());
    assert_eq!(
        result.stdout(),
        "Apple Swift version 6.4 (swiftlang-synthetic clang-synthetic)\n"
    );
}

#[test]
fn app_inventory_conversion_is_private_stdin_only_and_uses_exact_bundle_lookup() {
    let plist = include_str!("fixtures/installed-apps.plist");
    let converted = r#"{"com.rndevagent.testapp":{"CFBundleIdentifier":"com.rndevagent.testapp","Path":"/private/fixture/Applications/Test.app"},"com.private.unrelated":{"CFBundleIdentifier":"com.private.unrelated","DataContainer":"file:///private/fixture/Data/OTHER"}}"#;
    for (app, expected) in [
        ("com.rndevagent.testapp", ios::AppPresence::Installed),
        ("com.rndevagent", ios::AppPresence::ProvenAbsent),
    ] {
        let mut mock = qaren::exec::MockRunner::new();
        mock.expect_run(
            "xcrun simctl listapps selected-udid",
            CmdOutput::success(plist),
        );
        mock.expect_run("plutil -convert json -o - -", CmdOutput::success(converted));
        assert_eq!(
            ios::probe_app_presence(&mut mock, "selected-udid", app),
            expected
        );
        assert_eq!(
            mock.private_inputs,
            [Vec::<u8>::new(), plist.as_bytes().to_vec()]
        );
        assert_eq!(mock.calls[0].args, ["simctl", "listapps", "selected-udid"]);
        assert_eq!(mock.calls[1].args, ["-convert", "json", "-o", "-", "-"]);
        assert_eq!(mock.calls[1].timeout_seconds, 10);
        assert!(mock.spawned_logs.is_empty());
        assert!(!serde_json::to_string(&mock.calls)
            .unwrap()
            .contains("com.private.unrelated"));
    }
}

// Captured verbatim from `ssh nuc '~/bin/android-farm status'` on 2026-08-12.
const FARM_STATUS: &str = "slot=1 avd=Pixel_10a serial=emulator-5554 adb_port=5555 lease=free state=down\nslot=2 avd=Pixel_10_Pro serial=emulator-5556 adb_port=5557 lease=free state=down\n";

#[test]
fn farm_status_parses_recorded_output() {
    let slot = android::parse_slot_status(FARM_STATUS, 1).unwrap();
    assert_eq!(slot.avd, "Pixel_10a");
    assert_eq!(slot.serial, "emulator-5554");
    assert_eq!(slot.adb_port, 5555);
    assert_eq!(slot.lease, "free");
    assert_eq!(slot.state, "down");
    let slot2 = android::parse_slot_status(FARM_STATUS, 2).unwrap();
    assert_eq!(slot2.adb_port, 5557);
    assert!(android::parse_slot_status(FARM_STATUS, 3).is_none());
}

#[test]
fn farm_status_parses_leased_slot_with_flattened_leasefile() {
    let leased = "slot=1 avd=Pixel_10a serial=emulator-5554 adb_port=5555 lease=qaren-nuc-android-20260812T160000Z claimed_at=2026-08-12T16:00:00Z avd=Pixel_10a serial=emulator-5554 adb_port=5555 state=device\n";
    let slot = android::parse_slot_status(leased, 1).unwrap();
    assert_eq!(
        android::lease_holder_token(&slot.lease),
        "qaren-nuc-android-20260812T160000Z"
    );
    assert_eq!(slot.state, "device");
}

#[test]
fn farm_status_fields_come_from_the_authoritative_prefix_not_lease_noise() {
    // Everything after lease= is flattened lease-file content; the parser must
    // take the first occurrence of each field (the farm-emitted prefix).
    let adversarial = "slot=1 avd=Pixel_10a serial=emulator-5554 adb_port=5555 lease=evil avd=Fake serial=usb-PHONE adb_port=9999 state=device\n";
    let slot = android::parse_slot_status(adversarial, 1).unwrap();
    assert_eq!(slot.avd, "Pixel_10a");
    assert_eq!(slot.serial, "emulator-5554");
    assert_eq!(slot.adb_port, 5555);
    assert_eq!(android::lease_holder_token(&slot.lease), "evil");
}

#[test]
fn farm_status_rejects_malformed_lines() {
    assert!(android::parse_slot_status(
        "slot=1 avd= serial=emulator-5554 adb_port=5555 lease=free state=down",
        1
    )
    .is_none());
    assert!(android::parse_slot_status(
        "slot=1 avd=Pixel serial=usb-SERIAL adb_port=5555 lease=free state=down",
        1
    )
    .is_none());
    assert!(android::parse_slot_status(
        "slot=1 avd=Pixel serial=emulator-5554 adb_port=0 lease=free state=down",
        1
    )
    .is_none());
    assert!(android::parse_slot_status(
        "slot=1 avd=Pixel serial=emulator-5554 adb_port=5555 lease=free",
        1
    )
    .is_none());
}

#[test]
fn farm_start_output_parses() {
    let started = android::parse_started(
        "started slot=1 serial=emulator-5554 adb_port=5555 lease=qaren-x\nmac_tunnel: ssh -N ...\n",
        1,
    )
    .unwrap();
    assert_eq!(started.serial, "emulator-5554");
    assert_eq!(started.adb_port, 5555);
    assert_eq!(started.lease, "qaren-x");
    assert!(android::parse_started("error: slot 1 already leased by: someone", 1).is_none());
    assert!(
        android::parse_started("started slot=1 serial=usb-PHONE adb_port=5555 lease=x", 1)
            .is_none()
    );
    assert!(
        android::parse_started("started slot=1 serial=emulator-5554 adb_port=0 lease=x", 1)
            .is_none()
    );
    assert!(android::parse_started(
        "started slot=2 serial=emulator-5556 adb_port=5557 lease=x",
        1
    )
    .is_none());
    assert!(android::parse_started("started slot=1 serial= adb_port=5555 lease=x", 1).is_none());
}

#[test]
fn farm_commands_are_exact() {
    let status = android::farm_status_spec("nuc", "bin/android-farm");
    assert_eq!(status.program, "ssh");
    assert_eq!(
        status.args,
        vec![
            "-o",
            "BatchMode=yes",
            "-o",
            "ConnectTimeout=10",
            "--",
            "nuc",
            "~/bin/android-farm",
            "status"
        ]
    );
    let start = android::farm_start_spec("nuc", "bin/android-farm", 1, "qaren-run", 420);
    assert_eq!(
        start.args,
        vec![
            "-o",
            "BatchMode=yes",
            "-o",
            "ConnectTimeout=10",
            "--",
            "nuc",
            "~/bin/android-farm",
            "start",
            "1",
            "qaren-run"
        ]
    );
    assert_eq!(start.timeout_seconds, 480);
    let stop = android::farm_stop_spec("nuc", "bin/android-farm", 2);
    assert_eq!(
        stop.args,
        vec![
            "-o",
            "BatchMode=yes",
            "-o",
            "ConnectTimeout=10",
            "--",
            "nuc",
            "~/bin/android-farm",
            "stop",
            "2"
        ]
    );
}

#[test]
fn tunnel_binds_loopback_only() {
    let tunnel = android::tunnel_spec("nuc", 5555);
    assert!(tunnel
        .args
        .contains(&"127.0.0.1:5555:127.0.0.1:5555".to_string()));
    assert!(tunnel
        .args
        .contains(&"ExitOnForwardFailure=yes".to_string()));
    assert!(tunnel.args.contains(&"-N".to_string()));
}

#[test]
fn adb_commands_pin_the_serial_and_private_server() {
    let adb = Path::new("/sdk/platform-tools/adb");
    for spec in [
        android::adb_get_state_spec(adb, 15037, "127.0.0.1:5555"),
        android::pm_path_spec(adb, 15037, "127.0.0.1:5555", "com.rndevagent.testapp", 30),
        android::pidof_spec(adb, 15037, "127.0.0.1:5555", "com.rndevagent.testapp"),
    ] {
        assert_eq!(spec.args[0], "-s", "{} must pin -s", spec.label);
        assert_eq!(spec.args[1], "127.0.0.1:5555");
        assert!(
            spec.env.contains(&(
                "ADB_SERVER_SOCKET".to_string(),
                "tcp:127.0.0.1:15037".to_string()
            )),
            "{} must address the private adb server",
            spec.label
        );
    }
    for spec in [
        android::adb_connect_spec(adb, 15037, "127.0.0.1:5555"),
        android::adb_disconnect_spec(adb, 15037, "127.0.0.1:5555"),
    ] {
        assert_eq!(spec.args[1], "127.0.0.1:5555");
        assert!(spec.env.contains(&(
            "ADB_SERVER_SOCKET".to_string(),
            "tcp:127.0.0.1:15037".to_string()
        )));
    }
}

#[test]
fn private_adb_server_binds_loopback_with_vendor_key() {
    let adb = Path::new("/sdk/platform-tools/adb");
    let spec = android::adb_server_spec(
        adb,
        15037,
        "127.0.0.1:5555",
        Path::new("/runs/x/nuc-adbkey"),
    );
    assert_eq!(
        spec.args,
        vec![
            "--one-device",
            "127.0.0.1:5555",
            "-L",
            "tcp:15037",
            "server",
            "nodaemon"
        ]
    );
    assert!(spec.env.contains(&(
        "ADB_VENDOR_KEYS".to_string(),
        "/runs/x/nuc-adbkey".to_string()
    )));
}

#[test]
fn tunneled_serial_allowlist() {
    assert!(android::is_tunneled_serial("127.0.0.1:5555"));
    assert!(!android::is_tunneled_serial("emulator-5554"));
    assert!(!android::is_tunneled_serial("R58M12ABCDE"));
    assert!(!android::is_tunneled_serial("127.0.0.1:0"));
    assert!(!android::is_tunneled_serial("192.168.1.4:5555"));
}

#[test]
fn expo_android_build_runs_niced_with_capped_daemonless_gradle() {
    let opts = android::gradle_opts(None, NonZeroU32::new(4), true);
    let spec = android::build_spec(
        Path::new("/repo/test-app"),
        "127.0.0.1:5555",
        15037,
        8792,
        2400,
        true,
        opts.as_deref(),
    );
    assert_eq!(spec.program, "nice");
    assert_eq!(
        spec.args,
        [
            "-n",
            "10",
            "pnpm",
            "exec",
            "expo",
            "run:android",
            "--port",
            "8792"
        ]
    );
    assert!(spec.env.contains(&(
        "GRADLE_OPTS".to_string(),
        "-Dorg.gradle.workers.max=4 -Dorg.gradle.daemon=false".to_string()
    )));
}

#[test]
fn gradle_opts_apply_the_requested_cap_and_keep_other_options() {
    let four = NonZeroU32::new(4);
    for user in [
        "-Xmx2g",
        "-Dorg.gradle.workers.max=32 -Xmx2g",
        "'-Dorg.gradle.workers.max=32'",
        "-Dnote=-Dorg.gradle.workers.max=32",
        "'-Dnote=hello -Dorg.gradle.workers.max=32'",
    ] {
        for no_daemon in [false, true] {
            let opts = android::gradle_opts(Some(user), four, no_daemon).unwrap();
            eprintln!("GRADLE_OPTS: {opts}");
            let output = std::process::Command::new("/bin/sh")
                .args(["-c", "eval \"set -- $GRADLE_OPTS\"; printf '%s\\n' \"$@\""])
                .env("GRADLE_OPTS", opts)
                .output()
                .unwrap();
            assert!(output.status.success());
            let text = String::from_utf8(output.stdout).unwrap();
            let args = text.lines().collect::<Vec<_>>();
            // JVM -D properties use the last value; the requested build cap must win.
            assert_eq!(
                args.iter()
                    .rev()
                    .find_map(|arg| arg.strip_prefix("-Dorg.gradle.workers.max=")),
                Some("4"),
                "{user}"
            );
            assert_eq!(args.contains(&"-Dorg.gradle.daemon=false"), no_daemon);
            if user.contains("-Xmx2g") {
                assert!(args.contains(&"-Xmx2g"));
            }
        }
    }
    assert_eq!(android::gradle_opts(None, None, false), None);
    assert_eq!(
        android::gradle_opts(Some("-Xmx2g"), None, false).as_deref(),
        Some("-Xmx2g")
    );
}

#[test]
fn android_build_command_pins_device_port_and_serial_env() {
    let spec = android::build_spec(
        Path::new("/repo/test-app"),
        "127.0.0.1:5555",
        15037,
        8792,
        2400,
        false,
        None,
    );
    assert_eq!(spec.program, "pnpm");
    assert!(!spec.env.iter().any(|(k, _)| k == "GRADLE_OPTS"));
    assert_eq!(
        spec.args,
        vec!["exec", "expo", "run:android", "--port", "8792"]
    );
    assert!(spec
        .env
        .contains(&("ANDROID_SERIAL".to_string(), "127.0.0.1:5555".to_string())));
    assert!(spec.env.contains(&(
        "ADB_SERVER_SOCKET".to_string(),
        "tcp:127.0.0.1:15037".to_string()
    )));
    assert!(spec.env.contains(&("CI".to_string(), "1".to_string())));
    assert_eq!(spec.cwd.as_deref(), Some(Path::new("/repo/test-app")));
    assert_eq!(spec.timeout_seconds, 2400);
}

#[test]
fn ios_generic_build_capability_is_app_local_bounded_private_and_fail_closed() {
    let repo = common::temp_repo();
    let app = repo.join("test-app");
    let root = app.as_path();
    for output in [
        CmdOutput::success("--no-bundler\n-d, --device [device]\n"),
        CmdOutput::success(&common::IOS_BUILD_HELP.replace("--output", "--output-other")),
        CmdOutput::success(&common::IOS_BUILD_HELP.replace("generic", "selected")),
        CmdOutput::success(&common::IOS_BUILD_HELP.replace("--no-bundler", "--bundler")),
        CmdOutput::failed(127, "PRIVATE_CLI_MISSING"),
        CmdOutput {
            timed_out: true,
            ..CmdOutput::success(common::IOS_BUILD_HELP)
        },
        CmdOutput {
            stderr: "PRIVATE_PROMPT".into(),
            ..CmdOutput::success(common::IOS_BUILD_HELP)
        },
        CmdOutput::success(common::IOS_BUILD_HELP),
    ] {
        let supported =
            output.ok() && output.stderr.is_empty() && output.stdout == common::IOS_BUILD_HELP;
        let mut mock = qaren::exec::MockRunner::new();
        mock.expect_run(
            &format!(
                "{} run:ios --help",
                root.join("node_modules/.bin/expo").display()
            ),
            output,
        );
        let result = ios::require_build(&mut mock, root, None);
        assert_eq!(result.is_ok(), supported);
        if let Err(failure) = result {
            assert!(failure.code.is_refusal());
            assert_eq!(
                serde_json::to_value(failure.code).unwrap(),
                "IOS_BUILD_CAPABILITY_UNAVAILABLE"
            );
            assert!(!serde_json::to_string(&failure)
                .unwrap()
                .contains("PRIVATE_"));
            assert!(failure.evidence.is_empty());
        }
        assert_eq!(mock.private_inputs, vec![Vec::<u8>::new()]);
        let spec = &mock.calls[0];
        assert_eq!(spec.cwd.as_deref(), Some(root));
        assert_eq!(
            spec.program,
            root.join("node_modules/.bin/expo").to_string_lossy()
        );
        assert_eq!(spec.args, ["run:ios", "--help"]);
        assert_eq!(spec.timeout_seconds, 15);
        for key in ["EXPO_NO_TELEMETRY", "NO_COLOR"] {
            assert!(spec.env.contains(&(key.into(), "1".into())));
        }
        assert_eq!(spec.unset, ["CI"]);
        assert!(!spec.env.iter().any(|(k, _)| k == "CI"));
    }
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(
        root.join("node_modules/.bin/expo"),
        std::fs::Permissions::from_mode(0o644),
    )
    .unwrap();
    let mut mock = qaren::exec::MockRunner::new();
    assert!(ios::require_build(&mut mock, root, None)
        .unwrap_err()
        .code
        .is_refusal());
    assert!(
        mock.calls.is_empty(),
        "an unusable local CLI must not fall through to PATH"
    );
    std::fs::remove_file(root.join("node_modules/.bin/expo")).unwrap();
    let mut mock = qaren::exec::MockRunner::new();
    assert!(ios::require_build(&mut mock, root, None)
        .unwrap_err()
        .code
        .is_refusal());
    assert!(
        mock.calls.is_empty(),
        "must not fall back to a global Expo CLI"
    );
}

#[test]
fn ios_launch_targets_the_verified_bundle_without_scheme_approval() {
    let spec = ios::launch_spec("EXACT-UDID", "com.x.y", 8791);
    assert_eq!(spec.program, "xcrun");
    assert_eq!(
        spec.args,
        vec![
            "simctl",
            "launch",
            "--terminate-running-process",
            "EXACT-UDID",
            "com.x.y",
            "--initialUrl",
            "http://127.0.0.1:8791/?disableOnboarding=1"
        ]
    );
    assert_eq!(spec.timeout_seconds, 60);
}

#[test]
fn ios_build_command_is_finite_generic_and_writes_only_to_the_run_output() {
    let spec = ios::build_spec(
        Path::new("/repo/test-app"),
        Path::new("/runs/check/ios-build"),
        2400,
        None,
        NonZeroU32::new(8),
        false,
    );
    assert_eq!(
        spec.args,
        vec![
            "exec",
            "expo",
            "run:ios",
            "--device",
            "generic",
            "--no-bundler",
            "--output",
            "/runs/check/ios-build"
        ]
    );
    assert_eq!(spec.unset, ["CI"]);
    assert!(!spec.env.iter().any(|(k, _)| k == "CI"));
    assert_eq!(spec.timeout_seconds, 2400);
}

// U1: one architecture only on an Apple-silicon answer, with no user or config exception.
#[test]
fn ios_builds_compile_arm64_only_on_apple_silicon_unless_told_otherwise() {
    let unset = |_: &str| false;
    fn answer(a: Option<&str>) -> impl FnOnce() -> Option<String> {
        let a = a.map(String::from);
        move || a
    }
    assert_eq!(ios::arm64_only(false, unset, answer(Some("1\n"))), Ok(()));
    for other in [Some("0"), Some(""), Some("yes"), None] {
        assert_eq!(
            ios::arm64_only(false, unset, answer(other)),
            Err("not Apple silicon"),
            "{other:?}"
        );
    }
    for name in ["EXCLUDED_ARCHS", "ARCHS", "ONLY_ACTIVE_ARCH"] {
        assert_eq!(
            ios::arm64_only(false, |n| n == name, answer(Some("1"))),
            Err("set in the user's environment"),
            "{name}"
        );
    }
    assert_eq!(
        ios::arm64_only(true, unset, answer(Some("1"))),
        Err("build.arch: all")
    );
    let workspace = qaren::scenario::IosWorkspaceBuild {
        workspace: "ios/App.xcworkspace".into(),
        scheme: "App".into(),
    };
    let excluded = ("EXCLUDED_ARCHS".to_string(), "x86_64".to_string());
    for route in [None, Some(&workspace)] {
        let root = Path::new("/repo/app");
        let out = Path::new("/runs/x/ios-build");
        assert!(ios::build_spec(root, out, 60, route, None, true)
            .env
            .contains(&excluded));
        assert!(!ios::build_spec(root, out, 60, route, None, false)
            .env
            .iter()
            .any(|(k, _)| k == "EXCLUDED_ARCHS"));
    }
}

fn fake_xcodebuild(root: &Path) -> std::path::PathBuf {
    use std::os::unix::fs::PermissionsExt;
    let bin = root.join("xcode bin");
    std::fs::create_dir_all(&bin).unwrap();
    let real = bin.join("xcodebuild");
    std::fs::write(&real, "#!/bin/sh\nprintf '%s\\n' \"$$\" \"$@\"\n").unwrap();
    std::fs::set_permissions(&real, std::fs::Permissions::from_mode(0o755)).unwrap();
    bin
}

// U2 and U4: the wrapper caps build invocations once, passes the rest through, keeps its process id and marks only real caps.
#[test]
fn xcodebuild_wrapper_caps_only_build_invocations_in_its_own_process() {
    if ran_in_own_test_process("xcodebuild_wrapper_caps_only_build_invocations_in_its_own_process")
    {
        return;
    }
    let root = common::temp_repo();
    let bin = fake_xcodebuild(&root);
    let build_dir = root.join("ios-build");
    std::fs::create_dir(&build_dir).unwrap();
    let mut spec = ios::build_spec(&root, &build_dir, 60, None, None, false);
    let path = format!("/nonexistent:{}:/usr/bin", bin.display());
    assert!(ios::cap_expo_jobs(&mut spec, &build_dir, Some(&path), NonZeroU32::new(4)).unwrap());
    let wrapper = build_dir.join(ios::JOBS_WRAPPER_DIR).join("xcodebuild");
    let run = |args: &[&str]| {
        let child = std::process::Command::new(&wrapper)
            .args(args)
            .stdout(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        let pid = child.id();
        let out = child.wait_with_output().unwrap();
        let text = String::from_utf8(out.stdout).unwrap();
        let mut lines = text.lines();
        assert_eq!(
            lines.next(),
            Some(pid.to_string().as_str()),
            "the wrapper execs: one process"
        );
        lines.map(str::to_string).collect::<Vec<_>>()
    };
    let untouched: [&[&str]; 5] = [
        &[
            "-showdestinations",
            "-json",
            "-destination",
            "generic/platform=iOS Simulator",
        ],
        &["-version"],
        &["-list", "-json"],
        &["-showBuildSettings", "-destination", "id=1"],
        &["-jobs", "2", "-destination", "id=1", "build"],
    ];
    for args in untouched {
        assert_eq!(run(args), args);
    }
    assert_eq!(
        ios::expo_jobs_applied(&build_dir, "4 (build.jobs)"),
        "uncapped (the xcodebuild wrapper did not run)"
    );
    // Each argument arrives whole, spaces included.
    assert_eq!(
        run(&[
            "-workspace",
            "My App.xcworkspace",
            "-destination",
            "generic/platform=iOS Simulator",
            "build"
        ]),
        [
            "-jobs",
            "4",
            "-workspace",
            "My App.xcworkspace",
            "-destination",
            "generic/platform=iOS Simulator",
            "build"
        ]
    );
    assert_eq!(
        ios::expo_jobs_applied(&build_dir, "4 (build.jobs)"),
        "4 (build.jobs)"
    );
}

#[test]
fn expo_ios_build_gets_the_wrapper_only_with_a_cap_and_a_resolvable_xcodebuild() {
    if ran_in_own_test_process(
        "expo_ios_build_gets_the_wrapper_only_with_a_cap_and_a_resolvable_xcodebuild",
    ) {
        return;
    }
    let root = common::temp_repo();
    let bin = fake_xcodebuild(&root);
    let path = format!("relative/dir:{}", bin.display());
    for (case, (jobs, path)) in [
        (None, Some(path.as_str())),
        (NonZeroU32::new(4), Some("/nonexistent:/also-missing")),
        (NonZeroU32::new(4), None),
    ]
    .into_iter()
    .enumerate()
    {
        let build_dir = root.join(format!("ios-build-{case}"));
        std::fs::create_dir(&build_dir).unwrap();
        let mut spec = ios::build_spec(&root, &build_dir, 60, None, None, false);
        assert!(!ios::cap_expo_jobs(&mut spec, &build_dir, path, jobs).unwrap());
        assert!(!spec.env.iter().any(|(k, _)| k == "PATH"));
        assert!(!build_dir.join(ios::JOBS_WRAPPER_DIR).exists());
    }
    let preferred = fake_xcodebuild(&root.join("preferred's"));
    std::fs::write(
        preferred.join("xcodebuild"),
        "#!/bin/sh\nprintf '%s\\n' preferred \"$@\"\n",
    )
    .unwrap();
    std::fs::copy(preferred.join("xcodebuild"), root.join("xcodebuild")).unwrap();
    for (case, entry) in [preferred.to_str().unwrap(), "preferred's/xcode bin", ""]
        .into_iter()
        .enumerate()
    {
        let path = format!("{entry}:{}", bin.display());
        let build_dir = root.join(format!("ios-build-resolved-{case}"));
        std::fs::create_dir(&build_dir).unwrap();
        let mut spec = ios::build_spec(&root, &build_dir, 60, None, None, false);
        assert!(
            ios::cap_expo_jobs(&mut spec, &build_dir, Some(&path), NonZeroU32::new(4)).unwrap()
        );
        let dir = build_dir.join(ios::JOBS_WRAPPER_DIR);
        assert!(spec
            .env
            .contains(&("PATH".to_string(), format!("{}:{path}", dir.display()))));
        let output = std::process::Command::new("/bin/sh")
            .args([
                "-c",
                "exec xcodebuild \"$@\"",
                "sh",
                "-destination",
                "id=1",
                "My App",
            ])
            .current_dir(&root)
            .envs(spec.env.iter().cloned())
            .output()
            .unwrap();
        assert!(output.status.success(), "{output:?}");
        assert_eq!(
            String::from_utf8(output.stdout).unwrap(),
            "preferred\n-jobs\n4\n-destination\nid=1\nMy App\n",
            "the first executable on the original PATH must receive intact arguments"
        );
    }
}

#[test]
fn explicit_workspace_build_carries_the_job_cap_before_its_build_settings() {
    let workspace = qaren::scenario::IosWorkspaceBuild {
        workspace: "ios/App.xcworkspace".into(),
        scheme: "App".into(),
    };
    let spec = ios::build_spec(
        Path::new("/repo/app"),
        Path::new("/runs/x/ios-build"),
        1234,
        Some(&workspace),
        NonZeroU32::new(8),
        false,
    );
    let jobs = spec.args.iter().position(|a| a == "-jobs").unwrap();
    assert_eq!(spec.args[jobs + 1], "8");
    let first_setting = spec
        .args
        .iter()
        .position(|a| a == "CODE_SIGNING_ALLOWED=YES")
        .unwrap();
    assert!(jobs < first_setting);
    assert_eq!(spec.args.iter().filter(|a| *a == "-jobs").count(), 1);
}

#[test]
fn explicit_ios_workspace_build_is_finite_generic_and_preserves_literal_names() {
    let workspace = qaren::scenario::IosWorkspaceBuild {
        workspace: "ios/Native Projects/Unrelated App.xcworkspace".into(),
        scheme: "Arbitrary App (Debug)".into(),
    };
    let spec = ios::build_spec(
        Path::new("/repo/My Project"),
        Path::new("/runs/check one/ios-build"),
        1234,
        Some(&workspace),
        None,
        false,
    );
    assert_eq!(spec.program, "xcrun");
    assert_eq!(
        spec.args,
        [
            "xcodebuild",
            "-workspace",
            "/repo/My Project/ios/Native Projects/Unrelated App.xcworkspace",
            "-scheme",
            "Arbitrary App (Debug)",
            "-configuration",
            "Debug",
            "-sdk",
            "iphonesimulator",
            "-destination",
            "generic/platform=iOS Simulator",
            "-derivedDataPath",
            "/runs/check one/ios-derived-data",
            "CODE_SIGNING_ALLOWED=YES",
            "CODE_SIGNING_REQUIRED=YES",
            "CODE_SIGN_IDENTITY=-",
            "CODE_SIGN_STYLE=Manual",
            "DEVELOPMENT_TEAM=",
            "PROVISIONING_PROFILE_SPECIFIER=",
            "build"
        ]
    );
    assert!(!spec.args.iter().any(|a| a == "-jobs"));
    assert_eq!(spec.cwd.as_deref(), Some(Path::new("/repo/My Project")));
    assert_eq!(spec.timeout_seconds, 1234);
    assert_eq!(
        spec.env,
        [
            // A build phase that starts pnpm must not make it install the app again.
            ("pnpm_config_verify_deps_before_run".into(), "false".into()),
            ("EXPO_NO_TELEMETRY".into(), "1".into()),
            ("RCT_NO_LAUNCH_PACKAGER".into(), "1".into()),
        ]
    );
    assert_eq!(spec.unset, ["CI"]);
}

#[test]
fn explicit_workspace_admission_and_revalidation_refuse_non_plain_paths_without_probes() {
    use std::os::unix::fs::symlink;
    for case in [
        "missing-root",
        "root-symlink",
        "missing-ios",
        "ios-file",
        "ios-symlink",
        "ancestor-file",
        "ancestor-symlink",
        "missing-workspace",
        "workspace-file",
        "workspace-symlink",
        "missing-data",
        "data-directory",
        "data-symlink",
        "data-dangling",
    ] {
        let repo = common::temp_repo();
        let mut root = repo.join("test-app");
        let spec = qaren::scenario::IosWorkspaceBuild {
            workspace: "ios/PRIVATE_NESTED/PRIVATE_APP.xcworkspace".into(),
            scheme: "PRIVATE_SCHEME".into(),
        };
        let workspace = root.join(&spec.workspace);
        let data = workspace.join("contents.xcworkspacedata");
        std::fs::create_dir_all(&workspace).unwrap();
        std::fs::write(&data, "PRIVATE_OPAQUE_CONTENT").unwrap();
        let mut runner = qaren::exec::MockRunner::new();
        ios::require_build(&mut runner, &root, Some(&spec)).unwrap();
        match case {
            "missing-root" => std::fs::remove_dir_all(&root).unwrap(),
            "root-symlink" => {
                let alias = repo.join("PRIVATE_ROOT");
                symlink(&root, &alias).unwrap();
                root = alias;
            }
            "missing-ios" | "ios-file" | "ios-symlink" => {
                let path = root.join("ios");
                let saved = repo.join("PRIVATE_SAVED_IOS");
                std::fs::rename(&path, &saved).unwrap();
                if case == "ios-file" {
                    std::fs::write(&path, "file").unwrap();
                }
                if case == "ios-symlink" {
                    symlink(&saved, &path).unwrap();
                }
            }
            "ancestor-file" | "ancestor-symlink" => {
                let path = workspace.parent().unwrap();
                let saved = repo.join("PRIVATE_SAVED_ANCESTOR");
                std::fs::rename(path, &saved).unwrap();
                if case == "ancestor-file" {
                    std::fs::write(path, "file").unwrap();
                } else {
                    symlink(&saved, path).unwrap();
                }
            }
            "missing-workspace" | "workspace-file" | "workspace-symlink" => {
                let saved = repo.join("PRIVATE_SAVED_WORKSPACE");
                std::fs::rename(&workspace, &saved).unwrap();
                if case == "workspace-file" {
                    std::fs::write(&workspace, "file").unwrap();
                }
                if case == "workspace-symlink" {
                    symlink(&saved, &workspace).unwrap();
                }
            }
            "missing-data" | "data-directory" | "data-symlink" | "data-dangling" => {
                let saved = repo.join("PRIVATE_SAVED_DATA");
                std::fs::rename(&data, &saved).unwrap();
                match case {
                    "data-directory" => std::fs::create_dir(&data).unwrap(),
                    "data-symlink" => symlink(&saved, &data).unwrap(),
                    "data-dangling" => symlink(repo.join("PRIVATE_ABSENT"), &data).unwrap(),
                    _ => {}
                }
            }
            _ => unreachable!(),
        }
        for result in [
            ios::validate_workspace(&root, &spec),
            ios::require_build(&mut runner, &root, Some(&spec)),
        ] {
            let failure = result.expect_err(case);
            assert_eq!(
                failure.code,
                qaren::failure::FailureCode::IosBuildCapabilityUnavailable
            );
            assert!(failure.evidence.is_empty());
            let public = serde_json::to_string(&failure).unwrap();
            assert!(!public.contains("PRIVATE_"), "{case}: {public}");
            assert!(!public.contains(&root.to_string_lossy().to_string()));
        }
        assert!(runner.calls.is_empty(), "{case}");
        assert!(runner.private_inputs.is_empty(), "{case}");
    }
}

#[test]
fn explicit_workspace_admission_refuses_lexical_escape_even_when_target_exists() {
    let repo = common::temp_repo();
    let root = repo.join("test-app");
    std::fs::create_dir_all(root.join("ios")).unwrap();
    let outside = root.join("PRIVATE_OUTSIDE.xcworkspace");
    std::fs::create_dir(&outside).unwrap();
    std::fs::write(outside.join("contents.xcworkspacedata"), "opaque").unwrap();
    for workspace in [
        "ios/../PRIVATE_OUTSIDE.xcworkspace".to_string(),
        outside.to_string_lossy().to_string(),
    ] {
        let spec = qaren::scenario::IosWorkspaceBuild {
            workspace,
            scheme: "App".into(),
        };
        let failure = ios::validate_workspace(&root, &spec).unwrap_err();
        assert_eq!(
            failure.code,
            qaren::failure::FailureCode::IosBuildCapabilityUnavailable
        );
        assert!(!serde_json::to_string(&failure)
            .unwrap()
            .contains("PRIVATE_"));
    }
}

#[test]
fn ios_output_accepts_one_direct_app_with_extra_build_products() {
    let repo = common::temp_repo();
    let output = repo.join("ios-build");
    let app = output.join("Arbitrary App Name.app");
    common::write_ios_app(&app);
    for product in [
        "Pods.framework",
        "Resources.bundle",
        "Arbitrary App Name.app.dSYM",
        "Nested/Other.app",
    ] {
        std::fs::create_dir_all(output.join(product)).unwrap();
    }
    std::fs::write(output.join("libPods.a"), "library").unwrap();
    assert_eq!(ios::built_app(&output).unwrap(), app);
    assert!(output.join("Pods.framework").is_dir());
}

// An Xcode project with an App Clip builds two apps into one products directory.
#[test]
fn ios_workspace_products_give_the_app_with_the_configured_identifier() {
    const APP: &str = "com.rndevagent.testapp";
    let readable = |id: &str| CmdOutput::success(&common::ios_app_info_of(id));
    let unreadable = || CmdOutput::failed(1, "PRIVATE_PLIST_ERROR");
    // Each case lists the bundles in the order they are read, then the one picked or the words of the refusal.
    for (bundles, expected) in [
        (
            vec![
                ("Native.app", readable(APP)),
                ("NativeClip.app", readable(common::APP_CLIP_ID)),
            ],
            Ok("Native.app"),
        ),
        (
            vec![
                ("Clip.app", readable(common::APP_CLIP_ID)),
                ("Native.app", readable(APP)),
            ],
            Ok("Native.app"),
        ),
        (
            vec![("Broken.app", unreadable()), ("Native.app", readable(APP))],
            Ok("Native.app"),
        ),
        (
            vec![("NativeClip.app", readable(common::APP_CLIP_ID))],
            Err(vec![
                "no built",
                APP,
                "NativeClip.app (com.rndevagent.testapp.Clip)",
            ]),
        ),
        (
            vec![("Native.app", unreadable())],
            Err(vec!["no built", "Native.app (bundle identifier not readable)"]),
        ),
        (vec![], Err(vec!["no built", APP, "found none"])),
        (
            vec![("Native.app", readable(APP)), ("Other.app", readable(APP))],
            Err(vec![
                "2 built",
                "Native.app (com.rndevagent.testapp), Other.app (com.rndevagent.testapp)",
            ]),
        ),
    ] {
        let repo = common::temp_repo();
        let products = repo.join("Debug-iphonesimulator");
        std::fs::create_dir_all(products.join("Pods.framework")).unwrap();
        let mut mock = qaren::exec::MockRunner::new();
        for (name, info) in bundles {
            std::fs::create_dir(products.join(name)).unwrap();
            mock.expect_run(&format!("/{name}/Info.plist"), info);
        }
        let picked = ios::built_workspace_app(&mut mock, &products, APP);
        assert_eq!(mock.remaining(), 0);
        match expected {
            Ok(name) => assert_eq!(picked.unwrap(), products.join(name)),
            Err(words) => {
                let refusal = picked.unwrap_err();
                for word in words {
                    assert!(refusal.contains(word), "{refusal}");
                }
                assert!(!refusal.contains("PRIVATE_PLIST_ERROR"));
            }
        }
    }
}

#[test]
fn ios_output_cannot_be_redirected_to_an_ambient_build() {
    let repo = common::temp_repo();
    let ambient = repo.join("ambient");
    common::write_ios_app(&ambient.join("testapp.app"));
    let output = repo.join("ios-build");
    std::os::unix::fs::symlink(&ambient, &output).unwrap();
    assert!(ios::built_app(&output).is_err());
}

#[test]
fn ios_artifact_requires_a_built_initial_url_launcher_not_just_a_successful_build() {
    let repo = common::temp_repo();
    let app = repo.join("test.app");
    common::write_ios_app(&app);
    let mut mock = qaren::exec::MockRunner::new();
    mock.expect_run("plutil", CmdOutput::success(&common::ios_app_info()));
    mock.expect_run("vtool", CmdOutput::success("platform IOSSIMULATOR\n"));
    mock.expect_run("otool -L", CmdOutput::success("test.app/binary:\n"));
    mock.expect_run("nm", CmdOutput::success(""));
    assert_eq!(
        ios::verify_app(&mut mock, &app, "com.rndevagent.testapp", "rndatest").unwrap_err(),
        "app does not prove support for direct Metro launch via --initialUrl: binary has no Expo dev launcher code; install expo-dev-client and use a Debug build"
    );
    assert_eq!(mock.remaining(), 0);
}

const DEBUG_LINK: &str = "test.app/binary:\n\t@rpath/binary.debug.dylib (compatibility version 0.0.0, current version 0.0.0)\n";
const FRAMEWORK_LINK: &str = "test.app/image:\n\t@rpath/React.framework/React (compatibility version 0.0.0, current version 0.0.0)\n\t@rpath/EXDevLauncher.framework/EXDevLauncher (compatibility version 0.0.0, current version 0.0.0)\n";
const NO_LINK: &str = "test.app/image:\n\t/usr/lib/libSystem.B.dylib (compatibility version 1.0.0, current version 1356.0.0)\n";
const LAUNCHER_ARGUMENT: &str = "000000000015ce95  --initialUrl\n0000000000154465  --initialUrl\n";

fn write_dev_launcher_framework(app: &std::path::Path) -> std::path::PathBuf {
    let framework = app.join("Frameworks/EXDevLauncher.framework");
    std::fs::create_dir_all(&framework).unwrap();
    let image = framework.join("EXDevLauncher");
    std::fs::write(&image, "framework image").unwrap();
    image
}

// Source: AI-884. A default Expo SDK 59 build links the launcher as a prebuilt framework.
#[test]
fn ios_launcher_verification_reads_the_launcher_framework_the_app_links() {
    for links in [vec![DEBUG_LINK, FRAMEWORK_LINK], vec![FRAMEWORK_LINK]] {
        let repo = common::temp_repo();
        let app = repo.join("test.app");
        common::write_ios_app(&app);
        std::fs::write(app.join("binary.debug.dylib"), "debug image").unwrap();
        let framework = write_dev_launcher_framework(&app);
        let mut mock = qaren::exec::MockRunner::new();
        mock.expect_run("plutil", CmdOutput::success(&common::ios_app_info()));
        mock.expect_run("vtool", CmdOutput::success("platform IOSSIMULATOR\n"));
        for (image, output) in ["binary", "binary.debug.dylib"].iter().zip(&links) {
            mock.expect_run(
                &format!("otool -L {}", app.join(image).display()),
                CmdOutput::success(output),
            );
        }
        mock.expect_run("nm", CmdOutput::success(common::IOS_LAUNCHER_SYMBOLS));
        mock.expect_run("__cstring", CmdOutput::success(LAUNCHER_ARGUMENT));
        let verified = ios::verify_app(&mut mock, &app, "com.rndevagent.testapp", "rndatest");
        assert!(verified.is_ok(), "{verified:?}");
        assert_eq!(mock.remaining(), 0);
        for read in &mock.calls[mock.calls.len() - 2..] {
            assert_eq!(read.args.last().unwrap(), &framework.to_string_lossy());
        }
    }
}

// Source: AI-884. Each refusal names its own cause, without the tools' private output.
#[test]
fn ios_launcher_refusals_name_the_image_and_the_cause() {
    const FRAMEWORK: &str = "Frameworks/EXDevLauncher.framework/EXDevLauncher";
    let failed = || CmdOutput::failed(1, "PRIVATE_BINARY_CONTENT");
    let timed_out = || CmdOutput {
        timed_out: true,
        ..CmdOutput::success("")
    };
    // nm's answer for the framework that Expo ships for Release builds.
    let release_stub = || CmdOutput {
        stderr: "EXDevLauncher: no symbols\n".into(),
        ..CmdOutput::success("")
    };
    let renamed = common::IOS_LAUNCHER_SYMBOLS.replace("start:launchOptions:", "start:options:");
    let linked = |last: Vec<CmdOutput>| {
        let mut reads = vec![
            CmdOutput::success(DEBUG_LINK),
            CmdOutput::success(FRAMEWORK_LINK),
        ];
        reads.extend(last);
        reads
    };
    for (framework_present, reads, cause) in [
        (
            true,
            linked(vec![release_stub()]),
            format!("{FRAMEWORK} has no Expo dev launcher code; install expo-dev-client and use a Debug build"),
        ),
        (
            false,
            linked(vec![]),
            format!("the app links {FRAMEWORK}, but the bundle has no such file"),
        ),
        (
            true,
            linked(vec![CmdOutput::success(&renamed)]),
            format!("the Expo dev launcher in {FRAMEWORK} has no -[EXDevLauncherController start:launchOptions:]; QaReN does not support this expo-dev-launcher version"),
        ),
        (
            true,
            linked(vec![
                CmdOutput::success(common::IOS_LAUNCHER_SYMBOLS),
                CmdOutput::success(""),
            ]),
            format!("the Expo dev launcher in {FRAMEWORK} has no --initialUrl argument; QaReN does not support this expo-dev-launcher version"),
        ),
        (
            true,
            vec![failed()],
            "xcrun otool failed to read binary".into(),
        ),
        (
            true,
            vec![CmdOutput::success(DEBUG_LINK), timed_out()],
            "xcrun otool timed out reading binary.debug.dylib".into(),
        ),
        (
            true,
            linked(vec![failed()]),
            format!("xcrun nm failed to read {FRAMEWORK}"),
        ),
    ] {
        let repo = common::temp_repo();
        let app = repo.join("test.app");
        common::write_ios_app(&app);
        std::fs::write(app.join("binary.debug.dylib"), "debug image").unwrap();
        if framework_present {
            write_dev_launcher_framework(&app);
        }
        let mut mock = qaren::exec::MockRunner::new();
        mock.expect_run("plutil", CmdOutput::success(&common::ios_app_info()));
        mock.expect_run("vtool", CmdOutput::success("platform IOSSIMULATOR\n"));
        for output in reads {
            mock.expect_run("xcrun", output);
        }
        assert_eq!(
            ios::verify_app(&mut mock, &app, "com.rndevagent.testapp", "rndatest").unwrap_err(),
            format!("app does not prove support for direct Metro launch via --initialUrl: {cause}")
        );
        assert_eq!(mock.remaining(), 0, "{cause}");
    }
}

// Source: AI-884. The framework counts only as a regular file inside the bundle.
#[test]
fn ios_launcher_framework_outside_the_bundle_is_refused_before_any_read() {
    let repo = common::temp_repo();
    let app = repo.join("test.app");
    common::write_ios_app(&app);
    let outside = repo.join("outside");
    write_dev_launcher_framework(&outside);
    std::os::unix::fs::symlink(outside.join("Frameworks"), app.join("Frameworks")).unwrap();
    let mut mock = qaren::exec::MockRunner::new();
    assert_eq!(
        ios::verify_app(&mut mock, &app, "com.rndevagent.testapp", "rndatest").unwrap_err(),
        "app bundle contains a symlink or special file"
    );
    assert!(mock.calls.is_empty());
}

#[test]
fn ios_launcher_verification_checks_the_linked_image_and_argument_and_refuses_local_js() {
    for debug in [false, true] {
        for output in [
            CmdOutput::success("0000000100012345  --initialUrl\n"),
            CmdOutput::success("0000000100012345  --initialUrlUnsupported\n"),
            CmdOutput::failed(1, "PRIVATE_BINARY_CONTENT"),
            CmdOutput {
                timed_out: true,
                ..CmdOutput::success("0000000100012345  --initialUrl\n")
            },
        ] {
            let supported = output.ok() && output.stdout == "0000000100012345  --initialUrl\n";
            let repo = common::temp_repo();
            let app = repo.join("test.app");
            common::write_ios_app(&app);
            std::fs::write(app.join("binary.debug.dylib"), "debug image").unwrap();
            let image = app.join(if debug {
                "binary.debug.dylib"
            } else {
                "binary"
            });
            let mut mock = qaren::exec::MockRunner::new();
            mock.expect_run("plutil", CmdOutput::success(&common::ios_app_info()));
            mock.expect_run("vtool", CmdOutput::success("platform IOSSIMULATOR\n"));
            mock.expect_run("otool -L", CmdOutput::success(if debug {
                "test.app/binary:\n  @rpath/binary.debug.dylib (compatibility version 0.0.0, current version 0.0.0)\n"
            } else { "test.app/binary:\n" }));
            if debug {
                mock.expect_run("otool -L", CmdOutput::success(NO_LINK));
            }
            mock.expect_run("nm", CmdOutput::success(common::IOS_LAUNCHER_SYMBOLS));
            mock.expect_run("otool -v -s __TEXT __cstring", output);
            let result = ios::verify_app(&mut mock, &app, "com.rndevagent.testapp", "rndatest");
            assert_eq!(result.is_ok(), supported);
            assert!(!format!("{result:?}").contains("PRIVATE_BINARY_CONTENT"));
            for spec in &mock.calls[mock.calls.len() - 2..] {
                assert_eq!(spec.args.last().unwrap(), &image.to_string_lossy());
                assert_eq!(spec.program, "/bin/bash");
                assert!(spec.args.iter().any(|a| a.contains("| { grep ")));
            }
            assert_eq!(mock.private_inputs.len(), if debug { 6 } else { 5 });
            assert_eq!(mock.remaining(), 0);
        }
    }
    let repo = common::temp_repo();
    let app = repo.join("test.app");
    common::write_ios_app(&app);
    std::fs::write(app.join("main.jsbundle"), "bundled JS bypasses initialUrl").unwrap();
    let mut mock = qaren::exec::MockRunner::new();
    mock.expect_run("plutil", CmdOutput::success(&common::ios_app_info()));
    mock.expect_run("vtool", CmdOutput::success("platform IOSSIMULATOR\n"));
    assert_eq!(
        ios::verify_app(&mut mock, &app, "com.rndevagent.testapp", "rndatest").unwrap_err(),
        "app does not prove support for direct Metro launch via --initialUrl: the bundle contains main.jsbundle, so the app can run without Metro; use a Debug build"
    );
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn ios_launcher_verification_accepts_a_linked_debug_image_with_spaces_in_its_name() {
    let repo = common::temp_repo();
    let app = repo.join("My App.app");
    common::write_ios_app(&app);
    std::fs::rename(app.join("binary"), app.join("My App")).unwrap();
    let image = app.join("My App.debug.dylib");
    std::fs::write(&image, "debug image").unwrap();
    let mut info: serde_json::Value = serde_json::from_str(&common::ios_app_info()).unwrap();
    info["CFBundleExecutable"] = "My App".into();
    std::fs::write(app.join("Info.plist"), info.to_string()).unwrap();
    let mut mock = qaren::exec::MockRunner::new();
    mock.expect_run("plutil", CmdOutput::success(&info.to_string()));
    mock.expect_run("vtool", CmdOutput::success("platform IOSSIMULATOR\n"));
    mock.expect_run(
        "otool -L",
        CmdOutput::success("My App.app/My App:\n\t@rpath/My App.debug.dylib (compatibility version 0.0.0, current version 0.0.0)\n"),
    );
    mock.expect_run(
        &format!("otool -L {}", image.display()),
        CmdOutput::success(NO_LINK),
    );
    mock.expect_run(
        &format!("qaren-probe {}", image.display()),
        CmdOutput::success(common::IOS_LAUNCHER_SYMBOLS),
    );
    mock.expect_run(
        &format!("qaren-probe {}", image.display()),
        CmdOutput::success("0000000100012345  --initialUrl\n"),
    );

    assert!(ios::verify_app(&mut mock, &app, "com.rndevagent.testapp", "rndatest").is_ok());
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn ios_output_requires_exactly_one_app_and_a_usable_matching_simulator_bundle() {
    use qaren::exec::MockRunner;
    use std::os::unix::fs::PermissionsExt;
    let repo = common::temp_repo();
    let output = repo.join("ios-build");
    assert!(ios::built_app(&output).is_err());
    std::fs::create_dir(&output).unwrap();
    assert!(ios::built_app(&output).is_err());
    let app = output.join("one.app");
    common::write_ios_app(&app);
    common::write_ios_app(&output.join("two.app"));
    assert!(ios::built_app(&output).is_err());
    std::fs::remove_dir_all(output.join("two.app")).unwrap();
    assert_eq!(ios::built_app(&output).unwrap(), app);

    for (field, value) in [
        ("CFBundleIdentifier", serde_json::json!("com.other.app")),
        ("CFBundlePackageType", serde_json::json!("FMWK")),
        (
            "CFBundleSupportedPlatforms",
            serde_json::json!(["iPhoneOS"]),
        ),
        ("CFBundleURLTypes", serde_json::json!([])),
        ("CFBundleExecutable", serde_json::json!("../outside")),
        ("CFBundleExecutable", serde_json::json!("missing")),
    ] {
        let mut info: serde_json::Value = serde_json::from_str(&common::ios_app_info()).unwrap();
        info[field] = value;
        let mut mock = MockRunner::new();
        mock.expect_run("plutil", CmdOutput::success(&info.to_string()));
        assert!(
            ios::verify_app(&mut mock, &app, "com.rndevagent.testapp", "rndatest").is_err(),
            "{field}"
        );
        assert_eq!(mock.remaining(), 0);
    }
    for output in [
        CmdOutput::failed(1, "bad plist"),
        CmdOutput::success("{}"),
        CmdOutput::success("not json"),
    ] {
        let mut mock = MockRunner::new();
        mock.expect_run("plutil", output);
        assert!(ios::verify_app(&mut mock, &app, "com.rndevagent.testapp", "rndatest").is_err());
    }
    for output in [
        CmdOutput::failed(1, "not Mach-O"),
        CmdOutput::success("platform IOS\n"),
        CmdOutput::success("platform IOSSIMULATOR\nplatform IOS\n"),
        CmdOutput::success(""),
    ] {
        let mut mock = MockRunner::new();
        mock.expect_run("plutil", CmdOutput::success(&common::ios_app_info()));
        mock.expect_run("vtool", output);
        assert!(ios::verify_app(&mut mock, &app, "com.rndevagent.testapp", "rndatest").is_err());
    }
    std::fs::set_permissions(app.join("binary"), std::fs::Permissions::from_mode(0o644)).unwrap();
    let mut mock = MockRunner::new();
    mock.expect_run("plutil", CmdOutput::success(&common::ios_app_info()));
    assert!(ios::verify_app(&mut mock, &app, "com.rndevagent.testapp", "rndatest").is_err());
    std::os::unix::fs::symlink("/outside", app.join("escape")).unwrap();
    assert!(ios::verify_app(
        &mut MockRunner::new(),
        &app,
        "com.rndevagent.testapp",
        "rndatest"
    )
    .is_err());
}

#[test]
fn ios_sim_lifecycle_commands_are_exact() {
    assert_eq!(
        ios::create_spec("qaren-run1", "devtype", "runtime").args,
        vec!["simctl", "create", "qaren-run1", "devtype", "runtime"]
    );
    let bootstatus = ios::bootstatus_spec("UDID", 420);
    assert_eq!(bootstatus.args, vec!["simctl", "bootstatus", "UDID", "-b"]);
    assert_eq!(bootstatus.timeout_seconds, 420);
    assert_eq!(
        ios::shutdown_spec("UDID").args,
        vec!["simctl", "shutdown", "UDID"]
    );
    assert_eq!(
        ios::delete_spec("UDID").args,
        vec!["simctl", "delete", "UDID"]
    );
    assert_eq!(
        ios::app_container_spec("UDID", "com.x.y").args,
        vec!["simctl", "get_app_container", "UDID", "com.x.y", "app"]
    );
}

#[test]
fn sim_presence_parses_simctl_json() {
    let json = r#"{"devices":{"com.apple.CoreSimulator.SimRuntime.iOS-26-4":[
        {"udid":"AAAA","name":"qaren-run1","state":"Booted"},
        {"udid":"BBBB","name":"other","state":"Shutdown"}]}}"#;
    assert_eq!(
        ios::parse_sim_presence(json, "AAAA"),
        ios::SimPresence::Present {
            name: "qaren-run1".to_string(),
            state: "Booted".to_string()
        }
    );
    assert_eq!(
        ios::parse_sim_presence(json, "CCCC"),
        ios::SimPresence::Absent
    );
    assert_eq!(
        ios::parse_sim_presence("not json", "AAAA"),
        ios::SimPresence::Unparseable
    );
    let missing_name = r#"{"devices":{"rt":[{"udid":"AAAA","state":"Booted"}]}}"#;
    assert_eq!(
        ios::parse_sim_presence(missing_name, "AAAA"),
        ios::SimPresence::Unparseable
    );
}

#[test]
fn selected_ios_simulator_requires_unique_canonical_available_stable_metadata() {
    let udid = "1DC408C4-51DA-4C4F-ACA1-39881C916FDD";
    let runtime = "com.apple.CoreSimulator.SimRuntime.iOS-26-5";
    let device_type = "com.apple.CoreSimulator.SimDeviceType.iPhone-17";
    let sim = serde_json::json!({"udid":udid,"name":"selected","state":"Shutdown",
        "isAvailable":true,"deviceTypeIdentifier":device_type});
    let inventory = |rt: &str, entries: Vec<serde_json::Value>| {
        serde_json::json!({"devices":{rt:entries}}).to_string()
    };
    for (state, expected) in [
        ("Shutdown", ios::SimState::Shutdown),
        ("Booted", ios::SimState::Booted),
    ] {
        let mut entry = sim.clone();
        entry["state"] = state.into();
        let selected =
            ios::parse_selected_sim(&inventory(runtime, vec![entry]), &udid.to_lowercase())
                .unwrap();
        assert_eq!(selected.udid, udid);
        assert_eq!(selected.name, "selected");
        assert_eq!(selected.device_type, device_type);
        assert_eq!(selected.runtime, runtime);
        assert_eq!(selected.state, expected);
    }
    for (field, value) in [
        ("udid", serde_json::json!(udid.to_lowercase())),
        ("udid", serde_json::json!("not-a-uuid")),
        (
            "udid",
            serde_json::json!("76709EFC-0104-4A66-8908-F4F85A76F025"),
        ),
        ("name", serde_json::json!("")),
        ("name", serde_json::json!("   ")),
        ("deviceTypeIdentifier", serde_json::json!("")),
        ("deviceTypeIdentifier", serde_json::json!(42)),
        ("isAvailable", serde_json::json!(false)),
        ("isAvailable", serde_json::json!("true")),
        ("state", serde_json::json!("Booting")),
        ("state", serde_json::json!("Shutting Down")),
        ("state", serde_json::json!("Unknown")),
    ] {
        let mut entry = sim.clone();
        entry[field] = value;
        assert!(
            ios::parse_selected_sim(&inventory(runtime, vec![entry]), udid).is_none(),
            "{field}"
        );
    }
    for field in [
        "udid",
        "name",
        "state",
        "isAvailable",
        "deviceTypeIdentifier",
    ] {
        let mut entry = sim.clone();
        entry.as_object_mut().unwrap().remove(field);
        assert!(
            ios::parse_selected_sim(&inventory(runtime, vec![entry]), udid).is_none(),
            "missing {field}"
        );
    }
    let mut lowercase = sim.clone();
    lowercase["udid"] = udid.to_lowercase().into();
    for json in [
        "not json".into(), "{}".into(), r#"{"devices":[]}"#.into(),
        r#"{"devices":{"bad":{}}}"#.into(),
        inventory(runtime, vec![]),
        inventory(runtime, vec![sim.clone(), sim.clone()]),
        inventory(runtime, vec![sim.clone(), lowercase]),
        inventory("", vec![sim.clone()]),
        inventory("com.apple.CoreSimulator.SimRuntime.iOS-", vec![sim.clone()]),
        inventory("com.apple.CoreSimulator.SimRuntime.watchOS-26-5", vec![sim.clone()]),
        inventory("com.apple.CoreSimulator.SimRuntime.tvOS-26-5", vec![sim.clone()]),
        serde_json::json!({"devices":{runtime:[sim.clone()], "com.apple.CoreSimulator.SimRuntime.watchOS-26-5":[sim.clone()]}}).to_string(),
    ] {
        assert!(ios::parse_selected_sim(&json, udid).is_none(), "{json}");
    }
    for invalid in [
        "",
        "booted",
        "selected",
        "1DC408C451DA4C4FACA139881C916FDD",
        "1DC408C4-51DA-4C4F-ACA1-39881C916FDG",
    ] {
        assert!(ios::parse_selected_sim(&inventory(runtime, vec![sim.clone()]), invalid).is_none());
    }
}

#[test]
fn shutdown_selected_sim_proves_target_inventory_and_exact_shutdown_readback() {
    use ios::SelectedSimShutdown::{
        AlreadyShutdown, InventoryInvalid, InventoryUnavailable, ReadbackInvalid, ShutDown,
        ShutdownFailed,
    };
    let udid = "1DC408C4-51DA-4C4F-ACA1-39881C916FDD";
    let other = "76709EFC-0104-4A66-8908-F4F85A76F025";
    let runtime = "com.apple.CoreSimulator.SimRuntime.iOS-26-5";
    let device_type = "com.apple.CoreSimulator.SimDeviceType.iPhone-17";
    let inventory = |state: &str| {
        serde_json::json!({
            "devices": {
                runtime: [
                    {
                        "udid": udid,
                        "name": "selected",
                        "state": state,
                        "isAvailable": true,
                        "deviceTypeIdentifier": device_type
                    },
                    {
                        "udid": other,
                        "name": "other",
                        "state": "Booted",
                        "isAvailable": true,
                        "deviceTypeIdentifier": device_type
                    }
                ]
            }
        })
        .to_string()
    };

    let mut already = qaren::exec::MockRunner::new();
    already.expect_run(
        "simctl list devices -j",
        CmdOutput::success(&inventory("Shutdown")),
    );
    assert!(matches!(
        ios::shutdown_selected_sim(&mut already, udid, device_type, runtime),
        AlreadyShutdown
    ));
    assert_eq!(already.calls.len(), 1);
    assert_eq!(already.remaining(), 0);

    let mut stopped = qaren::exec::MockRunner::new();
    stopped.expect_run(
        "simctl list devices -j",
        CmdOutput::success(&inventory("Booted")),
    );
    stopped.expect_run(&format!("simctl shutdown {udid}"), CmdOutput::success(""));
    stopped.expect_run(
        "simctl list devices -j",
        CmdOutput::success(&inventory("Shutdown")),
    );
    assert!(matches!(
        ios::shutdown_selected_sim(&mut stopped, udid, device_type, runtime),
        ShutDown
    ));
    assert_eq!(stopped.calls[1].args, ["simctl", "shutdown", udid]);
    assert_eq!(stopped.remaining(), 0);

    for (bad_pre, attempts) in [
        (CmdOutput::failed(1, "simctl unavailable"), 3),
        (
            CmdOutput {
                stderr: "warning".into(),
                ..CmdOutput::success(&inventory("Booted"))
            },
            3,
        ),
        (CmdOutput::success("{}"), 3),
        (
            CmdOutput::success(&inventory("Booted").replace("iPhone-17", "iPhone-16")),
            1,
        ),
        (
            CmdOutput::success(&inventory("Booted").replace("iOS-26-5", "iOS-26-4")),
            1,
        ),
        (CmdOutput::success(&inventory("Booting")), 1),
        (CmdOutput::success(&inventory("Shutting Down")), 1),
    ] {
        let mut mock = qaren::exec::MockRunner::new();
        for _ in 0..attempts {
            mock.expect_run("simctl list devices -j", bad_pre.clone());
        }
        let outcome = ios::shutdown_selected_sim(&mut mock, udid, device_type, runtime);
        if attempts == 1 {
            assert!(matches!(outcome, InventoryInvalid));
        } else {
            assert!(matches!(outcome, InventoryUnavailable(_)));
        }
        assert_eq!(mock.calls.len(), attempts);
        assert_eq!(mock.remaining(), 0);
    }

    for bad_shutdown in [
        CmdOutput::failed(1, "shutdown denied"),
        CmdOutput {
            timed_out: true,
            ..CmdOutput::success("")
        },
    ] {
        let mut mock = qaren::exec::MockRunner::new();
        mock.expect_run(
            "simctl list devices -j",
            CmdOutput::success(&inventory("Booted")),
        );
        mock.expect_run(&format!("simctl shutdown {udid}"), bad_shutdown);
        assert!(matches!(
            ios::shutdown_selected_sim(&mut mock, udid, device_type, runtime),
            ShutdownFailed
        ));
        assert_eq!(mock.calls.len(), 2);
        assert_eq!(mock.remaining(), 0);
    }

    for (bad_after, attempts) in [
        (CmdOutput::failed(1, "readback failed"), 3),
        (
            CmdOutput {
                stderr: "incomplete".into(),
                ..CmdOutput::success(&inventory("Shutdown"))
            },
            3,
        ),
        (CmdOutput::success(&inventory("Booted")), 1),
        (
            CmdOutput::success(&inventory("Shutdown").replace("iPhone-17", "iPhone-16")),
            1,
        ),
        (
            CmdOutput::success(&inventory("Shutdown").replace("iOS-26-5", "iOS-26-4")),
            1,
        ),
    ] {
        let mut mock = qaren::exec::MockRunner::new();
        mock.expect_run(
            "simctl list devices -j",
            CmdOutput::success(&inventory("Booted")),
        );
        mock.expect_run(&format!("simctl shutdown {udid}"), CmdOutput::success(""));
        for _ in 0..attempts {
            mock.expect_run("simctl list devices -j", bad_after.clone());
        }
        assert!(matches!(
            ios::shutdown_selected_sim(&mut mock, udid, device_type, runtime),
            ReadbackInvalid
        ));
        assert_eq!(mock.calls.len(), 2 + attempts);
        assert_eq!(mock.remaining(), 0);
    }
}

#[test]
fn launchctl_parsing_requires_live_pid_and_exact_label() {
    let running = "512\t0\tUIKitApplication:com.rndevagent.testapp[a1b2][rb-legacy]";
    assert!(ios::app_running_in_launchctl(
        running,
        "com.rndevagent.testapp"
    ));
    let dead = "-\t0\tUIKitApplication:com.rndevagent.testapp[a1b2][rb-legacy]";
    assert!(!ios::app_running_in_launchctl(
        dead,
        "com.rndevagent.testapp"
    ));
    let other_app = "512\t0\tUIKitApplication:com.rndevagent.testapp.other[a1b2]";
    assert!(!ios::app_running_in_launchctl(
        other_app,
        "com.rndevagent.testapp"
    ));
    assert_eq!(
        ios::app_pid_in_launchctl(
            &format!("{dead}\n{other_app}\n{running}"),
            "com.rndevagent.testapp"
        ),
        Some(512)
    );
}

#[test]
fn crash_scan_uses_capture_time_instead_of_report_delivery_time() {
    let root = common::temp_repo();
    let udid = "AAAABBBB-1111-2222-3333-444455556666";
    let report = |time: &str, exception: &str| {
        format!("{{\"bundleID\":\"com.apple.springboard\",\"timestamp\":\"2026-10-28 00:23:12.00 +0100\"}}\n{}", serde_json::json!({
            "coalitionName": format!("com.apple.CoreSimulator.SimDevice.{udid}"),
            "captureTime": time,
            "exception": {"type": exception}
        }))
    };
    let since = std::time::UNIX_EPOCH
        + std::time::Duration::from_millis(
            qaren::timefmt::parse_iso8601_utc("2026-10-27T23:23:00Z").unwrap(),
        );
    let path = root.join("SpringBoard.ips");
    std::fs::write(
        &path,
        report("2026-10-28 00:22:29.3603 +0100", "EXC_BAD_ACCESS"),
    )
    .unwrap();
    assert_eq!(
        ios::recent_crash_facts(&root, ios::SPRINGBOARD_BUNDLE_ID, udid, since),
        None
    );
    std::fs::write(&path, report("2026-10-28 00:23:01.1234 +0100", "EXC_CRASH")).unwrap();
    std::fs::File::options()
        .write(true)
        .open(&path)
        .unwrap()
        .set_times(std::fs::FileTimes::new().set_modified(std::time::UNIX_EPOCH))
        .unwrap();
    assert_eq!(
        ios::recent_crash_facts(&root, ios::SPRINGBOARD_BUNDLE_ID, udid, since)
            .unwrap()
            .exception
            .as_deref(),
        Some("EXC_CRASH")
    );
    let newest = root.join("SpringBoard-newest.ips");
    std::fs::write(
        &newest,
        report("2026-10-27 18:23:02.9876 -0500", "EXC_NEWEST"),
    )
    .unwrap();
    std::fs::File::options()
        .write(true)
        .open(&newest)
        .unwrap()
        .set_times(std::fs::FileTimes::new().set_modified(std::time::UNIX_EPOCH))
        .unwrap();
    let facts = ios::recent_crash_facts(&root, ios::SPRINGBOARD_BUNDLE_ID, udid, since).unwrap();
    assert_eq!(facts.exception.as_deref(), Some("EXC_NEWEST"));
    assert_eq!(
        facts.occurred_at_ms,
        qaren::timefmt::parse_iso8601_utc("2026-10-27T23:23:02Z").map(|ms| ms + 987)
    );
    std::fs::remove_file(newest).unwrap();
    for invalid in [
        "",
        "2026-02-30 00:23:01.1234 +0100",
        "2026-10-28 00:23:01.1234 +9960",
    ] {
        std::fs::write(&path, report(invalid, "EXC_CRASH")).unwrap();
        assert_eq!(
            ios::recent_crash_facts(&root, ios::SPRINGBOARD_BUNDLE_ID, udid, since),
            None
        );
    }
}

#[test]
fn crash_report_yields_only_tokens_for_this_app_on_this_simulator() {
    let udid = "AAAABBBB-1111-2222-3333-444455556666";
    let report = |bundle: &str, device: &str, exception: &str, reason: &str| {
        let body = serde_json::json!({
            "pid": 4711,
            "procPath": format!("/Users/someone/Library/Developer/CoreSimulator/Devices/{device}/data/App.app/App"),
            "exception": {"type": exception},
            "termination": {"namespace": "DYLD", "indicator": "Library missing", "reasons": [reason]},
        });
        format!("{{\"bundleID\":\"{bundle}\"}}\n{body}")
    };
    let app = "com.rndevagent.testapp";
    let dylib =
        "Library not loaded: /usr/lib/libMissing.dylib\n  Referenced from: /Users/someone/App";
    assert_eq!(
        ios::parse_crash_report(&report(app, udid, "EXC_CRASH", dylib), app, udid),
        Some(ios::CrashFacts {
            occurred_at_ms: None,
            pid: Some(4711),
            exception: Some("EXC_CRASH".into()),
            termination: Some("DYLD Library missing".into()),
            missing_library: Some("libMissing.dylib".into()),
            missing_library_embedded: false,
        })
    );
    let library = |reason: &str| {
        let facts =
            ios::parse_crash_report(&report(app, udid, "EXC_CRASH", reason), app, udid).unwrap();
        (facts.missing_library, facts.missing_library_embedded)
    };
    assert_eq!(
        library("Library not loaded: @rpath/hermes.framework/hermes\n  Referenced from: /x"),
        (Some("hermes.framework".into()), true)
    );
    assert_eq!(
        library("Library not loaded: @executable_path/Frameworks/libPod.dylib"),
        (Some("libPod.dylib".into()), true)
    );
    assert_eq!(
        library("Library not loaded: /System/Library/Frameworks/ActivityKit.framework/ActivityKit"),
        (Some("ActivityKit.framework".into()), false)
    );
    let leaky = ios::parse_crash_report(
        &report(
            app,
            udid,
            "/Users/someone/secret",
            "Library not loaded: @rpath/My SDK.framework/My SDK\n  Referenced from: /Users/someone/App",
        ),
        app,
        udid,
    )
    .unwrap();
    assert_eq!(
        (
            leaky.exception,
            leaky.missing_library,
            leaky.missing_library_embedded
        ),
        (None, Some("My SDK.framework".into()), true)
    );
    assert_eq!(
        ios::parse_crash_report(&report("other.app", udid, "EXC_CRASH", dylib), app, udid),
        None
    );
    assert_eq!(
        ios::parse_crash_report(&report(app, "FFFF", "EXC_CRASH", dylib), app, udid),
        None
    );
    assert_eq!(ios::parse_crash_report("not json", app, udid), None);
}

#[test]
fn install_refusal_is_transient_only_for_the_install_coordination_signature() {
    let refusal = "An error was encountered processing the command (domain=IXErrorDomain, code=2):\nSimulator device failed to install the application.\nFailed to locate promise.\nUnderlying error (domain=IXErrorDomain, code=2):\n\tFailed to set metadata for <bundle>\n\tFailed to create promise.";
    assert!(ios::install_refusal_is_transient(refusal));
    for transient in ["ixerrordomain PROMISE", "IXERRORDOMAIN metadata"] {
        assert!(ios::install_refusal_is_transient(transient), "{transient}");
    }
    for terminal in [
        "An error was encountered processing the command (domain=NSPOSIXErrorDomain, code=2):\nFailed to install the requested application",
        "An error was encountered processing the command (domain=IXErrorDomain, code=2):\nSimulator device failed to install the application.",
        "The application's bundle has no valid signature",
        "NSPOSIXErrorDomain failed to create promise",
        "NSPOSIXErrorDomain failed to set metadata",
        "IXErrorDomainOther failed to create promise",
        "Failed to set metadata",
        "Device is not booted",
        "Invalid bundle",
        "",
    ] {
        assert!(!ios::install_refusal_is_transient(terminal), "{terminal}");
    }
}

#[test]
fn runner_host_inventory_is_bounded_complete_and_tri_state() {
    use ios::RunnerHostPresence::{Absent, Present, Unknown};
    let app = "dev.lykhoyda.rndevagent.fastrunner";
    let test = format!("{app}.uitests.xctrunner");
    for (rows, expected) in [
        ("1 0 com.apple.SpringBoard\n".into(), Absent),
        (
            format!("42 0 UIKitApplication:{app}[abc][rb-legacy]\n"),
            Present,
        ),
        (format!("43 0 UIKitApplication:{test}[abc]\n"), Present),
        (
            format!("- -9 UIKitApplication:{app}[abc]\n- 0 UIKitApplication:{test}[def]\n"),
            Absent,
        ),
        (
            format!(
                "42 0 UIKitApplication:{app}.other[abc]\n43 0 UIKitApplication:other.{app}[def]\n"
            ),
            Absent,
        ),
        (format!("42 0 {test}\n"), Present),
        (
            format!("42 0 UIKitApplication:{app}[abc]\nbroken\n"),
            Unknown,
        ),
        (format!("42 0 UIKitApplication:{app}\n"), Unknown),
        (format!("42 0 UIKitApplication:{app}[abc\n"), Unknown),
        (format!("42 0 UIKitApplication:{app}[]\n"), Unknown),
        (format!("42 0 UIKitApplication:{app}[abc]junk\n"), Unknown),
        ("".into(), Unknown),
        ("1 0 com.apple.SpringBoard".into(), Unknown),
        ("1 0 com.apple.SpringBoard\n\n".into(), Unknown),
        (
            "1 0 com.apple.SpringBoard\n1 0 com.apple.SpringBoard\n".into(),
            Unknown,
        ),
        ("1 0\n".into(), Unknown),
        ("1 0 com.apple.SpringBoard extra\n".into(), Unknown),
        ("-1 0 com.apple.SpringBoard\n".into(), Unknown),
        ("0 0 com.apple.SpringBoard\n".into(), Unknown),
        ("+1 0 com.apple.SpringBoard\n".into(), Unknown),
        ("1 status com.apple.SpringBoard\n".into(), Unknown),
        ("1 0 com.apple.\0SpringBoard\n".into(), Unknown),
        ("1 0 com.apple.\u{fffd}SpringBoard\n".into(), Unknown),
        ("1 0 com.apple.SpringBoard\r\n".into(), Unknown),
        (format!("1 0 {}\n", "x".repeat(1024 * 1024)), Unknown),
        (
            (1..=16_385)
                .map(|i| format!("{i} 0 service.{i}\n"))
                .collect(),
            Unknown,
        ),
    ] {
        assert_eq!(
            ios::parse_runner_hosts(&format!("PID\tStatus\tLabel\n{rows}")),
            expected,
            "rows: {:?}",
            &rows[..rows.len().min(150)]
        );
    }
    for raw in [
        "",
        "1 0 com.apple.SpringBoard\n",
        "pid status label\n1 0 com.apple.SpringBoard\n",
    ] {
        assert_eq!(ios::parse_runner_hosts(raw), Unknown);
    }
    let prefix = "PID Status Label\n1 0 ";
    let at_capture_boundary = format!("{prefix}{}\n", "x".repeat(1024 * 1024 - prefix.len() - 1));
    assert_eq!(ios::parse_runner_hosts(&at_capture_boundary), Unknown);
}

#[test]
fn runner_host_probe_requires_exact_inventory_and_clean_scoped_output() {
    use ios::RunnerHostPresence::{Absent, Unknown};
    let udid = "AAAABBBB-1111-2222-3333-444455556666";
    let sim = serde_json::json!({"udid":udid,"state":"Booted","isAvailable":true,
        "name":"selected","deviceTypeIdentifier":"com.apple.CoreSimulator.SimDeviceType.iPhone-17"});
    let inventory = |sims: Vec<serde_json::Value>| {
        serde_json::json!({"devices":{
            "com.apple.CoreSimulator.SimRuntime.iOS-26-4":sims
        }})
        .to_string()
    };
    let mut shutdown = sim.clone();
    shutdown["state"] = "Shutdown".into();
    let mut other = sim.clone();
    other["udid"] = "BBBBBBBB-1111-2222-3333-444455556666".into();
    for (raw, expected) in [
        (inventory(vec![shutdown.clone(), other.clone()]), Absent),
        (inventory(vec![other]), Unknown),
        (inventory(vec![shutdown.clone(), shutdown]), Unknown),
        (
            inventory(vec![sim.clone()]).replace("Booted", "Booting"),
            Unknown,
        ),
        (
            inventory(vec![sim.clone()]).replace("true", "false"),
            Unknown,
        ),
        (
            inventory(vec![sim.clone()]).replace("iOS-26-4", "tvOS-26-4"),
            Unknown,
        ),
        (
            inventory(vec![sim.clone()]).replace(udid, &udid.to_ascii_lowercase()),
            Unknown,
        ),
        ("{\"devices\":{}}".into(), Unknown),
        ("{\"devices\":".into(), Unknown),
    ] {
        let mut mock = qaren::exec::MockRunner::new();
        mock.expect_run("simctl list devices -j", CmdOutput::success(&raw));
        assert_eq!(ios::probe_runner_hosts(&mut mock, udid), expected);
        assert_eq!(mock.remaining(), 0);
        assert_eq!(mock.calls.len(), 1);
    }
    let clear = "PID Status Label\n1 0 com.apple.SpringBoard\n";
    for output in [
        CmdOutput::failed(1, ""),
        CmdOutput {
            timed_out: true,
            ..CmdOutput::success(clear)
        },
        CmdOutput {
            stderr: "warning".into(),
            ..CmdOutput::success(clear)
        },
        CmdOutput {
            exit_code: None,
            ..CmdOutput::success(clear)
        },
    ] {
        let mut mock = qaren::exec::MockRunner::new();
        mock.expect_run(
            "simctl list devices -j",
            CmdOutput::success(&inventory(vec![sim.clone()])),
        );
        mock.expect_run(&format!("simctl spawn {udid} launchctl list"), output);
        assert_eq!(ios::probe_runner_hosts(&mut mock, udid), Unknown);
        assert_eq!(mock.remaining(), 0);
    }
    for invalid in ["booted", "", "other", &udid.to_ascii_lowercase()] {
        let mut mock = qaren::exec::MockRunner::new();
        assert_eq!(ios::probe_runner_hosts(&mut mock, invalid), Unknown);
        assert!(mock.calls.is_empty());
    }
}

#[test]
fn port_owner_parsing_is_strict() {
    let free = CmdOutput {
        exit_code: Some(1),
        ..Default::default()
    };
    assert_eq!(metro::parse_port_owner(&free), metro::PortOwners::Free);
    let owned = CmdOutput::success("4242\n");
    assert_eq!(
        metro::parse_port_owner(&owned),
        metro::PortOwners::Owned(4242)
    );
    let multiple = CmdOutput::success("4242\n4243\n");
    assert_eq!(
        metro::parse_port_owner(&multiple),
        metro::PortOwners::Multiple
    );
    let garbled = CmdOutput::success("4242\nnot-a-pid\n");
    assert_eq!(
        metro::parse_port_owner(&garbled),
        metro::PortOwners::Unknown
    );
    let error_exit = CmdOutput::failed(2, "lsof: bad flag");
    assert_eq!(
        metro::parse_port_owner(&error_exit),
        metro::PortOwners::Unknown
    );
    let exit1_with_stderr = CmdOutput {
        exit_code: Some(1),
        stderr: "warning".to_string(),
        ..Default::default()
    };
    assert_eq!(
        metro::parse_port_owner(&exit1_with_stderr),
        metro::PortOwners::Unknown
    );
    let timed_out = CmdOutput {
        timed_out: true,
        ..Default::default()
    };
    assert_eq!(
        metro::parse_port_owner(&timed_out),
        metro::PortOwners::Unknown
    );
}

#[test]
fn holder_and_sim_name_derive_from_run_id() {
    assert_eq!(
        android::holder("nuc-android-20260812T160000Z"),
        "qaren-nuc-android-20260812T160000Z"
    );
    assert_eq!(
        ios::sim_name("ios-simulator-20260812T160000Z"),
        "qaren-ios-simulator-20260812T160000Z"
    );
}

#[test]
fn app_removal_commands_are_exact_and_routed_through_the_private_server() {
    let adb = Path::new("/sdk/platform-tools/adb");
    let private = (
        "ADB_SERVER_SOCKET".to_string(),
        "tcp:127.0.0.1:15037".to_string(),
    );
    let apk = "/data/app/~~AbC==/com.rndevagent.testapp-XyZ==/base.apk";

    let list = android::pm_list_packages_with_kept_data_spec(
        adb,
        15037,
        "127.0.0.1:5555",
        "com.rndevagent.testapp",
    );
    assert_eq!(list.label, "adb-pm-list-packages");
    assert_eq!(list.program, "/sdk/platform-tools/adb");
    assert_eq!(
        list.args,
        vec![
            "-s",
            "127.0.0.1:5555",
            "shell",
            "pm",
            "list",
            "packages",
            "-u",
            "com.rndevagent.testapp"
        ]
    );
    assert_eq!(list.env, vec![private.clone()]);

    let hash = android::sha256sum_spec(adb, 15037, "127.0.0.1:5555", apk);
    assert_eq!(hash.label, "adb-sha256sum");
    assert_eq!(
        hash.args,
        vec!["-s", "127.0.0.1:5555", "shell", "sha256sum", apk]
    );
    assert_eq!(hash.env, vec![private.clone()]);

    let uninstall = android::uninstall_spec(adb, 15037, "127.0.0.1:5555", "com.rndevagent.testapp");
    assert_eq!(uninstall.label, "adb-uninstall");
    assert_eq!(
        uninstall.args,
        vec![
            "-s",
            "127.0.0.1:5555",
            "uninstall",
            "com.rndevagent.testapp"
        ],
        "no -k: the app's data must go with the package"
    );
    assert_eq!(uninstall.env, vec![private]);
    assert_eq!(uninstall.timeout_seconds, 120);
}

#[test]
fn app_removal_parsers_are_strict() {
    let apk = "/data/app/~~AbC-1==/com.rndevagent.testapp-XyZ_2==/base.apk";
    assert_eq!(
        android::pm_path_packages(&format!("package:{apk}\n")),
        vec![apk.to_string()]
    );
    assert!(android::pm_path_packages("").is_empty());
    assert!(android::pm_path_packages("error: device offline\n").is_empty());

    assert!(android::is_user_base_apk_path(apk));
    assert!(android::is_user_base_apk_path(
        "/data/app/com.foo-1/base.apk"
    ));
    for bad in [
        "/system/priv-app/Foo/base.apk",
        "/data/app/../../system/base.apk",
        "/data/app/x/split_config.arm64_v8a.apk",
        "/data/app/x/base.apk; rm -rf /",
        "/data/app/x/base.apk\n/data/app/y/base.apk",
        "/data/app/x y/base.apk",
        "",
    ] {
        assert!(!android::is_user_base_apk_path(bad), "{bad:?}");
    }

    let sha = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    assert_eq!(
        android::parse_sha256sum(&format!("{sha}  {apk}\n"), apk).as_deref(),
        Some(sha)
    );
    assert_eq!(
        android::parse_sha256sum(&format!("{}  {apk}\n", sha.to_uppercase()), apk).as_deref(),
        Some(sha),
        "hex case is normalised"
    );
    for bad in [
        format!("{sha}  /data/app/other/base.apk\n"),
        format!("{sha}\n"),
        format!("{}  {apk}\n", &sha[..63]),
        format!("{sha}  {apk}\n{sha}  {apk}\n"),
        format!("{sha}  {apk} trailing\n"),
        "sha256sum: No such file or directory\n".to_string(),
        String::new(),
    ] {
        assert!(android::parse_sha256sum(&bad, apk).is_none(), "{bad:?}");
    }

    assert!(android::package_list_has_exact(
        "package:com.rndevagent.testapp.dev\npackage:com.rndevagent.testapp\n",
        "com.rndevagent.testapp"
    ));
    assert!(!android::package_list_has_exact(
        "package:com.rndevagent.testapp.dev\n",
        "com.rndevagent.testapp"
    ));
    assert!(!android::package_list_has_exact(
        "",
        "com.rndevagent.testapp"
    ));
}

#[test]
fn metro_never_passes_ci_into_app_config_evaluation() {
    let spec = metro::start_spec(
        Path::new("/repo/app"),
        8791,
        metro::Listen::Loopback,
        false,
        &[],
        None,
    );
    assert_eq!(spec.unset, ["CI"]);
    assert!(!spec.env.iter().any(|(k, _)| k == "CI"));
}

// Issue 1484: both starts carry IPv4-first options and the listen pin and keep the dev server off the
// local network's announcements; only iOS passes --localhost, Android keeps its adb-reverse path.
#[test]
fn ios_metro_binds_to_loopback_and_android_metro_keeps_its_reverse_path() {
    let root = Path::new("/repo/app");
    let runtime = Path::new("/runs/r/runtime-version-pin.cjs");
    let pin = Path::new("/runs/r/metro-listen-pin.cjs");
    let ios = metro::start_spec(root, 8791, metro::Listen::Loopback, false, &[runtime, pin], None);
    let android = metro::start_spec(root, 8791, metro::Listen::Default, false, &[pin], None);
    let ios_options = "--dns-result-order=ipv4first --require \"/runs/r/runtime-version-pin.cjs\" --require \"/runs/r/metro-listen-pin.cjs\"";
    let android_options = "--dns-result-order=ipv4first --require \"/runs/r/metro-listen-pin.cjs\"";
    assert_eq!(
        ios.args,
        [
            format!("--config.node-options={ios_options}").as_str(),
            "exec",
            "expo",
            "start",
            "--port",
            "8791",
            "--localhost"
        ]
    );
    assert_eq!(
        android.args,
        [
            format!("--config.node-options={android_options}").as_str(),
            "exec",
            "expo",
            "start",
            "--port",
            "8791"
        ]
    );
    for (spec, options) in [(&ios, ios_options), (&android, android_options)] {
        for key in ["NODE_OPTIONS", "npm_config_node_options"] {
            assert!(spec.env.contains(&(key.into(), options.into())), "{key}");
        }
        assert!(spec
            .env
            .contains(&("EXPO_UNSTABLE_BONJOUR".into(), "0".into())));
    }
    assert!(!android
        .env
        .iter()
        .any(|(k, _)| k == "REACT_NATIVE_PACKAGER_HOSTNAME"));
}

#[test]
fn ipv4_first_and_the_preload_are_appended_to_the_callers_node_options() {
    assert_eq!(
        metro::node_options(None, &[]),
        "--dns-result-order=ipv4first"
    );
    assert_eq!(
        metro::node_options(Some("  "), &[]),
        "--dns-result-order=ipv4first"
    );
    assert_eq!(
        metro::node_options(Some("--max-old-space-size=4096"), &[]),
        "--max-old-space-size=4096 --dns-result-order=ipv4first"
    );
    assert_eq!(
        metro::node_options(
            Some("--max-old-space-size=4096"),
            &[Path::new("/runs/a b/\"q\\/runtime-version-pin.cjs")]
        ),
        r#"--max-old-space-size=4096 --dns-result-order=ipv4first --require "/runs/a b/\"q\\/runtime-version-pin.cjs""#
    );
}

#[test]
fn two_preloads_are_appended_in_order_after_the_base_options() {
    // Issue 1484: the iOS start passes the runtime-version pin and then the listen pin.
    let first = Path::new("/runs/a/runtime-version-pin.cjs");
    let second = Path::new("/runs/a/metro-listen-pin.cjs");
    assert_eq!(
        metro::node_options(Some("--max-old-space-size=4096"), &[first, second]),
        "--max-old-space-size=4096 --dns-result-order=ipv4first --require \"/runs/a/runtime-version-pin.cjs\" --require \"/runs/a/metro-listen-pin.cjs\""
    );
}

#[test]
fn a_configured_pnpm_node_options_is_composed_and_passed_both_ways() {
    let root = Path::new("/repo/app");
    let preload = Path::new("/runs/a b/runtime-version-pin.cjs");
    for base in [
        None,
        Some("--max-old-space-size=4096"),
        Some(r#"--require "./setup.cjs""#),
    ] {
        let expected = match base {
            None => "--dns-result-order=ipv4first --require \"/runs/a b/runtime-version-pin.cjs\"".to_string(),
            Some(base) => format!("{base} --dns-result-order=ipv4first --require \"/runs/a b/runtime-version-pin.cjs\""),
        };
        for listen in [metro::Listen::Loopback, metro::Listen::Default] {
            let spec = metro::start_spec(root, 8791, listen, false, &[preload], base);
            for key in ["NODE_OPTIONS", "npm_config_node_options"] {
                assert!(
                    spec.env.contains(&(key.into(), expected.clone())),
                    "{listen:?} {key}"
                );
            }
        }
    }
}

// R9: the restart's start drops --localhost but keeps every option of the loopback start and pins the advertised host.
// Issue 1484: it gains only the switch that keeps it off the local network's announcements; prepare passes it no listen pin.
#[test]
fn the_all_interfaces_start_keeps_the_loopback_options_and_pins_the_advertised_host() {
    let root = Path::new("/repo/app");
    let preload = Path::new("/runs/r/runtime-version-pin.cjs");
    let base = Some("--max-old-space-size=4096");
    let loopback = metro::start_spec(
        root,
        8791,
        metro::Listen::Loopback,
        true,
        &[preload],
        base,
    );
    let pinned = metro::start_spec(
        root,
        8791,
        metro::Listen::AllPinned,
        true,
        &[preload],
        base,
    );
    let options = "--max-old-space-size=4096 --dns-result-order=ipv4first --require \"/runs/r/runtime-version-pin.cjs\"";
    assert_eq!(
        pinned.args,
        [
            format!("--config.node-options={options}").as_str(),
            "exec",
            "expo",
            "start",
            "--port",
            "8791"
        ]
    );
    assert_eq!(pinned.args[..], loopback.args[..loopback.args.len() - 1]);
    assert_eq!(
        loopback.args.last().map(String::as_str),
        Some("--localhost")
    );
    for key in ["NODE_OPTIONS", "npm_config_node_options"] {
        assert!(pinned.env.contains(&(key.into(), options.into())), "{key}");
    }
    let hostname = (
        "REACT_NATIVE_PACKAGER_HOSTNAME".to_string(),
        "127.0.0.1".to_string(),
    );
    assert!(pinned.env.contains(&hostname));
    assert!(pinned
        .env
        .contains(&("EXPO_UNSTABLE_BONJOUR".into(), "0".into())));
    // Apart from the pinned host, the environment is the loopback start's.
    let mut without_host = pinned.env.clone();
    without_host.retain(|entry| entry != &hostname);
    assert_eq!(without_host, loopback.env);
    assert_eq!(pinned.unset, loopback.unset);
    assert_eq!(pinned.cwd, loopback.cwd);
    assert!(!loopback
        .env
        .iter()
        .any(|(k, _)| k == "REACT_NATIVE_PACKAGER_HOSTNAME"));
}

#[test]
fn metro_logs_each_request_on_receipt_to_the_drained_stderr() {
    let spec = metro::start_spec(
        Path::new("/repo/app"),
        8791,
        metro::Listen::Loopback,
        false,
        &[],
        None,
    );
    assert!(spec
        .env
        .contains(&("DEBUG".to_string(), "Metro:Server,Metro:HMR".to_string())));
    assert!(!spec.env.iter().any(|(k, _)| k == "LOG_EVENTS"));
}

#[test]
fn the_request_probe_hits_a_non_bundle_path_on_the_runs_metro() {
    let spec = metro::request_probe_spec(8791);
    assert_eq!(spec.label, "metro-request-probe");
    assert_eq!(
        spec.args,
        [
            "-s",
            "-o",
            "/dev/null",
            "http://127.0.0.1:8791/qaren-request-probe"
        ],
        "a 404 from the unhandled path is the expected answer"
    );
}

#[test]
fn an_unset_variable_wins_over_the_spec_and_the_parent_environment() {
    use qaren::exec::{CmdSpec, RealRunner, Runner};
    let spec = CmdSpec::new("env", "/usr/bin/env", &[], 10)
        .env("CI", "1")
        .env("KEEP", "1")
        .env_remove("CI");
    let output = RealRunner::new().run(&spec);
    assert!(output.ok());
    assert!(output.stdout.lines().any(|l| l == "KEEP=1"));
    assert!(!output.stdout.lines().any(|l| l.starts_with("CI=")));
}

#[test]
fn expo_fingerprint_evaluates_config_in_the_ios_build_environment() {
    let root = Path::new("/repo/app");
    let build = ios::build_spec(root, Path::new("/runs/x/out"), 1800, None, None, false);
    let fingerprint =
        qaren::fingerprint::expo_fingerprint_spec("expo-fingerprint", root, &["cli.js"]);
    assert_eq!(fingerprint.program, build.program);
    assert_eq!(fingerprint.args[0], build.args[0]);
    assert_eq!(fingerprint.cwd, build.cwd);
    assert_eq!(fingerprint.unset, build.unset);
    assert_eq!(fingerprint.env, build.env);
    assert_eq!(fingerprint.timeout_seconds, 120);
}

#[test]
fn android_launch_deactivates_the_dev_menu_auto_launch() {
    let raw = "rndatest://expo-development-client/?url=http%3A%2F%2F127.0.0.1%3A8791%2F%3FdisableOnboarding%3D1&disableFab=1&__expo_disable_fab=1&__expo_disable_auto_launch=1";
    let spec = android::am_start_deeplink_spec(
        Path::new("/sdk/adb"),
        5038,
        "127.0.0.1:15555",
        raw,
        "com.rndevagent.testapp",
    );
    let args: Vec<&str> = spec.args.iter().map(String::as_str).collect();
    let start = args.iter().position(|a| *a == "start").unwrap();
    let quoted = format!("'{raw}'");
    assert_eq!(
        &args[start..],
        [
            "start",
            "-a",
            "android.intent.action.VIEW",
            "--ez",
            "EXDevMenuDisableAutoLaunch",
            "true",
            "-d",
            quoted.as_str(),
            "com.rndevagent.testapp",
        ]
    );
}

#[test]
fn borrowed_adb_server_port_is_loopback_only_and_defaults_to_5037() {
    use android::borrowed_server_port as port;
    assert_eq!(port(None, None), Ok(5037));
    assert_eq!(port(Some(""), Some("")), Ok(5037));
    assert_eq!(port(None, Some("5147")), Ok(5147));
    assert_eq!(port(Some("tcp:127.0.0.1:5147"), Some("6000")), Ok(5147));
    assert_eq!(port(Some("tcp:localhost:5148"), None), Ok(5148));
    for bad in [
        "tcp:10.0.0.5:5037",
        "tcp:0.0.0.0:5037",
        "localabstract:adb",
        "tcp:127.0.0.1:0",
        "tcp:127.0.0.1:99999",
        "tcp:127.0.0.1:",
    ] {
        assert!(port(Some(bad), None).is_err(), "{bad}");
    }
    assert!(port(None, Some("adb")).is_err());
}

#[test]
fn adb_devices_lists_serial_state_pairs_without_the_header() {
    let out = "* daemon started successfully\nList of devices attached\nemulator-5554\tdevice\nemulator-5556\toffline\n0A1B2C3D\tunauthorized usb:1-1\n\n";
    assert_eq!(
        android::parse_devices(out),
        vec![
            ("emulator-5554".to_string(), "device".to_string()),
            ("emulator-5556".to_string(), "offline".to_string()),
            ("0A1B2C3D".to_string(), "unauthorized".to_string()),
        ]
    );
    assert!(android::parse_devices("List of devices attached\n\n").is_empty());
    // adb's text for a device this account cannot open (R1); an unreadable serial prints as
    // `????????????` (older adb) or `(no serial number)`, which has spaces; rows split at the tab.
    let no_permissions = "0A1B2C3D\tno permissions (user in plugdev group; are your udev rules wrong?); see [http://developer.android.com/tools/device.html]\n\
                          ????????????\tno permissions (missing udev rules? user is in the plugdev group); see [http://developer.android.com/tools/device.html]\n\
                          (no serial number)\tno permissions (missing udev rules? user is in the plugdev group); see [http://developer.android.com/tools/device.html]\n\
                          0A1B2C3E\tno\n\
                          0A1B2C3F  unauthorized\n";
    assert_eq!(
        android::parse_devices(no_permissions),
        vec![
            ("0A1B2C3D".to_string(), "no permissions".to_string()),
            ("????????????".to_string(), "no permissions".to_string()),
            (
                "(no serial number)".to_string(),
                "no permissions".to_string()
            ),
            ("0A1B2C3E".to_string(), "no".to_string()),
            ("0A1B2C3F".to_string(), "unauthorized".to_string()),
        ]
    );
    assert_eq!(
        android::parse_avd_name("Pixel_9_API_37\r\nOK\r\n").as_deref(),
        Some("Pixel_9_API_37")
    );
    assert_eq!(android::parse_avd_name("OK\n"), None);
}

#[test]
fn borrowed_emulator_reads_go_through_the_borrowed_server_and_pin_the_serial() {
    let adb = Path::new("/sdk/platform-tools/adb");
    for (spec, args) in [
        (android::devices_spec(adb, 5147), vec!["devices"]),
        (
            android::getprop_spec(adb, 5147, "emulator-5554", "ro.product.cpu.abi"),
            vec![
                "-s",
                "emulator-5554",
                "shell",
                "getprop",
                "ro.product.cpu.abi",
            ],
        ),
        (
            android::avd_name_spec(adb, 5147, "emulator-5554"),
            vec!["-s", "emulator-5554", "emu", "avd", "name"],
        ),
    ] {
        assert_eq!(spec.program, "/sdk/platform-tools/adb");
        assert_eq!(spec.args, args);
        assert!(spec.env.contains(&(
            "ADB_SERVER_SOCKET".to_string(),
            "tcp:127.0.0.1:5147".to_string()
        )));
    }
}

#[test]
fn gradle_assemble_is_finite_abi_limited_and_daemonless() {
    let spec = android::gradle_assemble_spec(Path::new("/w/test-app"), "arm64-v8a", 2400, None);
    assert_eq!(spec.program, "./gradlew");
    assert!(!spec.env.iter().any(|(k, _)| k == "GRADLE_OPTS"));
    assert_eq!(
        spec.args,
        [
            ":app:assembleDebug",
            "-PreactNativeArchitectures=arm64-v8a",
            "--no-daemon",
            "--console=plain"
        ]
    );
    assert_eq!(spec.cwd.as_deref(), Some(Path::new("/w/test-app/android")));
    assert_eq!(spec.timeout_seconds, 2400);
    assert!(spec.env.contains(&("CI".to_string(), "1".to_string())));
    assert!(spec
        .env
        .contains(&("EXPO_NO_TELEMETRY".to_string(), "1".to_string())));
    assert!(!spec.env.iter().any(|(k, _)| k == "ANDROID_HOME"));
}

fn one_reply_server(reply: Option<&'static [u8]>) -> u16 {
    one_reply_to(b"000chost:version", reply)
}

fn one_reply_to(expected: &'static [u8; 16], reply: Option<&'static [u8]>) -> u16 {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    std::thread::spawn(move || {
        use std::io::{Read, Write};
        let (mut stream, _) = listener.accept().unwrap();
        let mut request = [0u8; 16];
        stream.read_exact(&mut request).unwrap();
        assert_eq!(&request, expected);
        match reply {
            Some(bytes) => stream.write_all(bytes).unwrap(),
            None => std::thread::sleep(std::time::Duration::from_secs(3)),
        }
    });
    port
}

#[test]
fn adb_server_version_speaks_the_host_protocol_and_fails_closed() {
    assert_eq!(
        android::server_version(one_reply_server(Some(b"OKAY00040029"))),
        Ok(41)
    );
    for reply in [
        Some(&b"FAIL0007unknown"[..]),
        Some(&b"OKAY0004"[..]),
        Some(&b"OKAY00040g29"[..]),
        Some(&b"HTTP/1.1 400"[..]),
        None,
    ] {
        let started = std::time::Instant::now();
        let port = one_reply_server(reply);
        assert!(android::server_version(port).is_err(), "{reply:?}");
        assert!(
            started.elapsed() < std::time::Duration::from_secs(2),
            "{reply:?}"
        );
    }
    let closed = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = closed.local_addr().unwrap().port();
    drop(closed);
    assert!(android::server_version(port).is_err());
}

#[test]
fn adb_server_devices_reads_the_list_through_the_host_protocol() {
    let devices = |reply| android::server_devices(one_reply_to(b"000chost:devices", Some(reply)));
    assert_eq!(devices(b"OKAY0000"), Ok(String::new()));
    assert_eq!(
        devices(b"OKAY002bemulator-5554\tdevice\n0A1B2C3D\tunauthorized\n"),
        Ok("emulator-5554\tdevice\n0A1B2C3D\tunauthorized\n".to_string())
    );
    let refused = devices(b"FAIL0010device not found").unwrap_err();
    assert!(refused.contains("device not found"), "{refused}");
    for reply in [&b"OKAY002a0A1B2C3D"[..], b"OKAY00x0", b"HTTP/1.1 400"] {
        let error = devices(reply).unwrap_err();
        assert!(error.contains("127.0.0.1:"), "{error}");
    }
    // The version reply is 1 to 8 hex digits; a longer body is not an adb version.
    assert!(android::server_version(one_reply_server(Some(b"OKAY0009000000029"))).is_err());
    // A refusal keeps its message whatever the success cap.
    let refused = android::server_version(one_reply_server(Some(b"FAIL0010device not found")));
    assert!(refused.unwrap_err().contains("device not found"));
    // ...within its own 1 KiB cap: a longer refusal is not adb.
    let oversized = android::server_version(one_reply_server(Some(b"FAIL0401x"))).unwrap_err();
    assert!(
        oversized.contains("did not answer as an adb server"),
        "{oversized}"
    );
}

#[test]
fn adb_server_query_bounds_the_whole_reply_not_each_read() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    std::thread::spawn(move || {
        use std::io::{Read, Write};
        let (mut stream, _) = listener.accept().unwrap();
        let mut request = [0u8; 16];
        stream.read_exact(&mut request).unwrap();
        let _ = stream.write_all(b"OKAY0010");
        for _ in 0..16 {
            std::thread::sleep(std::time::Duration::from_millis(250));
            if stream.write_all(b"x").is_err() {
                return;
            }
        }
    });
    let started = std::time::Instant::now();
    assert!(android::server_devices(port).is_err());
    // The listener trickles for 4 s; the reply deadline is 1 s, with load margin.
    assert!(started.elapsed() < std::time::Duration::from_secs(3));
}

// A scripted adb server for one transport-then-shell exchange: each step reads the framed request it
// expects, then writes its reply; the last reply is followed by closing the connection.
fn shell_server(steps: Vec<(&'static str, &'static [u8])>, hold: Option<std::time::Duration>) -> u16 {
    shell_server_after(std::time::Duration::ZERO, steps, hold)
}

// As shell_server, each reply sent only after `delay`, as a server waiting on a slow device does.
fn shell_server_after(
    delay: std::time::Duration,
    steps: Vec<(&'static str, &'static [u8])>,
    hold: Option<std::time::Duration>,
) -> u16 {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    std::thread::spawn(move || {
        use std::io::{Read, Write};
        let (mut stream, _) = listener.accept().unwrap();
        for (expected, reply) in steps {
            let framed = format!("{:04x}{expected}", expected.len());
            let mut request = vec![0u8; framed.len()];
            stream.read_exact(&mut request).unwrap();
            assert_eq!(String::from_utf8_lossy(&request), framed);
            std::thread::sleep(delay);
            if stream.write_all(reply).is_err() {
                return;
            }
        }
        if let Some(hold) = hold {
            std::thread::sleep(hold);
        }
    });
    port
}

#[test]
fn adb_server_shell_reads_a_device_property_through_the_host_protocol() {
    const TRANSPORT: &str = "host:transport:emulator-5554";
    const GETPROP: &str = "shell:getprop sys.boot_completed";
    let shell = |port| android::server_shell(port, "emulator-5554", "getprop sys.boot_completed", 256);
    let booted = shell_server(vec![(TRANSPORT, b"OKAY"), (GETPROP, b"OKAY1\r\n")], None);
    assert_eq!(shell(booted), Ok("1\r\n".to_string()));
    let empty = shell_server(vec![(TRANSPORT, b"OKAY"), (GETPROP, b"OKAY")], None);
    assert_eq!(shell(empty), Ok(String::new()));
    let missing = shell_server(
        vec![(TRANSPORT, b"FAIL0020device 'emulator-5554' not found")],
        None,
    );
    let error = shell(missing).unwrap_err();
    assert!(error.contains("refused host:transport:emulator-5554: device 'emulator-5554' not found"), "{error}");
    let refused = shell_server(vec![(TRANSPORT, b"OKAY"), (GETPROP, b"FAIL000eclosed by peer")], None);
    let error = shell(refused).unwrap_err();
    assert!(error.contains("closed by peer"), "{error}");
    let not_adb = shell_server(vec![(TRANSPORT, b"HTTP/1.1 400")], None);
    assert!(shell(not_adb).unwrap_err().contains("did not answer as an adb server"));
    let flood: &'static [u8] = Box::leak(format!("OKAY{}", "x".repeat(300)).into_bytes().into_boxed_slice());
    let oversized = shell_server(vec![(TRANSPORT, b"OKAY"), (GETPROP, flood)], None);
    assert!(shell(oversized).unwrap_err().contains("more than 256 bytes"));
    // A device slower than one host read to open its shell is still read, within the 3 s exchange.
    let slow = shell_server_after(
        std::time::Duration::from_millis(1000),
        vec![(TRANSPORT, b"OKAY"), (GETPROP, b"OKAY1\n")],
        None,
    );
    assert_eq!(shell(slow), Ok("1\n".to_string()));
    // A device that never closes its shell output cannot hold the caller past the exchange deadline.
    let stalled = shell_server(
        vec![(TRANSPORT, b"OKAY"), (GETPROP, b"OKAY1")],
        Some(std::time::Duration::from_secs(8)),
    );
    let started = std::time::Instant::now();
    assert!(shell(stalled).unwrap_err().contains("within 3 s"));
    assert!(started.elapsed() < std::time::Duration::from_secs(5));
    let error = common::with_refused_port(shell).unwrap_err();
    assert!(error.contains("cannot connect"), "{error}");
}

#[test]
fn device_problems_name_the_cause_and_the_fix_for_the_host() {
    let linux = android::device_problem("0A1B2C3D", "no permissions", true).unwrap();
    assert_eq!(linux.0, "usb-no-permissions");
    assert!(linux.1.contains("0A1B2C3D"), "{}", linux.1);
    assert!(linux.2.contains("plugdev"), "{}", linux.2);
    assert!(linux.2.contains("udev"), "{}", linux.2);
    let other = android::device_problem("0A1B2C3D", "no permissions", false).unwrap();
    assert_eq!(other.0, "usb-no-permissions");
    assert!(!other.2.contains("plugdev"), "{}", other.2);
    assert!(other.2.contains("replug"), "{}", other.2);
    for linux in [true, false] {
        assert_eq!(android::device_problem("0A1B2C3D", "device", linux), None);
        let unauthorized = android::device_problem("0A1B2C3D", "unauthorized", linux).unwrap();
        assert_eq!(unauthorized.0, "usb-unauthorized");
        assert!(unauthorized.2.contains("Allow USB debugging"));
        let offline = android::device_problem("0A1B2C3D", "offline", linux).unwrap();
        assert_eq!(offline.0, "device-offline");
        assert!(offline.2.contains("replug"));
        let recovery = android::device_problem("0A1B2C3D", "recovery", linux).unwrap();
        assert_eq!(recovery.0, "device-offline");
        assert!(recovery.1.contains("recovery"), "{}", recovery.1);
    }
    // The placeholder adb prints for an unreadable serial is never shown as a serial.
    let unreadable = android::device_problem("????????????", "no permissions", true).unwrap();
    assert!(
        unreadable
            .1
            .contains("an attached device whose serial adb cannot read"),
        "{}",
        unreadable.1
    );
    assert!(!unreadable.1.contains('?'), "{}", unreadable.1);
    // An unknown state from the server is bounded before it reaches any text.
    let garbage = android::device_problem("0A1B2C3D", &"x".repeat(5000), false).unwrap();
    assert!(garbage.1.len() < 200, "{}", garbage.1);
    let held = android::held_by_other_server("0A1B2C3D", 5147, 5037);
    assert_eq!(held.0, "device-held-by-other-server");
    assert!(
        held.1.contains("5037") && held.1.contains("5147"),
        "{}",
        held.1
    );
    assert!(
        held.2.contains("ANDROID_ADB_SERVER_PORT=5037"),
        "{}",
        held.2
    );
    let absent = android::not_attached("0A1B2C3D", 5147);
    assert_eq!(absent.0, "device-not-attached");
    assert!(absent.1.contains("0A1B2C3D") && absent.1.contains("5147"));
}

// Plan 7.5: one cause per phone on the run's port, and a phone another server has as `device` takes the held one.
#[test]
fn a_phone_gets_one_cause_and_a_held_phone_gets_the_held_one() {
    const HELD: &str = "Android device 0A1B2C3D is attached to the adb server on port 5037, not to the one on port 5147";
    let held = ["0A1B2C3D".to_string()];
    let cause = |state: Option<&str>, port: u16, held: &[String]| {
        android::device_cause("0A1B2C3D", state, port, held, true)
            .map(|(subreason, detail, _)| (subreason, detail))
    };
    // Ready on the run's port: no cause, whatever the server on 5037 shows.
    assert_eq!(cause(Some("device"), 5147, &held), None);
    assert_eq!(cause(Some("device"), 5147, &[]), None);
    for (state, own) in [
        (Some("no permissions"), "usb-no-permissions"),
        (Some("unauthorized"), "usb-unauthorized"),
        (Some("offline"), "device-offline"),
        (Some("recovery"), "device-offline"),
        (None, "device-not-attached"),
    ] {
        // Not ready here while 5037 has it as `device`: the held cause replaces the state's own.
        assert_eq!(
            cause(state, 5147, &held),
            Some(("device-held-by-other-server", HELD.to_string())),
            "{state:?}"
        );
        // 5037 does not have it as `device` (another state, not listed, no server, a failed answer).
        assert_eq!(cause(state, 5147, &[]).map(|c| c.0), Some(own), "{state:?}");
        // The run's own port is 5037: never held.
        assert_eq!(
            cause(state, 5037, &held).map(|c| c.0),
            Some(own),
            "{state:?}"
        );
    }
    assert_eq!(
        cause(None, 5147, &[]).unwrap().1,
        "no Android device with serial 0A1B2C3D is attached to the adb server on port 5147"
    );
}

#[test]
fn the_held_list_is_the_ready_usb_phones_on_5037_that_the_run_port_does_not_have_ready() {
    // (5037's host:devices reply, or None for a server whose list cannot be read); no entry: no server.
    let held = |port: u16, here: &str, default: Option<Option<&str>>| {
        let mut runner = qaren::exec::MockRunner::new();
        if let Some(listed) = default {
            runner.adb_servers.push((5037, 41));
            if let Some(listed) = listed {
                runner.adb_devices.push((5037, listed.to_string()));
            }
        }
        let held = android::held_on_default_server(&runner, port, &android::parse_devices(here));
        assert!(runner.calls.is_empty(), "{:?}", runner.calls);
        held
    };
    let default = "0A1B2C3D\tdevice\n0A1B2C3E\tdevice\n0A1B2C3F\tunauthorized\n0A1B2C40\toffline\n????????????\tdevice\nemulator-5554\tdevice\nadb-0A1B2C3D-AbCdEf._adb-tls-connect._tcp\tdevice\n";
    // Whether or not the run's port lists them: absent here, or listed here in any state but `device`.
    assert_eq!(
        held(5147, "", Some(Some(default))),
        ["0A1B2C3D", "0A1B2C3E"]
    );
    assert_eq!(
        held(
            5147,
            "0A1B2C3D\tno permissions\n0A1B2C3E\tdevice\n",
            Some(Some(default))
        ),
        ["0A1B2C3D"]
    );
    // No server on 5037, a list it cannot give, or the run's own port being 5037: nobody holds it.
    assert!(held(5147, "", None).is_empty());
    assert!(held(5147, "", Some(None)).is_empty());
    assert!(held(5037, "", Some(Some(default))).is_empty());
}

#[test]
fn usb_serials_are_plain_and_never_emulator_or_endpoint_forms() {
    // (serial, is_usb_serial, is_wireless_serial, is_physical_serial). The wireless names are
    // built from adb's mDNS service types, not captured; `adb-0A1B2C3D` has no service type.
    let table: &[(&str, bool, bool, Option<bool>)] = &[
        ("0A1B2C3D", true, false, Some(true)),
        ("R58M12ABCDE", true, false, Some(true)),
        ("a.b_c-d", true, false, Some(true)),
        ("adb-0A1B2C3D", true, false, Some(true)),
        (
            "adb-0A1B2C3D-AbCdEf._adb-tls-connect._tcp",
            false,
            true,
            Some(false),
        ),
        (
            "adb-0A1B2C3D-AbCdEf._adb-tls-connect._tcp.",
            false,
            true,
            Some(false),
        ),
        ("adb-0A1B2C3D._adb._tcp", false, true, Some(false)),
        ("????????????", false, false, Some(true)),
        ("emulator-5554", false, false, Some(false)),
        ("127.0.0.1:5555", false, false, Some(false)),
        ("", false, false, None),
        ("-s", false, false, None),
        ("has space", false, false, None),
    ];
    for &(serial, usb, wireless, physical) in table {
        assert_eq!(qaren::scenario::is_usb_serial(serial), usb, "{serial:?}");
        assert_eq!(
            qaren::scenario::is_wireless_serial(serial),
            wireless,
            "{serial:?}"
        );
        if let Some(physical) = physical {
            assert_eq!(android::is_physical_serial(serial), physical, "{serial:?}");
        }
    }
}

#[test]
fn a_wireless_adb_connection_is_named_and_never_used() {
    let name = "adb-0A1B2C3D-AbCdEf._adb-tls-connect._tcp";
    let refused = android::wireless_not_supported(name);
    assert_eq!(refused.0, "wireless-not-supported");
    assert!(refused.1.contains(name), "{}", refused.1);
    assert!(refused.2.contains("USB cable"), "{}", refused.2);
    let row = |serial: &str, state: &str| (serial.to_string(), state.to_string());
    assert_eq!(
        android::wireless_note(&[row("0A1B2C3D", "device"), row("emulator-5554", "device")]),
        ""
    );
    assert_eq!(android::wireless_note(&[]), "");
    assert_eq!(
        android::wireless_note(&[
            row("0A1B2C3D", "device"),
            row(name, "device"),
            row("adb-0A1B2C3E._adb._tcp", "offline"),
        ]),
        "; 2 wireless adb connection(s) listed and not used (USB cable only)"
    );
}

#[test]
fn adb_client_version_is_the_protocol_number_the_server_reports() {
    assert_eq!(
        android::parse_client_version(
            "Android Debug Bridge version 1.0.41\nVersion 36.0.0-13206524\nInstalled as /sdk/platform-tools/adb\n"
        ),
        Some(41)
    );
    for garbage in [
        "",
        "adb: command not found",
        "Android Debug Bridge version 1.0.x\n",
    ] {
        assert_eq!(android::parse_client_version(garbage), None, "{garbage}");
    }
    let spec = android::client_version_spec(Path::new("/sdk/platform-tools/adb"));
    assert_eq!(spec.program, "/sdk/platform-tools/adb");
    assert_eq!(spec.args, ["version"]);
}

#[test]
fn runner_forwards_matches_only_this_serial_and_port() {
    let list = "emulator-5554 tcp:41234 tcp:22089\n\
                emulator-5556 tcp:41235 tcp:22089\n\
                emulator-5554 tcp:41236 tcp:8081\n\
                emulator-55540 tcp:41237 tcp:22089\n\
                emulator-5554 tcp:41238 tcp:22089\n\
                emulator-5554 localabstract:x tcp:22089\n";
    assert_eq!(
        android::runner_forwards(list, "emulator-5554"),
        vec![41234, 41238]
    );
    assert!(android::runner_forwards(list, "emulator-5558").is_empty());
    assert!(android::runner_forwards("", "emulator-5554").is_empty());
    assert!(android::runner_forward_remains(list, "emulator-5554"));
    assert!(!android::runner_forward_remains(
        "emulator-5554 tcp:41236 tcp:8081\n",
        "emulator-5554"
    ));
    // A runner forward whose host side is not a tcp port still counts as present.
    assert!(android::runner_forward_remains(
        "emulator-5554 localabstract:x tcp:22089\n",
        "emulator-5554"
    ));
    assert_eq!(android::RUNNER_DEVICE_PORT, 22089);
    assert_eq!(
        android::RUNNER_PACKAGES,
        [
            "dev.lykhoyda.qaren.androidrunner.test",
            "dev.lykhoyda.qaren.androidrunner"
        ]
    );
}

// Real `adb forward --list` bytes: a lone newline when empty, a trailing blank line otherwise.
#[test]
fn runner_forwards_survive_blank_and_short_lines() {
    for empty in [
        "\n",
        "\n\n",
        "   \n",
        "emulator-5594\n",
        "emulator-5594 tcp:22089\n",
    ] {
        assert!(android::runner_forwards(empty, "emulator-5594").is_empty());
        assert!(!android::runner_forward_remains(empty, "emulator-5594"));
    }
    let live = "emulator-5594 tcp:22089 tcp:22089\n\n";
    assert_eq!(android::runner_forwards(live, "emulator-5594"), vec![22089]);
    assert!(android::runner_forward_remains(live, "emulator-5594"));
}

// `dumpsys activity processes <runner>` on an API 37 emulator, while the runner instruments and after it stops.
#[test]
fn runner_processes_witness_reads_only_a_recognised_dump() {
    let running = include_str!("fixtures/android-runner-processes-running.txt");
    let stopped = include_str!("fixtures/android-runner-processes-stopped.txt");
    assert_eq!(android::runner_in_processes(running), Some(true));
    assert_eq!(android::runner_in_processes(stopped), Some(false));
    // The `instrumentation` subcommand this image does not support exits 0 with an error, runner up or not.
    let unsupported = include_str!("fixtures/android-dumpsys-unsupported.txt");
    for unknown in [unsupported, "", "\n", "Can't find service: activity\n"] {
        assert_eq!(android::runner_in_processes(unknown), None, "{unknown:?}");
    }
}

// The banner a starved API 37 emulator printed instead of a processes dump (text from the device
// acceptance capture; its raw bytes stayed on the device host). A dump cut short by it is not a dump.
#[test]
fn dumpsys_timeout_banner_is_a_timeout_wherever_it_appears() {
    let banner = include_str!("fixtures/android-dumpsys-dump-timeout.txt");
    let stopped = include_str!("fixtures/android-runner-processes-stopped.txt");
    assert!(android::dump_timed_out(banner));
    assert!(android::dump_timed_out(&format!(
        "{}\n*** SERVICE 'activity' DUMP TIMEOUT (20000ms) EXPIRED ***\r\n",
        &stopped[..200]
    )));
    let running = include_str!("fixtures/android-runner-processes-running.txt");
    let unsupported = include_str!("fixtures/android-dumpsys-unsupported.txt");
    for complete in [stopped, running, unsupported, ""] {
        assert!(!android::dump_timed_out(complete));
    }
}

// dumpsys takes `-t` from Android 8; an older image keeps the plain command, whose `-t` it would
// read as a service name.
#[test]
fn runner_processes_service_timeout_follows_the_attempt_budget_from_api_26() {
    let adb = Path::new("/sdk/platform-tools/adb");
    let spec = android::runner_processes_spec(adb, 5147, "emulator-5554", 3, 26);
    assert_eq!(spec.timeout_seconds, 60);
    assert_eq!(spec.args[3..6], ["dumpsys", "-t", "60"]);
    let old = android::runner_processes_spec(adb, 5147, "emulator-5554", 2, 25);
    assert_eq!(old.timeout_seconds, 40);
    assert_eq!(old.args[3..5], ["dumpsys", "activity"]);
}

#[test]
fn borrowed_runner_release_commands_go_through_the_borrowed_server() {
    let adb = Path::new("/sdk/platform-tools/adb");
    for (spec, args) in [
        (
            android::forward_list_spec(adb, 5147),
            vec!["forward", "--list"],
        ),
        (
            android::forward_remove_spec(adb, 5147, "emulator-5554", 41234),
            vec!["-s", "emulator-5554", "forward", "--remove", "tcp:41234"],
        ),
        (
            android::force_stop_spec(adb, 5147, "emulator-5554", android::RUNNER_PACKAGES[0]),
            vec![
                "-s",
                "emulator-5554",
                "shell",
                "am",
                "force-stop",
                "dev.lykhoyda.qaren.androidrunner.test",
            ],
        ),
        (
            android::runner_processes_spec(adb, 5147, "emulator-5554", 1, 37),
            vec![
                "-s",
                "emulator-5554",
                "shell",
                "dumpsys",
                "-t",
                "20",
                "activity",
                "processes",
                "dev.lykhoyda.qaren.androidrunner",
            ],
        ),
    ] {
        assert_eq!(spec.args, args);
        assert!(spec.program.ends_with("/adb"));
        assert!(spec.env.contains(&(
            "ADB_SERVER_SOCKET".to_string(),
            "tcp:127.0.0.1:5147".to_string()
        )));
    }
}

#[test]
fn reverse_listed_matches_the_device_side_port_only() {
    let list = "host-19 tcp:8081 tcp:8081\nUsbFfs tcp:8791 tcp:9000\n";
    assert!(android::reverse_listed(list, 8081));
    assert!(android::reverse_listed(list, 8791));
    assert!(!android::reverse_listed(list, 9000));
    assert!(!android::reverse_listed(list, 879));
    assert!(!android::reverse_listed("", 8081));
    let spec =
        android::adb_reverse_list_spec(Path::new("/sdk/platform-tools/adb"), 5147, "emulator-5554");
    assert_eq!(spec.args, ["-s", "emulator-5554", "reverse", "--list"]);
}

// The port tables of an API 36 emulator, and the rows of listeners that `adb reverse` refused there.
#[test]
fn a_device_port_is_held_by_a_listener_on_any_address() {
    let tables = include_str!("fixtures/android-tcp-tables.txt");
    let boot = android::parse_held_ports(&CmdOutput::success(tables));
    assert!(boot.complete);
    assert_eq!(boot.holder(8872), Some(1002));
    assert_eq!(boot.holder(5555), Some(2000));
    // Its row is an outgoing connection.
    assert_eq!(boot.holder(33808), None);
    assert_eq!(boot.holder(8805), None);
    for (address, listener) in [
        ("127.0.0.1", "   1: 0100007F:2265 00000000:0000 0A 00000000:00000000 00:00000000 00000000  2000        0 24137 1 0000000000000000 100 0 0 10 0"),
        ("0.0.0.0", "   1: 00000000:2265 00000000:0000 0A 00000000:00000000 00:00000000 00000000  2000        0 22270 1 0000000000000000 100 0 0 10 0"),
        ("10.0.2.15", "   0: 0F02000A:2265 00000000:0000 0A 00000000:00000000 00:00000000 00000000  2000        0 23468 1 0000000000000000 100 0 0 10 0"),
        ("::", "   0: 00000000000000000000000000000000:2265 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  2000        0 22424 1 0000000000000000 100 0 0 10 0"),
        ("::1", "   1: 00000000000000000000000001000000:2265 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  2000        0 24597 1 0000000000000000 100 0 0 10 0"),
    ] {
        let held = android::parse_held_ports(&CmdOutput::success(&format!("{tables}{listener}\n")));
        assert_eq!(held.holder(8805), Some(2000), "{address}");
    }
}

// `cat` prints the table it can read and exits 1 for the other: a listener found is proof, a port not found is not.
#[test]
fn half_read_port_tables_still_prove_a_listener() {
    let tables = include_str!("fixtures/android-tcp-tables.txt");
    let ipv6 = tables.rfind("  sl ").unwrap();
    let half = CmdOutput {
        exit_code: Some(1),
        stdout: tables[..ipv6].to_string(),
        stderr: "cat: /proc/net/tcp6: No such file or directory".to_string(),
        ..Default::default()
    };
    let held = android::parse_held_ports(&half);
    assert_eq!(held.holder(8872), Some(1002));
    assert!(!held.complete);
}

#[test]
fn expo_is_offline_by_default_and_online_requires_an_explicit_override() {
    let mut runner = qaren::exec::MockRunner::new();
    assert!(!metro::expo_online(&runner));
    for (name, value, online) in [("EXPO_OFFLINE", "1", false), ("EXPO_OFFLINE", "0", true)] {
        runner.environment.clear();
        runner.environment.insert(name.into(), value.into());
        assert_eq!(metro::expo_online(&runner), online);
        for listen in [
            metro::Listen::Default,
            metro::Listen::Loopback,
            metro::Listen::AllPinned,
        ] {
            let spec = metro::start_spec(Path::new("/repo/app"), 8791, listen, online, &[], None);
            assert!(spec
                .env
                .contains(&("EXPO_OFFLINE".into(), if online { "0" } else { "1" }.into())));
        }
    }
}

#[test]
fn explicit_runner_host_inventory_ignores_apps_and_marks_foreign_runner_candidates() {
    use ios::{RUNNER_HOST_BUNDLE_ID, RUNNER_TEST_HOST_BUNDLE_ID};
    let output = format!("PID Status Label\n1 0 com.apple.SpringBoard\n42 0 UIKitApplication:{RUNNER_HOST_BUNDLE_ID}[abc]\n43 0 {RUNNER_TEST_HOST_BUNDLE_ID}\n44 0 UIKitApplication:{RUNNER_HOST_BUNDLE_ID}[other]\n");
    for ordinary in [
        "UIKitApplication:com.example.test-app[abc]",
        "com.example.service",
        "UIKitApplication:com.apple.Preferences[abc]",
    ] {
        let inventory =
            ios::parse_runner_host_inventory(&format!("{output}99 0 {ordinary}\n")).unwrap();
        assert_eq!(
            inventory.bundle_ids,
            [RUNNER_HOST_BUNDLE_ID, RUNNER_TEST_HOST_BUNDLE_ID]
        );
        assert!(!inventory.foreign_runner);
    }
    for foreign in [
        "UIKitApplication:com.example.tests.xctrunner[abc]",
        "dev.lykhoyda.rndevagent.fastrunner.other",
        "UIKitApplication:dev.lykhoyda.rndevagent.fastrunner.uitests.xctrunner.extra[abc]",
    ] {
        for pid in ["99", "-"] {
            let inventory =
                ios::parse_runner_host_inventory(&format!("{output}{pid} 0 {foreign}\n")).unwrap();
            assert!(inventory.foreign_runner);
            assert_eq!(inventory.bundle_ids.len(), 2);
        }
    }
    assert!(ios::parse_runner_host_inventory(&format!("{output}broken")).is_none());
}

#[test]
fn lock_state_reads_wakefulness_and_only_the_keyguard_delegates_own_keys() {
    let power = include_str!("fixtures/android-dumpsys-power.txt");
    let window = include_str!("fixtures/android-window-policy.txt");
    let state = |power: &str, window: &str| android::parse_lock_state(Some(power), Some(window));
    let awake = state(power, window);
    assert_eq!(
        (awake.awake, awake.showing, awake.secure),
        (Some(true), Some(false), Some(false))
    );
    assert!(!awake.unknown() && !awake.secure_lock_showing());
    // The probe's states: Dozing with a secure keyguard showing, and an unlocked phone with a lock set.
    let locked = state(
        &power.replace("mWakefulness=Awake", "mWakefulness=Dozing"),
        &window
            .replace("      showing=false", "      showing=true")
            .replace("      secure=false", "      secure=true"),
    );
    assert_eq!(locked.awake, Some(false));
    assert!(locked.secure_lock_showing());
    let unlocked_with_lock = state(
        power,
        &window.replace("      secure=false", "      secure=true"),
    );
    assert!(!unlocked_with_lock.secure_lock_showing());
    // Look-alike keys never count: showingAndNotOccluded=, the monitor's mIsShowing= and mSimSecure=.
    let lookalikes = state(
        power,
        &window
            .replace("showingAndNotOccluded=false", "showingAndNotOccluded=true")
            .replace("mIsShowing=false", "mIsShowing=true")
            .replace("mSimSecure=false", "mSimSecure=true"),
    );
    assert_eq!(
        (lookalikes.showing, lookalikes.secure),
        (Some(false), Some(false))
    );
    // mWakefulnessChanging= is not mWakefulness=.
    assert_eq!(
        state(&power.replace("  mWakefulness=Awake\n", ""), window).awake,
        None
    );
    // A block this Android version does not print, or a failed read, is unknown, never unlocked.
    let missing = state(
        power,
        "WINDOW MANAGER POLICY STATE (dumpsys window policy)\n",
    );
    assert_eq!((missing.showing, missing.secure), (None, None));
    assert!(missing.unknown());
    let unread = android::parse_lock_state(None, None);
    assert!(unread.unknown() && !unread.secure_lock_showing());
    assert_eq!(
        unread.describe(),
        "awake=unknown keyguard showing=unknown secure=unknown"
    );
}

#[test]
fn phone_model_is_record_safe_and_lock_commands_never_sleep_or_lock() {
    assert_eq!(
        android::sanitize_model(" Pixel 9 Pro (Global)\n"),
        "Pixel_9_Pro__Global_"
    );
    assert_eq!(android::sanitize_model(&"x".repeat(300)).len(), 128);
    assert_eq!(android::sanitize_model("\n"), "");
    let adb = Path::new("/sdk/platform-tools/adb");
    for (spec, args) in [
        (
            android::dumpsys_power_spec(adb, 5037, "0A1B2C3D"),
            "-s 0A1B2C3D shell dumpsys power",
        ),
        (
            android::dumpsys_window_policy_spec(adb, 5037, "0A1B2C3D"),
            "-s 0A1B2C3D shell dumpsys window policy",
        ),
        (
            android::wake_spec(adb, 5037, "0A1B2C3D"),
            "-s 0A1B2C3D shell input keyevent KEYCODE_WAKEUP",
        ),
        (
            android::dismiss_keyguard_spec(adb, 5037, "0A1B2C3D"),
            "-s 0A1B2C3D shell wm dismiss-keyguard",
        ),
        (android::start_server_spec(adb, 5199), "start-server"),
    ] {
        assert_eq!(spec.args.join(" "), args);
    }

    // adb hands ADB_SERVER_SOCKET to the server it launches as `-L`, which rejects an explicit host.
    assert_eq!(
        android::start_server_spec(adb, 5199).env,
        [("ADB_SERVER_SOCKET".to_string(), "tcp:5199".to_string())]
    );
}

#[test]
fn server_absent_is_only_a_refused_connect() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    assert!(!android::server_absent(port));
    drop(listener.accept().unwrap());
    assert!(common::with_refused_port(android::server_absent));
}

// AI-583 F1/F4: the Android native compile cap's marker, receipt words and retry causes. Marker and log fixtures
// are real Test App builds (P1 capped, L6 low disk) or a hand edit of one (R11), with machine paths replaced.
mod native_cap {
    use super::*;

    const KEEP: &str = "keep this checkout's own native build folders";

    fn fixture(name: &str) -> String {
        std::fs::read_to_string(
            Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("tests/fixtures/native-cap")
                .join(name),
        )
        .unwrap()
    }

    fn without_slots(marker: &str) -> String {
        marker
            .lines()
            .filter(|line| !line.starts_with("slot "))
            .map(|line| format!("{line}\n"))
            .collect()
    }

    // The words a run folder whose marker holds `marker` gives at `jobs`.
    fn words(marker: Option<&str>, jobs: u32, retry: Option<android::CapFailure>) -> String {
        let run_dir = common::temp_repo();
        if let Some(marker) = marker {
            let dir = run_dir.join(android::NATIVE_CAP_DIR);
            std::fs::create_dir(&dir).unwrap();
            std::fs::write(dir.join("marker"), marker).unwrap();
        }
        android::native_cap_applied(&run_dir, NonZeroU32::new(jobs).unwrap(), retry)
    }

    // R2: six pooled modules and their twelve bound tasks claim the cap.
    #[test]
    fn a_complete_marker_claims_the_cap() {
        assert_eq!(
            words(Some(&fixture("P1-marker.txt")), 4, None),
            "at most 4 CMake jobs at once (6 modules)"
        );
    }

    // R3: an unbound task or a failed hook, a missing marker and an unreadable one claim nothing.
    #[test]
    fn a_marker_that_proves_less_claims_nothing() {
        for (marker, want) in [
            (
                Some(
                    "agp :app\npool :app:debug\nunbound :app:buildCMakeDebug[arm64-v8a]\n"
                        .to_string(),
                ),
                "uncapped (unbound :app:buildCMakeDebug[arm64-v8a])",
            ),
            (
                Some("agp :app\nerror pool :app java.lang.IllegalStateException\n".to_string()),
                "uncapped (error pool :app java.lang.IllegalStateException)",
            ),
            (None, "uncapped (the Gradle cap script did not run)"),
            (
                Some("agp :app\nhello there\n".to_string()),
                "uncapped (unreadable cap marker)",
            ),
            (
                Some("agp :app\n".repeat(2001)),
                "uncapped (unreadable cap marker)",
            ),
            (
                Some(format!("agp :{}\n", "a".repeat(600))),
                "uncapped (unreadable cap marker)",
            ),
            (
                // Each line is valid and short, and fewer than 2,000: only the 64 KiB limit refuses it.
                Some(format!("agp :{}\n", "a".repeat(400)).repeat(200)),
                "uncapped (unreadable cap marker)",
            ),
        ] {
            assert_eq!(words(marker.as_deref(), 4, None), want);
        }
    }

    // R4, R4b, R4c: no CMake module, and ndk-build modules counted apart.
    #[test]
    fn ndk_build_modules_are_named_apart() {
        assert_eq!(words(Some("agp :app\n"), 4, None), "none (no CMake build)");
        assert_eq!(
            words(
                Some("agp :app\npool :app:debug\nslot :app:buildCMakeDebug[arm64-v8a]\nagp :lib\nndkbuild :lib:debug\n"),
                4,
                None
            ),
            "at most 4 CMake jobs at once (1 modules); ndk-build modules uncapped: 1"
        );
        assert_eq!(
            words(Some("agp :lib\nndkbuild :lib:debug\n"), 4, None),
            "none (no CMake build); ndk-build modules uncapped: 1"
        );
    }

    // R12: modules were decided but no native task was bound.
    #[test]
    fn no_bound_task_claims_no_cap() {
        for name in ["P1-marker.txt", "L6-marker.txt"] {
            assert_eq!(
                words(Some(&without_slots(&fixture(name))), 4, None),
                "none (no CMake task ran)"
            );
        }
    }

    // R10, R11: under 5 GiB free, modules with the developer's folders keep them.
    #[test]
    fn low_disk_modules_keep_the_developers_folders() {
        assert_eq!(
            words(Some(&fixture("L6-marker.txt")), 4, None),
            format!(
                "one CMake module at a time, jobs uncapped (under 5 GiB free: 6 modules {KEEP})"
            )
        );
        assert_eq!(
            words(Some(&fixture("R11-mixed-marker.txt")), 4, None),
            format!(
                "at most 4 CMake jobs at once in 1 modules; 5 modules {KEEP}, jobs uncapped (under 5 GiB free)"
            )
        );
    }

    // S2's words: which retry ran is the caller's knowledge, the rest is the retry's own marker.
    #[test]
    fn retry_words_name_what_was_dropped() {
        let script = Some(android::CapFailure::Script);
        let pool = Some(android::CapFailure::PoolRejected);
        assert_eq!(
            words(None, 4, script),
            "uncapped (the cap script failed the build; retried once without it)"
        );
        assert_eq!(
            words(Some("agp :app\nslot :app:buildCMakeDebug[arm64-v8a]\n"), 4, pool),
            "one CMake module at a time, jobs uncapped (ninja did not accept QaReN's job pool; retried once without the pool)"
        );
        assert_eq!(
            words(Some("agp :app\n"), 4, pool),
            "uncapped (ninja did not accept QaReN's job pool; the retry bound no native task)"
        );
    }

    // R5: N and the floor are the only values filled in; the run's paths arrive as properties.
    #[test]
    fn the_script_carries_both_levers_and_no_run_path() {
        let text = android::native_cap_script(NonZeroU32::new(3).unwrap());
        for needle in [
            "'-DCMAKE_JOB_POOLS=qaren_native=3'",
            "'-DCMAKE_JOB_POOL_COMPILE=qaren_native'",
            "'-DCMAKE_JOB_POOL_LINK=qaren_native'",
            ">= 5368709120L",
            "hash_key.txt",
            "externalNativeBuild.cmake.path == null",
            "maxParallelUsages.set(1)",
            "n.startsWith('buildCMake') || n.startsWith('configureCMake')",
            "note(\"unbound ${t.path}\")",
            "System.getProperty('qaren.nativeCap.pool') != 'off'",
            "System.getProperty('qaren.nativeCap.marker')",
        ] {
            assert!(text.contains(needle), "missing {needle}");
        }
        // The low-disk test reads the developer's folders only; QaReN's own pool string appears once.
        assert_eq!(text.matches("-DCMAKE_JOB_POOLS=").count(), 1);
        assert!(!text.contains('@'), "a placeholder is left");
        assert_eq!(
            text.matches("try {").count(),
            text.matches("catch (Throwable").count()
        );
        assert!(!text.contains(".qaren-gradle") && !text.contains("/tmp"));
    }

    // R1's adapter half and R9: the arguments name the run's script and marker, and a failed write changes nothing.
    #[test]
    fn the_cap_reaches_the_gradle_command_or_leaves_it_unchanged() {
        let run_dir = common::temp_repo();
        let jobs = NonZeroU32::new(4).unwrap();
        let mut spec = android::gradle_assemble_spec(&run_dir, "arm64-v8a", 60, None);
        let before = spec.args.clone();
        android::cap_native_compile(&mut spec, &run_dir, jobs, true).unwrap();
        let dir = run_dir.join(android::NATIVE_CAP_DIR);
        let script = dir.join("qaren-native-cap.gradle");
        assert_eq!(
            spec.args[before.len()..],
            [
                "--init-script".to_string(),
                script.display().to_string(),
                format!("-Dqaren.nativeCap.marker={}", dir.join("marker").display()),
            ]
        );
        assert_eq!(
            std::fs::read_to_string(&script).unwrap(),
            android::native_cap_script(jobs)
        );
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(&dir).unwrap().permissions().mode() & 0o777,
                0o700
            );
            assert_eq!(
                std::fs::metadata(&script).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
        std::fs::remove_dir_all(&dir).unwrap();
        let mut slot_only = android::gradle_assemble_spec(&run_dir, "arm64-v8a", 60, None);
        android::cap_native_compile(&mut slot_only, &run_dir, jobs, false).unwrap();
        assert_eq!(slot_only.args.last().unwrap(), "-Dqaren.nativeCap.pool=off");

        let blocked = common::temp_repo();
        std::fs::write(blocked.join(android::NATIVE_CAP_DIR), "not ours").unwrap();
        let mut unchanged = android::gradle_assemble_spec(&blocked, "arm64-v8a", 60, None);
        assert!(android::cap_native_compile(&mut unchanged, &blocked, jobs, true).is_err());
        assert_eq!(unchanged.args, before);
        assert_eq!(
            std::fs::read_to_string(blocked.join(android::NATIVE_CAP_DIR)).unwrap(),
            "not ours"
        );
    }

    // R6, R8: only Gradle blaming the script, or ninja refusing the pool, is the cap's failure.
    #[test]
    fn only_the_caps_own_failures_get_a_retry() {
        assert_eq!(
            android::cap_failure(&fixture("P4-script-throws.txt")),
            Some(android::CapFailure::Script)
        );
        assert_eq!(
            android::cap_failure(&fixture("P3-pool-rejected.txt")),
            Some(android::CapFailure::PoolRejected)
        );
        assert_eq!(android::cap_failure(&fixture("compile-error.txt")), None);
        // Under --warning-mode all, Gradle names the script in a deprecation's location too.
        let warned = format!(
            "Initialization script '<RUN_DIR>/.qaren-gradle/qaren-native-cap.gradle': line 12\n{}",
            fixture("compile-error.txt")
        );
        assert_eq!(android::cap_failure(&warned), None);
    }
}
