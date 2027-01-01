mod common;
use common::{ios_scenario_yaml, IosBuildRunner as MockRunner};

use qaren::commands::prepare::{prepare, PrepareArgs};
use qaren::exec::{CmdOutput, Spawned};
use qaren::failure::FailureCode;
use qaren::receipt::ReceiptResult;
use qaren::runrecord::{MetroBind, Phase, RunRecord};

const UDID: &str = "AAAABBBB-1111-2222-3333-444455556666";
const LSTART: &str = "Wed Aug 12 16:01:00 2026";

#[test]
fn host_samples_bracket_prepare_and_survive_a_pre_record_refusal() {
    for refused in [false, true] {
        let repo = common::temp_repo();
        let yaml = ios_scenario_yaml(8791);
        let yaml = if refused {
            yaml.replace("  dev_client_scheme: rndatest\n", "")
        } else {
            yaml
        };
        let scenario = write_scenario(&repo, &yaml);
        let mut inner = MockRunner::new();
        if !refused {
            script_ios_prepare(&mut inner, &repo, CmdOutput::success(""));
        }
        let mut runner = common::host::HostRunner::new(inner);
        runner.processes = Some(format!(
            "4242 1 {} 960.0 S Sun Nov 15 12:34:56 2026 netsimd /sdk/emulator/netsimd\n",
            unsafe { libc::geteuid() }
        ));
        let receipt = prepare(&mut runner, &prepare_args(&scenario, false, None));
        assert_eq!(
            receipt.result,
            if refused {
                ReceiptResult::Refused
            } else {
                ReceiptResult::Ready
            }
        );
        let host = receipt.host.as_ref().unwrap();
        assert_eq!(host.start.load_1m, Some(1.0));
        assert_eq!(host.end.load_1m, Some(12.0));
        assert_eq!(
            receipt.device_helpers,
            vec![qaren::device_helpers::Note {
                name: qaren::device_helpers::HelperName::Netsimd,
                pid: 4242,
                cpu: Some(960),
                class: Some(qaren::device_helpers::Class::Orphan),
                outcome: Some(qaren::device_helpers::Outcome::StoppedTerm),
                signals: Some(vec![qaren::device_helpers::Signal::Term]),
            }]
        );
        assert_eq!(runner.calls[2].label, "device-helpers");
        assert_eq!(
            runner
                .calls
                .iter()
                .filter(|c| matches!(c.label.as_str(), "device-helpers" | "device-helper-signal"))
                .count(),
            5
        );
        assert_eq!(runner.samples(), if refused { 2 } else { 3 });
        assert!(runner.calls[..2].iter().all(|c| c.label == "host-sample"));
        assert!(runner.calls[runner.calls.len() - 2..]
            .iter()
            .all(|c| c.label == "host-sample"));
        if !refused {
            let report = std::fs::read_to_string(&receipt.artifacts["report"]).unwrap();
            assert!(report.starts_with("# QaReN prepare: ready\n"));
            assert!(report.contains("Host at start: load 1.0 on 8 cores"));
            assert!(report.contains("At end: load 12.0 on 8 cores"));
            assert!(report.contains("netsimd (pid 4242, 960.0% CPU)"));
        }
    }
}

fn free_port() -> CmdOutput {
    CmdOutput {
        exit_code: Some(1),
        ..Default::default()
    }
}

fn write_scenario(repo: &std::path::Path, yaml: &str) -> std::path::PathBuf {
    let path = repo.join("scenario.yaml");
    std::fs::write(&path, yaml).unwrap();
    path
}

fn prepare_args(
    scenario_path: &std::path::Path,
    dry_run: bool,
    android_home: Option<String>,
) -> PrepareArgs {
    PrepareArgs {
        scenario_path: scenario_path.to_path_buf(),
        dry_run,
        android_home,
        // Per-test lock root keeps parallel tests from contending on the
        // shared build-serialization lock name.
        lock_root: scenario_path.parent().unwrap().join(".locks"),
        native_cache_root: scenario_path.parent().unwrap().join(".native-store"),
        runs_root: scenario_path.parent().unwrap().to_path_buf(),
        device: None,
        boot_device: false,
        pool_root: scenario_path.parent().unwrap().join(".pool"),
        // iOS tests keep the fresh temporary simulator (--new); pool tests opt out explicitly.
        new_device: std::fs::read_to_string(scenario_path)
            .is_ok_and(|yaml| yaml.contains("platform: ios") && !yaml.contains("owner: qaren")),
    }
}

fn script_validation(mock: &mut MockRunner, repo: &std::path::Path, tools: &[&str]) {
    script_validation_porcelain(mock, repo, tools, "");
}

fn script_validation_porcelain(
    mock: &mut MockRunner,
    repo: &std::path::Path,
    tools: &[&str],
    porcelain: &str,
) {
    mock.expect_run("git", CmdOutput::success(&format!("{}\n", repo.display())));
    mock.expect_run("git", CmdOutput::success(&format!("{}\n", "b".repeat(40))));
    mock.expect_run("git", CmdOutput::success(porcelain));
    // An npm app's install modes are asked while it is validated, before anything is recorded; a mock that runs
    // npm's settings reads for real answers them itself.
    if tools.contains(&"npm") && mock.real_private.as_deref() != Some("npm-config") {
        script_npm_modes(mock, "dry-run=false\npackage-lock-only=false\n");
    }
    for tool in tools {
        mock.expect_run("which", CmdOutput::success(&format!("/usr/bin/{tool}\n")));
    }
}

fn script_npm_modes(mock: &mut MockRunner, answer: &str) {
    mock.expect_run("npm config get dry-run package-lock-only", CmdOutput::success(answer));
}

#[test]
fn prepare_checks_the_installed_cli_before_device_allocation() {
    let repo = common::temp_repo();
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    mock.expect_run(
        "expo run:ios --help",
        CmdOutput::success(common::IOS_BUILD_HELP),
    );
    qaren::adapters::ios::require_build(&mut mock, &repo.join("test-app"), None).unwrap();
    mock.expect_run("git", CmdOutput::success(&format!("{}\n", repo.display())));
    mock.expect_run("git", CmdOutput::success(&format!("{}\n", "b".repeat(40))));
    mock.expect_run("git", CmdOutput::success(""));
    for tool in IOS_TOOLS {
        mock.expect_run("which", CmdOutput::success(tool));
    }
    mock.expect_run("lsof", free_port());
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 15:59:00 2026\n"));
    mock.expect_run("ps", CmdOutput::success("qaren prepare\n"));
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    mock.expect_run(
        "expo run:ios --help",
        CmdOutput::success("--no-bundler\n--device [device]\n"),
    );
    let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));
    assert_eq!(receipt.result, ReceiptResult::Refused);
    assert_eq!(
        serde_json::to_value(receipt.failure.unwrap().code).unwrap(),
        "IOS_BUILD_CAPABILITY_UNAVAILABLE"
    );
    assert_eq!(mock.remaining(), 0);
    let record = RunRecord::load(&repo, &receipt.run_id).unwrap();
    assert_eq!(record.phase, Phase::Failed);
    assert!(!record.resources.any_owned());
    assert!(record.build.is_none());
    // pnpm held the checkout's install lock only while it installed; no device lock was ever taken.
    assert!(std::fs::read_dir(repo.join(".locks")).unwrap().next().is_none());
    assert!(!mock
        .calls
        .iter()
        .any(|c| c.label == "simctl-create" || c.label == "simctl-bootstatus"));
}

const IOS_TOOLS: &[&str] = &["git", "pnpm", "node", "lsof", "curl", "ps", "xcrun"];
const ANDROID_TOOLS: &[&str] = &["git", "pnpm", "node", "lsof", "curl", "ps", "ssh", "java"];

#[test]
fn dry_run_refuses_unsupported_ios_cli_without_installing_or_allocating() {
    let repo = common::temp_repo();
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_validation(&mut mock, &repo, IOS_TOOLS);
    mock.expect_run(
        "expo run:ios --help",
        CmdOutput::success("--no-bundler\n--device [device]\n"),
    );

    let receipt = prepare(&mut mock, &prepare_args(&scenario, true, None));

    assert_eq!(receipt.result, ReceiptResult::Refused);
    assert_eq!(
        receipt.failure.unwrap().code,
        FailureCode::IosBuildCapabilityUnavailable
    );
    assert_eq!(receipt.run_id, "none");
    assert_eq!(mock.remaining(), 0);
    assert!(!repo.join(".locks").exists());
    assert!(!mock.calls.iter().any(|c| matches!(
        c.label.as_str(),
        "pnpm-install" | "simctl-create" | "simctl-bootstatus"
    )));
}

#[test]
fn missing_launch_scheme_refuses_prepare_before_any_command_or_allocation() {
    let repo = common::temp_repo();
    let path = write_scenario(
        &repo,
        &ios_scenario_yaml(8791).replace("  dev_client_scheme: rndatest\n", ""),
    );
    for dry_run in [false, true] {
        let mut mock = MockRunner::new();
        let receipt = prepare(&mut mock, &prepare_args(&path, dry_run, None));
        assert_eq!(receipt.result, ReceiptResult::Refused);
        assert_eq!(
            receipt.failure.unwrap().code,
            FailureCode::DevClientSchemeRequired
        );
        assert!(mock.calls.is_empty());
        assert!(!repo.join(".locks").exists());
    }
}

#[test]
fn invalid_ios_launch_scheme_stops_prepare_without_echoing_input() {
    for scheme in [
        "private://log-payload",
        "private invalid",
        "private\npayload",
        &"a".repeat(129),
    ] {
        let repo = common::temp_repo();
        let yaml = ios_scenario_yaml(8791).replace(
            "dev_client_scheme: rndatest",
            &format!(
                "dev_client_scheme: {}",
                serde_json::to_string(scheme).unwrap()
            ),
        );
        let path = write_scenario(&repo, &yaml);
        let mut mock = MockRunner::new();
        let receipt = prepare(&mut mock, &prepare_args(&path, false, None));
        assert_eq!(receipt.result, ReceiptResult::Refused);
        assert_eq!(
            receipt.failure.as_ref().unwrap().code,
            FailureCode::DevClientSchemeRequired
        );
        assert!(!receipt.to_json().contains("private"));
        assert!(!receipt.to_json().contains(&"a".repeat(129)));
        assert!(mock.calls.is_empty());
        assert!(!repo.join(".locks").exists());
    }
}

#[test]
fn ios_prepare_happy_path_produces_ready_receipt_and_record() {
    let repo = common::temp_repo();
    let scenario_path = write_scenario(&repo, &ios_scenario_yaml(8791));

    let mut mock = MockRunner::new();
    script_ios_prepare(&mut mock, &repo, CmdOutput::success(""));
    let receipt = prepare(&mut mock, &prepare_args(&scenario_path, false, None));
    assert_ios_ready(&mock, &repo, receipt);
    assert!(mock.held.is_empty(), "Metro was never let run");
    let position = |label: &str| mock.calls.iter().position(|c| c.label == label).unwrap();
    // Metro starts only after the build is published and its lock released.
    assert!(position("expo-run-ios") < position("expo-start"));
    assert!(position("expo-start") < position("simctl-install"));
    assert!(position("simctl-install") < position("metro-status"));
    assert_eq!(
        mock.calls
            .iter()
            .filter(|c| c.label == "expo-start")
            .count(),
        1
    );
}

const RAW_LOGS: &str = "process logs in this run's logs folder may contain private app or tool output, such as the app's own console lines in the Metro log; keep the run folder on this machine";

#[test]
fn ios_prepare_receipt_discloses_what_the_run_logs_folder_may_hold() {
    let repo = common::temp_repo();
    let scenario_path = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_ios_prepare(&mut mock, &repo, CmdOutput::success(""));
    let receipt = prepare(&mut mock, &prepare_args(&scenario_path, false, None));
    assert_eq!(receipt.result, ReceiptResult::Ready, "{}", receipt.to_json());
    assert!(receipt.artifacts["run_dir"].join("logs").is_dir());
    assert_eq!(
        receipt.outcomes.get("raw_logs").map(String::as_str),
        Some(RAW_LOGS)
    );
    let json: serde_json::Value = serde_json::from_str(&receipt.to_json()).unwrap();
    assert_eq!(json["outcomes"]["raw_logs"], RAW_LOGS);
}

#[test]
fn ios_prepare_proceeds_after_two_launch_timeouts_with_each_attempt_in_the_receipt() {
    let repo = common::temp_repo();
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_ios_prepare_launch(&mut mock, &repo, |m| {
        m.expect_run("launchctl list", CmdOutput::success(""));
        m.expect_run("launchctl list", CmdOutput::success(""));
        common::script_ios_launch(m);
    });
    mock.timeouts = [
        ("simctl-launch".into(), 60_000),
        ("simctl-launch".into(), 60_000),
    ]
    .into();

    let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));

    assert_eq!(
        receipt.result,
        ReceiptResult::Ready,
        "{}",
        receipt.to_json()
    );
    assert_eq!(receipt.timings_ms["simctl-launch_attempt_1"], 60_000);
    assert_eq!(receipt.timings_ms["simctl-launch_attempt_2"], 60_000);
    assert_eq!(receipt.timings_ms["simctl-launch_attempt_3"], 0);
    assert!(mock
        .calls
        .iter()
        .any(|call| call.label == "simctl-launchctl"));
    assert!(!receipt.outcomes.contains_key("launch_proof"));
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn ios_launch_timeout_with_the_app_job_present_is_accepted_as_the_launch() {
    let repo = common::temp_repo();
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_ios_prepare_launch(&mut mock, &repo, |m| {
        m.expect_run(
            "launchctl list",
            CmdOutput::success("512\t0\tUIKitApplication:com.rndevagent.testapp[abc]"),
        );
    });
    mock.timeouts = [("simctl-launch".into(), 60_000)].into();

    let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));

    assert_eq!(
        receipt.result,
        ReceiptResult::Ready,
        "{}",
        receipt.to_json()
    );
    assert_eq!(receipt.timings_ms["simctl-launch_attempt_1"], 60_000);
    assert!(receipt.outcomes["simctl-launch_attempt_1"].contains("timed out"));
    assert!(!receipt.timings_ms.contains_key("simctl-launch_attempt_2"));
    assert_eq!(receipt.outcomes["launch_proof"], "launchctl-job");
    let count = |label: &str| mock.calls.iter().filter(|c| c.label == label).count();
    assert_eq!(count("simctl-launch"), 1);
    assert_eq!(
        count("simctl-launchctl"),
        3,
        "receipt, readiness, then launch settle"
    );
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn ios_launch_timeout_without_the_app_job_is_retried() {
    let repo = common::temp_repo();
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_ios_prepare_launch(&mut mock, &repo, |m| {
        m.expect_run(
            "launchctl list",
            CmdOutput::success("-\t0\tUIKitApplication:com.rndevagent.testapp[abc]"),
        );
        common::script_ios_launch(m);
    });
    mock.timeouts = [("simctl-launch".into(), 60_000)].into();

    let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));

    assert_eq!(
        receipt.result,
        ReceiptResult::Ready,
        "{}",
        receipt.to_json()
    );
    assert_eq!(receipt.timings_ms["simctl-launch_attempt_2"], 0);
    assert_eq!(
        mock.calls
            .iter()
            .filter(|c| c.label == "simctl-launch")
            .count(),
        2
    );
    assert!(!receipt.outcomes.contains_key("launch_proof"));
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn ios_launch_error_stays_a_build_failure_without_a_receipt() {
    let repo = common::temp_repo();
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_ios_prepare_before_devmenu(&mut mock, &repo);
    common::script_devmenu_defaults(&mut mock, CmdOutput::success(""));
    mock.expect_run(
        "simctl launch --terminate-running-process",
        CmdOutput::failed(1, "no such app"),
    );
    common::script_ios_metro_cleanup(&mut mock);

    let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));

    assert_eq!(
        receipt.failure.as_ref().unwrap().code,
        FailureCode::BuildFailed,
        "{}",
        receipt.to_json()
    );
    let count = |label: &str| mock.calls.iter().filter(|c| c.label == label).count();
    assert_eq!(count("simctl-launch"), 1);
    assert_eq!(count("simctl-launchctl"), 0);
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn ios_prepare_pins_a_fresh_lane_before_the_dev_menu_defaults_and_launch() {
    let repo = common::temp_repo();
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    mock.lane = common::Lane::Fresh;
    script_ios_prepare(&mut mock, &repo, CmdOutput::success(""));

    let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));

    assert_eq!(
        receipt.result,
        ReceiptResult::Ready,
        "{}",
        receipt.to_json()
    );
    let labels: Vec<&str> = mock.calls.iter().map(|c| c.label.as_str()).collect();
    let writes: Vec<usize> = (0..labels.len())
        .filter(|&i| labels[i] == "simctl-lane-defaults")
        .collect();
    assert_eq!(writes.len(), qaren::adapters::ios::lane_defaults().len());
    let devmenu = labels
        .iter()
        .position(|l| *l == "simctl-devmenu-defaults")
        .unwrap();
    assert!(writes.iter().all(|&i| i < devmenu));
    assert_eq!(
        labels.iter().filter(|l| **l == "simctl-lane-read").count(),
        4
    );
    assert!(mock
        .calls
        .iter()
        .filter(|c| c.label.starts_with("simctl-lane"))
        .all(|c| c.args[2] == UDID));
    let lane = receipt.lane.expect("warm-lane record");
    assert_eq!(lane.device_id, UDID);
    assert_eq!(lane.layout, "en_US@sw=QWERTY;hw=Automatic");
    assert_eq!(lane.normalized.len(), writes.len());
    assert_eq!(
        lane.normalized[..3],
        ["AppleLanguages", "AppleLocale", "AppleKeyboards"]
    );
    assert_eq!(lane.first_screen, None);
    assert!(receipt.outcomes["lane"].contains("value(s) normalized"));
}

fn lane_writes_of<'a>(mock: &'a MockRunner, key: &str) -> Vec<&'a qaren::exec::CmdSpec> {
    mock.calls
        .iter()
        .filter(|call| call.label == "simctl-lane-defaults" && call.args[6] == key)
        .collect()
}

// A recorded first run on a new simulator: both reads and the first write hit their 20 s limit, then the
// simulator answered.
#[test]
fn ios_prepare_repeats_a_lane_command_that_hit_its_limit() {
    let repo = common::temp_repo();
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    mock.lane = common::Lane::Fresh;
    mock.hardware_keyboard = true;
    script_ios_prepare(&mut mock, &repo, CmdOutput::success(""));
    mock.timeouts = [
        ("simctl-lane-read", 20_000),
        ("simctl-lane-read", 20_000),
        ("simctl-lane-defaults", 20_000),
        // The readback of the written values, then the hardware keyboard's own write and readback.
        ("simctl-lane-read", 20_000),
        ("plistbuddy-hardware-keyboard-write", 10_000),
        ("plistbuddy-hardware-keyboard", 10_000),
    ]
    .map(|(label, ms)| (label.to_string(), ms))
    .into();

    let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));

    assert_eq!(
        receipt.result,
        ReceiptResult::Ready,
        "{}",
        receipt.to_json()
    );
    assert!(mock.timeouts.is_empty());
    assert_eq!(lane_writes_of(&mock, "AppleLanguages").len(), 2);
    assert_eq!(lane_writes_of(&mock, "AppleLocale").len(), 1);
    let keyboard: Vec<&str> = mock
        .calls
        .iter()
        .filter(|call| call.label == "plistbuddy-hardware-keyboard-write")
        .map(|call| call.args[1].split(' ').next().unwrap())
        .collect();
    assert_eq!(keyboard, ["Set", "Set"]);
    assert_eq!(receipt.lane.unwrap().hardware_keyboard, Some(false));
}

// The same first run with a simulator that never answers: the run still refuses, in bounded time and by the setting's name.
#[test]
fn ios_prepare_stops_repeating_an_unanswered_lane_command_and_names_its_settings() {
    let read = "simctl-lane-read";
    let write = "simctl-lane-defaults";
    let keyboard = "plistbuddy-hardware-keyboard-write";
    let wait = "wait until the simulator shows its home screen, then re-run";
    // Each case: the commands that hang, then what the refusal says and advises. One more try would be answered.
    for (build_seconds, hangs, says, advises) in [
        // Two tries of the first read and seven of the first write: together they use up the nine.
        (
            2400,
            [vec![(read, 20_000); 2], vec![(write, 20_000); 7]].concat(),
            vec!["could not set AppleLanguages:"],
            wait,
        ),
        (
            2400,
            vec![(read, 20_000); 9],
            vec!["could not read AppleLanguages, AppleLocale, AppleKeyboards,"],
            wait,
        ),
        // The build budget ends before the nine do.
        (
            150,
            [vec![(write, 20_000); 7], vec![(write, 10_000)]].concat(),
            vec![
                "could not set AppleLanguages:",
                "preparation budget of 150 s spent",
            ],
            "raise deadlines.build_seconds",
        ),
        // A command of the Mac, not of the simulator.
        (
            2400,
            vec![(keyboard, 10_000); 9],
            vec!["could not set ConnectHardwareKeyboard:"],
            "turn off I/O > Keyboard > Connect Hardware Keyboard",
        ),
    ] {
        let repo = common::temp_repo();
        let scenario = write_scenario(
            &repo,
            &format!(
                "{}deadlines:\n  build_seconds: {build_seconds}\n",
                ios_scenario_yaml(8791)
            ),
        );
        let mut mock = MockRunner::new();
        mock.lane = common::Lane::Fresh;
        mock.hardware_keyboard = true;
        script_ios_prepare_before_devmenu(&mut mock, &repo);
        common::script_ios_metro_cleanup(&mut mock);
        mock.timeouts = hangs
            .iter()
            .map(|&(label, ms)| (label.to_string(), ms))
            .collect();

        let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));

        assert_eq!(
            receipt.result,
            ReceiptResult::Refused,
            "{}",
            receipt.to_json()
        );
        let failure = receipt.failure.as_ref().unwrap();
        assert_eq!(failure.code, FailureCode::LaneNotWarm);
        let detail = failure.detail.to_string();
        for part in says {
            assert!(detail.contains(part), "{detail}");
        }
        let next_action = failure.next_action.to_string();
        assert!(next_action.contains(advises), "{next_action}");
        assert!(mock.timeouts.is_empty());
        assert!(!mock.calls.iter().any(|call| call.label == "simctl-launch"));
        assert!(receipt.lane.is_none());
        assert_eq!(mock.remaining(), 0);
    }
}

#[test]
fn ios_prepare_leaves_a_pinned_lane_unwritten() {
    let repo = common::temp_repo();
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_ios_prepare(&mut mock, &repo, CmdOutput::success(""));

    let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));

    assert_eq!(
        receipt.result,
        ReceiptResult::Ready,
        "{}",
        receipt.to_json()
    );
    let count = |label: &str| mock.calls.iter().filter(|c| c.label == label).count();
    assert_eq!(count("simctl-lane-read"), 2);
    assert_eq!(count("simctl-lane-defaults"), 0);
    assert!(receipt
        .lane
        .expect("warm-lane record")
        .normalized
        .is_empty());
}

#[test]
fn ios_prepare_disconnects_the_exact_device_hardware_keyboard_and_reads_it_back() {
    for missing in [false, true] {
        let repo = common::temp_repo();
        let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
        let mut mock = MockRunner::new();
        mock.hardware_keyboard = true;
        mock.hardware_keyboard_missing = missing;
        script_ios_prepare(&mut mock, &repo, CmdOutput::success(""));
        let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));
        assert_eq!(
            receipt.result,
            ReceiptResult::Ready,
            "{}",
            receipt.to_json()
        );
        let lane = receipt.lane.unwrap();
        assert_eq!(lane.hardware_keyboard, Some(false));
        assert_eq!(lane.normalized, ["ConnectHardwareKeyboard"]);
        let calls: Vec<_> = mock
            .calls
            .iter()
            .filter(|c| c.label.starts_with("plistbuddy-hardware-keyboard"))
            .collect();
        assert_eq!(calls.len(), if missing { 4 } else { 3 });
        assert_eq!(
            calls[0].args[1],
            format!("Print :DevicePreferences:{UDID}:ConnectHardwareKeyboard")
        );
        assert_eq!(
            calls[1].args[1],
            format!("Set :DevicePreferences:{UDID}:ConnectHardwareKeyboard false")
        );
        if missing {
            assert_eq!(
                calls[2].args[1],
                format!("Add :DevicePreferences:{UDID}:ConnectHardwareKeyboard bool false")
            );
        }
        assert_eq!(calls.last().unwrap().args, calls[0].args);
        let labels: Vec<&str> = mock.calls.iter().map(|c| c.label.as_str()).collect();
        let mkdir = labels
            .iter()
            .position(|l| *l == "mkdir-simulator-preferences")
            .expect("the preferences directory is ensured before the write");
        let write = labels
            .iter()
            .position(|l| *l == "plistbuddy-hardware-keyboard-write")
            .unwrap();
        assert!(mkdir < write);
        assert_eq!(
            mock.calls[mkdir].args,
            ["-p", "/hermetic-home/Library/Preferences"]
        );
        assert_eq!(mock.remaining(), 0);
    }
}

#[test]
fn ios_prepare_refuses_missing_or_unreadable_hardware_keyboard_proof_before_launch() {
    for output in [
        None,
        Some(CmdOutput::success("")),
        Some(CmdOutput::failed(1, "unreadable")),
    ] {
        let repo = common::temp_repo();
        let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
        let mut mock = MockRunner::new();
        if let Some(output) = output {
            mock.hardware_keyboard_read = Some(output);
        } else {
            mock.environment.remove("HOME");
        }
        script_ios_prepare_before_devmenu(&mut mock, &repo);
        common::script_ios_metro_cleanup(&mut mock);
        let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));
        assert_eq!(
            receipt.result,
            ReceiptResult::Refused,
            "{}",
            receipt.to_json()
        );
        assert_eq!(receipt.failure.unwrap().code, FailureCode::LaneNotWarm);
        assert!(receipt.lane.is_none());
        assert!(!mock.calls.iter().any(|c| c.label == "simctl-launch"));
        assert_eq!(mock.remaining(), 0);
    }
}

#[test]
fn ios_prepare_refuses_a_lane_that_keeps_its_unpinned_values_before_launch() {
    for hardware_keyboard in [false, true] {
        let repo = common::temp_repo();
        let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
        let mut mock = MockRunner::new();
        if hardware_keyboard {
            mock.hardware_keyboard = true;
            mock.hardware_keyboard_stuck = true;
            mock.inner
                .environment
                .insert("HOME".into(), repo.display().to_string());
        } else {
            mock.lane = common::Lane::Stuck;
        }
        script_ios_prepare_before_devmenu(&mut mock, &repo);
        common::script_ios_metro_cleanup(&mut mock);

        let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));

        assert_eq!(
            receipt.result,
            ReceiptResult::Refused,
            "{}",
            receipt.to_json()
        );
        let failure = receipt.failure.as_ref().unwrap();
        assert_eq!(failure.code, FailureCode::LaneNotWarm);
        assert!(failure.code.is_refusal());
        let detail = failure.detail.to_string();
        assert!(
            detail.contains(if hardware_keyboard {
                "hardware keyboard"
            } else {
                "AppleKeyboards"
            }),
            "{detail}"
        );
        let count = |label: &str| mock.calls.iter().filter(|c| c.label == label).count();
        assert_eq!(count("simctl-devmenu-defaults"), 0);
        assert_eq!(count("simctl-launch"), 0);
        assert!(receipt.lane.is_none());
        assert_eq!(mock.remaining(), 0);
    }
}

const APP_EXITED: &str = "-\t0\tUIKitApplication:com.rndevagent.testapp[abc]";

fn script_ios_app_tick(mock: &mut qaren::exec::MockRunner, launchctl: &str) {
    mock.expect_run("ps", CmdOutput::success(&format!("{LSTART}\n")));
    mock.expect_run("ps", CmdOutput::success("S\n"));
    mock.expect_run("lsof", CmdOutput::success("6001\n"));
    mock.expect_run("ps", CmdOutput::success("6000\n"));
    mock.expect_run("curl", CmdOutput::success("packager-status:running"));
    mock.expect_run(
        "simctl get_app_container",
        CmdOutput::success("/containers/app\n"),
    );
    mock.expect_run("simctl spawn", CmdOutput::success(launchctl));
}

// Metro does not answer, so only the watched app is probed.
fn script_ios_metro_busy_tick(mock: &mut qaren::exec::MockRunner, launchctl: CmdOutput) {
    mock.expect_run("ps", CmdOutput::success(&format!("{LSTART}\n")));
    mock.expect_run("ps", CmdOutput::success("S\n"));
    mock.expect_run("lsof", CmdOutput::success("6001\n"));
    mock.expect_run("ps", CmdOutput::success("6000\n"));
    mock.expect_run("curl", CmdOutput::failed(7, ""));
    mock.expect_run(
        "simctl get_app_container",
        CmdOutput::success("/containers/app\n"),
    );
    mock.expect_run("simctl spawn", launchctl);
}

fn script_ios_launched(mock: &mut MockRunner, repo: &std::path::Path) {
    script_ios_prepare_before_devmenu(mock, repo);
    common::script_devmenu_defaults(mock, CmdOutput::success(""));
    common::script_ios_launch(mock);
}

// A synthetic dyld launch crash in the simulator .ips shape: header line, then body.
fn write_dyld_crash_report(home: &std::path::Path, udid: &str, library: &str) {
    let name = library.rsplit('/').next().unwrap();
    let reports = home.join("Library/Logs/DiagnosticReports");
    std::fs::create_dir_all(&reports).unwrap();
    let header = serde_json::json!({"bundleID": "com.rndevagent.testapp", "bug_type": "309"});
    let body = serde_json::json!({
        "procPath": format!("/Users/someone/Library/Developer/CoreSimulator/Devices/{udid}/data/Containers/Bundle/Application/X/testapp.app/testapp"),
        "captureTime": "2026-02-02 02:40:01.0000 +0000",
        "exception": {"type": "EXC_CRASH", "signal": "SIGABRT"},
        "termination": {
            "namespace": "DYLD",
            "indicator": "Library missing",
            "details": ["(terminated at launch; ignore backtrace)"],
            "reasons": [
                format!("Library not loaded: {library}"),
                "Referenced from: <UUID> /Users/someone/secret-project/testapp.app/testapp",
            ],
        },
    });
    std::fs::write(
        reports.join(format!("testapp-{udid}-{name}.ips")),
        format!("{header}\n{body}"),
    )
    .unwrap();
}

#[test]
fn ios_app_exiting_at_launch_fails_within_seconds_citing_the_crash_report() {
    let repo = common::temp_repo();
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let home = repo.join("home");
    write_dyld_crash_report(
        &home,
        UDID,
        "@rpath/ReactNativeDependencies.framework/ReactNativeDependencies",
    );
    write_dyld_crash_report(
        &home,
        "FFFFFFFF-0000-0000-0000-000000000000",
        "@rpath/OtherDevice.framework/OtherDevice",
    );
    let mut mock = MockRunner::new();
    mock.inner
        .environment
        .insert("HOME".into(), home.to_string_lossy().into_owned());
    script_ios_launched(&mut mock, &repo);
    script_ios_app_tick(&mut mock, APP_EXITED);
    script_ios_app_tick(&mut mock, "");
    common::script_ios_metro_cleanup(&mut mock);

    let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));

    let failure = receipt.failure.as_ref().expect("an exited app fails");
    assert_eq!(
        failure.code,
        FailureCode::AppExitedAtLaunch,
        "{}",
        receipt.to_json()
    );
    assert_eq!(receipt.result, ReceiptResult::Failed);
    let detail = failure.detail.to_string();
    assert!(detail.contains("was not running 5s after"), "{detail}");
    assert!(
        detail.contains("crash report: exception EXC_CRASH, termination DYLD Library missing, missing library ReactNativeDependencies.framework"),
        "{detail}"
    );
    assert!(!detail.contains("/Users/") && !detail.contains("Referenced"));
    assert!(
        detail.contains("delete ios/Pods and reinstall the pods"),
        "{detail}"
    );
    // prepare leaves its simulator owned, so cleanup comes first; check carries the remedy.
    assert_eq!(
        failure.next_action.to_string(),
        format!("qaren cleanup {} --json", receipt.run_id)
    );
    let count = |label: &str| mock.calls.iter().filter(|c| c.label == label).count();
    assert_eq!(count("simctl-launchctl"), 2);
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn ios_app_seen_alive_once_then_gone_after_the_launch_settle_fails_as_exited() {
    let repo = common::temp_repo();
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let home = repo.join("home");
    let mut mock = MockRunner::new();
    mock.inner
        .environment
        .insert("HOME".into(), home.to_string_lossy().into_owned());
    let mut launchctl_probes = 0;
    mock.observe = Some(Box::new(move |spec| {
        if spec.label == "simctl-launchctl" {
            launchctl_probes += 1;
            if launchctl_probes == 3 {
                write_dyld_crash_report(
                    &home,
                    UDID,
                    "@rpath/ReactNativeDependencies.framework/ReactNativeDependencies",
                );
            }
        }
    }));
    script_ios_launched(&mut mock, &repo);
    script_ios_app_tick(&mut mock, common::APP_RUNNING);
    mock.expect_run("simctl spawn", CmdOutput::success(APP_EXITED));
    script_ios_app_tick(&mut mock, APP_EXITED);
    common::script_ios_metro_cleanup(&mut mock);

    let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));

    let failure = receipt.failure.as_ref().expect("an exited app fails");
    assert_eq!(
        failure.code,
        FailureCode::AppExitedAtLaunch,
        "{}",
        receipt.to_json()
    );
    let detail = failure.detail.to_string();
    assert!(
        detail.contains("missing library ReactNativeDependencies.framework")
            && detail.contains("delete ios/Pods"),
        "{detail}"
    );
    let count = |label: &str| mock.calls.iter().filter(|c| c.label == label).count();
    assert_eq!(
        count("simctl-launchctl"),
        3,
        "first sighting, settle, then the confirming tick"
    );
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn ios_unreadable_launch_settle_probe_never_accepts_a_crashed_app() {
    let repo = common::temp_repo();
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_ios_launched(&mut mock, &repo);
    script_ios_app_tick(&mut mock, common::APP_RUNNING);
    mock.expect_run(
        "simctl spawn",
        CmdOutput::failed(1, "launchctl unavailable"),
    );
    script_ios_app_tick(&mut mock, APP_EXITED);
    script_ios_app_tick(&mut mock, APP_EXITED);
    common::script_ios_metro_cleanup(&mut mock);

    let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));

    let failure = receipt
        .failure
        .as_ref()
        .expect("an unconfirmed launch is not ready");
    assert_eq!(
        failure.code,
        FailureCode::AppExitedAtLaunch,
        "{}",
        receipt.to_json()
    );
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn ios_unreadable_launch_settle_probe_settles_again_on_the_next_sighting() {
    let repo = common::temp_repo();
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_ios_prepare_launch(&mut mock, &repo, |m| {
        common::script_ios_launch(m);
        script_ios_app_tick(m, common::APP_RUNNING);
        m.expect_run(
            "simctl spawn",
            CmdOutput::failed(1, "launchctl unavailable"),
        );
    });

    let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));

    assert_eq!(
        receipt.result,
        ReceiptResult::Ready,
        "{}",
        receipt.to_json()
    );
    let count = |label: &str| mock.calls.iter().filter(|c| c.label == label).count();
    assert_eq!(
        count("simctl-launchctl"),
        4,
        "sighting, failed settle, sighting, settle"
    );
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn ios_app_exiting_while_metro_stalls_fails_without_waiting_for_metro() {
    let repo = common::temp_repo();
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_ios_launched(&mut mock, &repo);
    script_ios_metro_busy_tick(&mut mock, CmdOutput::success(APP_EXITED));
    script_ios_metro_busy_tick(&mut mock, CmdOutput::success(APP_EXITED));
    common::script_ios_metro_cleanup(&mut mock);

    let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));

    let failure = receipt
        .failure
        .as_ref()
        .expect("a stalled Metro cannot hide the exit");
    assert_eq!(
        failure.code,
        FailureCode::AppExitedAtLaunch,
        "{}",
        receipt.to_json()
    );
    assert!(failure.detail.to_string().contains("5s after"));
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn ios_app_relaunched_under_a_new_pid_during_the_launch_settle_fails_as_exited() {
    let repo = common::temp_repo();
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_ios_launched(&mut mock, &repo);
    script_ios_app_tick(&mut mock, common::APP_RUNNING);
    mock.expect_run(
        "simctl spawn",
        CmdOutput::success("513\t0\tUIKitApplication:com.rndevagent.testapp[abc]"),
    );
    common::script_ios_metro_cleanup(&mut mock);

    let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));

    let failure = receipt.failure.as_ref().expect("a replaced process fails");
    assert_eq!(failure.code, FailureCode::AppExitedAtLaunch);
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn ios_missing_system_library_gets_the_crash_report_remedy_not_the_pods_one() {
    let repo = common::temp_repo();
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let home = repo.join("home");
    write_dyld_crash_report(
        &home,
        UDID,
        "/System/Library/Frameworks/ActivityKit.framework/ActivityKit",
    );
    let mut mock = MockRunner::new();
    mock.inner
        .environment
        .insert("HOME".into(), home.to_string_lossy().into_owned());
    script_ios_launched(&mut mock, &repo);
    script_ios_app_tick(&mut mock, APP_EXITED);
    script_ios_app_tick(&mut mock, APP_EXITED);
    common::script_ios_metro_cleanup(&mut mock);

    let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));

    let failure = receipt.failure.as_ref().expect("an exited app fails");
    assert_eq!(failure.code, FailureCode::AppExitedAtLaunch);
    let detail = failure.detail.to_string();
    assert!(
        detail.contains("missing library ActivityKit.framework")
            && detail.contains("read the newest com.rndevagent.testapp crash report")
            && !detail.contains("Pods"),
        "{detail}"
    );
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn ios_app_exiting_during_readiness_fails_without_a_crash_report() {
    let repo = common::temp_repo();
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_ios_launched(&mut mock, &repo);
    script_ios_metro_busy_tick(&mut mock, CmdOutput::success(common::APP_RUNNING));
    script_ios_metro_busy_tick(&mut mock, CmdOutput::success(common::APP_RUNNING));
    script_ios_app_tick(&mut mock, APP_EXITED);
    script_ios_app_tick(&mut mock, APP_EXITED);
    common::script_ios_metro_cleanup(&mut mock);

    let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));

    let failure = receipt.failure.as_ref().expect("an exited app fails");
    assert_eq!(failure.code, FailureCode::AppExitedAtLaunch);
    let detail = failure.detail.to_string();
    assert!(
        detail.contains("15s after")
            && detail.contains("no crash report")
            && detail.contains("~/Library/Logs/DiagnosticReports"),
        "{detail}"
    );
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn ios_slow_but_alive_app_is_never_refused_for_a_single_missed_probe() {
    let repo = common::temp_repo();
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_ios_prepare_launch(&mut mock, &repo, |m| {
        common::script_ios_launch(m);
        for _ in 0..6 {
            script_ios_metro_busy_tick(m, CmdOutput::success(common::APP_RUNNING));
        }
        script_ios_app_tick(m, APP_EXITED);
        // Seen alive again, so the next single miss starts a fresh count.
        script_ios_metro_busy_tick(m, CmdOutput::success(common::APP_RUNNING));
        script_ios_app_tick(m, APP_EXITED);
        let launchctl_failed = CmdOutput::failed(1, "launchctl unavailable");
        m.expect_run("ps", CmdOutput::success(&format!("{LSTART}\n")));
        m.expect_run("ps", CmdOutput::success("S\n"));
        m.expect_run("lsof", CmdOutput::success("6001\n"));
        m.expect_run("ps", CmdOutput::success("6000\n"));
        m.expect_run("curl", CmdOutput::success("packager-status:running"));
        m.expect_run(
            "simctl get_app_container",
            CmdOutput::success("/containers/app\n"),
        );
        m.expect_run("simctl spawn", launchctl_failed);
    });

    let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));

    assert_eq!(
        receipt.result,
        ReceiptResult::Ready,
        "{}",
        receipt.to_json()
    );
    let count = |label: &str| mock.calls.iter().filter(|c| c.label == label).count();
    assert_eq!(
        count("simctl-launchctl"),
        12,
        "six alive with Metro busy, missed, alive, missed, unknown, running, then launch settle"
    );
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn ios_prepare_proceeds_after_two_devmenu_timeouts_with_each_attempt_in_the_receipt() {
    let repo = common::temp_repo();
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_ios_prepare(&mut mock, &repo, CmdOutput::success(""));
    mock.timeouts = [
        ("simctl-devmenu-defaults".into(), 20_000),
        ("simctl-devmenu-defaults".into(), 20_000),
    ]
    .into();

    let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));

    assert_eq!(
        receipt.result,
        ReceiptResult::Ready,
        "{}",
        receipt.to_json()
    );
    assert_eq!(
        receipt.timings_ms["simctl-devmenu-defaults_attempt_1"],
        20_000
    );
    assert_eq!(
        receipt.timings_ms["simctl-devmenu-defaults_attempt_2"],
        20_000
    );
    assert_eq!(receipt.timings_ms["simctl-devmenu-defaults_attempt_3"], 0);
    assert!(!receipt.outcomes.contains_key("dev_menu_defaults"));
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn ios_install_over_120_seconds_completes_within_the_preparation_budget() {
    let repo = common::temp_repo();
    let scenario = write_scenario(
        &repo,
        &format!(
            "{}deadlines:\n  build_seconds: 150\n",
            ios_scenario_yaml(8791)
        ),
    );
    let mut mock = MockRunner::new();
    script_ios_prepare_install(&mut mock, &repo, CmdOutput::success(""), |m| {
        m.expect_run(
            "simctl list devices -j",
            CmdOutput::success(&common::sim_inventory(common::CREATED_UDID, "Booted")),
        );
        m.expect_run(
            "simctl install",
            CmdOutput {
                duration_ms: 130_000,
                ..CmdOutput::success("")
            },
        );
    });
    mock.advance_on = Some(("simctl install".into(), 130_000));

    let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));

    assert_eq!(
        receipt.result,
        ReceiptResult::Ready,
        "{}",
        receipt.to_json()
    );
    assert_eq!(receipt.timings_ms["simctl-install_attempt_1"], 130_000);
    let installs: Vec<_> = mock
        .calls
        .iter()
        .filter(|call| call.label == "simctl-install")
        .collect();
    assert_eq!(installs.len(), 1);
    assert_eq!(installs[0].timeout_seconds, 150);
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn ios_install_timeout_proven_by_the_installed_bundle_is_not_reissued() {
    let repo = common::temp_repo();
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_ios_prepare_install(&mut mock, &repo, CmdOutput::success(""), |m| {
        common::script_install_proof(m)
    });
    mock.timeouts = [("simctl-install".into(), 120_000)].into();
    mock.container_is_installed_app = true;

    let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));

    assert_eq!(
        receipt.result,
        ReceiptResult::Ready,
        "{}",
        receipt.to_json()
    );
    assert_eq!(receipt.timings_ms["simctl-install_attempt_1"], 120_000);
    assert!(receipt.outcomes["simctl-install_attempt_1"].contains("timed out"));
    assert!(!receipt.timings_ms.contains_key("simctl-install_attempt_2"));
    assert_eq!(receipt.outcomes["install_proof"], "container-hash");
    assert_eq!(
        mock.calls
            .iter()
            .filter(|call| call.label == "simctl-install")
            .count(),
        1
    );
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn ios_install_timeout_without_an_installed_bundle_reinstalls_within_the_budget() {
    let repo = common::temp_repo();
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_ios_prepare_install(&mut mock, &repo, CmdOutput::success(""), |m| {
        common::script_install_proof(m);
        m.expect_run(
            "simctl get_app_container",
            CmdOutput::failed(2, "No such file or directory"),
        );
        m.expect_run(
            "simctl list devices -j",
            CmdOutput::success(&common::sim_inventory(common::CREATED_UDID, "Booted")),
        );
        m.expect_run("simctl install", CmdOutput::success(""));
    });
    mock.timeouts = [("simctl-install".into(), 120_000)].into();

    let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));

    assert_eq!(
        receipt.result,
        ReceiptResult::Ready,
        "{}",
        receipt.to_json()
    );
    assert_eq!(receipt.timings_ms["simctl-install_attempt_1"], 120_000);
    assert_eq!(receipt.timings_ms["simctl-install_attempt_2"], 0);
    assert!(!receipt.outcomes.contains_key("install_proof"));
    assert_eq!(
        mock.calls
            .iter()
            .filter(|call| call.label == "simctl-install")
            .count(),
        2
    );
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn ios_install_timeouts_fail_once_the_shared_budget_is_spent() {
    let repo = common::temp_repo();
    let scenario = write_scenario(
        &repo,
        &format!(
            "{}deadlines:\n  build_seconds: 150\n",
            ios_scenario_yaml(8791)
        ),
    );
    let mut mock = MockRunner::new();
    script_ios_prepare_before_install(&mut mock, &repo);
    common::script_install_proof(&mut mock);
    mock.expect_run(
        "simctl get_app_container",
        CmdOutput::failed(2, "No such file or directory"),
    );
    common::script_ios_metro_cleanup(&mut mock);
    mock.timeouts = [("simctl-install".into(), 150_000)].into();

    let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));

    let failure = receipt.failure.as_ref().expect("budget spent must fail");
    assert_eq!(failure.code, FailureCode::ArtifactInstallFailed);
    assert!(failure.detail.contains("(install-timeout):"), "{failure:?}");
    assert!(failure.detail.contains("1 attempts"), "{failure:?}");
    assert_eq!(receipt.outcomes["launch_ready_budget"], "spent");
    assert_eq!(receipt.outcomes["substage"], "install_cached");
    assert_eq!(receipt.timings_ms["simctl-install_attempt_1"], 150_000);
    let installs: Vec<_> = mock
        .calls
        .iter()
        .filter(|call| call.label == "simctl-install")
        .collect();
    assert_eq!(installs.len(), 1);
    assert_eq!(installs[0].timeout_seconds, 150);
    assert!(mock.timeouts.is_empty());
    assert_eq!(mock.remaining(), 0);
}

const IX_REFUSAL: &str = "An error was encountered processing the command (domain=IXErrorDomain, code=2):\nSimulator device failed to install the application.\nFailed to locate promise.\nUnderlying error (domain=IXErrorDomain, code=2):\n\tFailed to set metadata for <bundle>\n\tFailed to create promise.";

#[test]
fn ios_install_coordination_refusal_is_retried_within_the_budget() {
    let repo = common::temp_repo();
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_ios_prepare_install(&mut mock, &repo, CmdOutput::success(""), |m| {
        m.expect_run(
            "simctl list devices -j",
            CmdOutput::success(&common::sim_inventory(common::CREATED_UDID, "Booted")),
        );
        m.expect_run("simctl install", CmdOutput::failed(2, IX_REFUSAL));
        m.expect_run(
            "simctl list devices -j",
            CmdOutput::success(&common::sim_inventory(common::CREATED_UDID, "Booted")),
        );
        m.expect_run("simctl install", CmdOutput::success(""));
    });

    let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));

    assert_eq!(
        receipt.result,
        ReceiptResult::Ready,
        "{}",
        receipt.to_json()
    );
    assert!(receipt.outcomes["simctl-install_attempt_1"].contains("IXErrorDomain"));
    assert!(receipt.timings_ms.contains_key("simctl-install_attempt_2"));
    assert!(!receipt.outcomes.contains_key("install_proof"));
    assert_eq!(
        mock.calls
            .iter()
            .filter(|call| call.label == "simctl-install")
            .count(),
        2
    );
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn ios_install_coordination_refusals_fail_once_the_shared_budget_is_spent() {
    let repo = common::temp_repo();
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_ios_prepare_before_install(&mut mock, &repo);
    for _ in 0..4 {
        mock.expect_run(
            "simctl list devices -j",
            CmdOutput::success(&common::sim_inventory(common::CREATED_UDID, "Booted")),
        );
        mock.expect_run("simctl install", CmdOutput::failed(2, IX_REFUSAL));
    }
    common::script_ios_metro_cleanup(&mut mock);
    mock.advance_on = Some(("simctl install".into(), 600_000));

    let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));

    let failure = receipt.failure.as_ref().expect("budget spent must fail");
    assert_eq!(failure.code, FailureCode::ArtifactInstallFailed);
    assert!(
        failure.detail.contains("preparation budget of 2400s spent"),
        "{failure:?}"
    );
    assert_eq!(receipt.outcomes["launch_ready_budget"], "spent");
    assert_eq!(receipt.outcomes["substage"], "install_cached");
    assert_eq!(
        mock.calls
            .iter()
            .filter(|call| call.label == "simctl-install")
            .count(),
        4
    );
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn ios_install_invalid_cached_bundle_preserves_rebuild_and_cleanup_advice() {
    let repo = common::temp_repo();
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let source = repo.join("cached.app");
    std::fs::create_dir(&source).unwrap();
    std::fs::write(source.join("binary"), b"cached app").unwrap();
    let mut fp_runner = qaren::exec::MockRunner::new();
    fp_runner.expect_run("ls-files", CmdOutput::success(""));
    common::script_xcode(&mut fp_runner);
    let fp =
        qaren::fingerprint::compute(&mut fp_runner, &repo, &repo.join("test-app"), "ios").unwrap();
    let artifact = common::seed_store(
        &repo.join(".native-store"),
        "ios",
        &fp.value,
        &source,
        qaren::buildplan::ArtifactKind::AppBundle,
    );

    let mut mock = MockRunner::new();
    script_validation(&mut mock, &repo, IOS_TOOLS);
    mock.expect_run("lsof", free_port());
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 15:59:00 2026\n"));
    mock.expect_run("ps", CmdOutput::success("qaren prepare\n"));
    common::script_ios_deps(&mut mock);
    mock.expect_run("ls-files", CmdOutput::success(""));
    common::script_xcode(&mut mock);
    mock.expect_run("simctl create", CmdOutput::success(&format!("{UDID}\n")));
    mock.expect_run("simctl bootstatus", CmdOutput::success("finished"));
    mock.expect_run("plutil", CmdOutput::success("{}"));

    let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));

    assert_eq!(
        receipt.result,
        ReceiptResult::Failed,
        "{}",
        receipt.to_json()
    );
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.code, FailureCode::ArtifactInstallFailed);
    assert!(
        failure
            .detail
            .contains("(artifact-invalid): app bundle identity, simulator platform or launch scheme does not match"),
        "{failure:?}"
    );
    let expected = format!(
        "delete the machine store entry {} to force a rebuild, then qaren cleanup {} --json and re-run prepare",
        artifact.path.parent().unwrap().parent().unwrap().display(),
        receipt.run_id
    );
    assert_eq!(receipt.next_action, expected);
    assert_eq!(failure.next_action.as_str(), expected);
    let record = RunRecord::load(&repo, &receipt.run_id).unwrap();
    assert_eq!(record.failure.unwrap().next_action.as_str(), expected);
    assert!(record.resources.ios_simulator.is_some());
    assert!(artifact.path.exists());
    assert!(!mock.calls.iter().any(|call| call.label == "simctl-install"));
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn ios_install_error_fails_after_one_attempt() {
    let repo = common::temp_repo();
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_ios_prepare_before_install(&mut mock, &repo);
    mock.expect_run(
        "simctl list devices -j",
        CmdOutput::success(&common::sim_inventory(common::CREATED_UDID, "Booted")),
    );
    mock.expect_run(
        "simctl install",
        CmdOutput::failed(1, "An error was encountered processing the command"),
    );
    common::script_ios_metro_cleanup(&mut mock);

    let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));

    let failure = receipt.failure.as_ref().expect("install error must fail");
    assert_eq!(failure.code, FailureCode::ArtifactInstallFailed);
    assert!(failure.detail.contains("(install-failed):"), "{failure:?}");
    assert_eq!(
        mock.calls
            .iter()
            .filter(|call| call.label == "simctl-install")
            .count(),
        1
    );
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn ios_install_refusal_on_stdout_is_terminal() {
    let repo = common::temp_repo();
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_ios_prepare_before_install(&mut mock, &repo);
    mock.expect_run(
        "simctl list devices -j",
        CmdOutput::success(&common::sim_inventory(common::CREATED_UDID, "Booted")),
    );
    mock.expect_run(
        "simctl install",
        CmdOutput {
            stdout: IX_REFUSAL.into(),
            ..CmdOutput::failed(2, "")
        },
    );
    common::script_ios_metro_cleanup(&mut mock);

    let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));

    assert_eq!(
        receipt.failure.as_ref().unwrap().code,
        FailureCode::ArtifactInstallFailed
    );
    assert!(!receipt.timings_ms.contains_key("simctl-install_attempt_2"));
    assert_eq!(mock.remaining(), 0);
}

fn script_ios_prepare_before_devmenu(mock: &mut MockRunner, repo: &std::path::Path) {
    script_ios_prepare_before_manifest(mock, repo);
    mock.expect_run("expo-platform", CmdOutput::success(""));
    mock.expect_run("expo-platform", CmdOutput::success(""));
}

fn script_ios_prepare_before_manifest(mock: &mut MockRunner, repo: &std::path::Path) {
    script_ios_prepare_before_request_probe(mock, repo);
    mock.expect_run("qaren-request-probe", CmdOutput::success(""));
}

fn script_ios_prepare_before_request_probe(mock: &mut MockRunner, repo: &std::path::Path) {
    script_ios_prepare_before_request_probe_reading(mock, repo, |_| {});
}

fn script_ios_prepare_before_request_probe_reading(
    mock: &mut MockRunner,
    repo: &std::path::Path,
    read_artifact: impl FnOnce(&mut MockRunner),
) {
    script_ios_prepare_until_metro_owned(mock, repo, read_artifact);
    common::script_metro_bind_ready(mock);
}

// Through the first turn's proof that QaReN's Metro owns the port, before the bind observation.
fn script_ios_prepare_until_metro_owned(
    mock: &mut MockRunner,
    repo: &std::path::Path,
    read_artifact: impl FnOnce(&mut MockRunner),
) {
    script_ios_prepare_reading_artifact(mock, repo, read_artifact);
    mock.expect_run(
        "simctl list devices -j",
        CmdOutput::success(&common::sim_inventory(common::CREATED_UDID, "Booted")),
    );
    mock.expect_run("simctl install", CmdOutput::success(""));
    script_metro_turn_owned(mock);
}

// One wait turn's liveness and port-owner proof.
fn script_metro_turn_owned(mock: &mut MockRunner) {
    mock.expect_run("ps", CmdOutput::success(LSTART));
    mock.expect_run("ps", CmdOutput::success("S"));
    mock.expect_run("-tiTCP:8791", CmdOutput::success("6001"));
    mock.expect_run("ps", CmdOutput::success("6000"));
}

// Everything after the Metro wait of a ready iOS prepare.
fn script_ios_prepare_after_metro_ready(mock: &mut MockRunner) {
    script_ios_prepare_after_metro_ready_of(mock, LSTART, "6001", "6000");
}

// The same, naming the recorded Metro's start time, port owner and group.
fn script_ios_prepare_after_metro_ready_of(
    mock: &mut MockRunner,
    started: &str,
    owner: &str,
    pgid: &str,
) {
    mock.expect_run("qaren-request-probe", CmdOutput::success(""));
    mock.expect_run("expo-platform", CmdOutput::success(""));
    mock.expect_run("expo-platform", CmdOutput::success(""));
    common::script_devmenu_defaults(mock, CmdOutput::success(""));
    common::script_ios_launch(mock);
    script_ios_readiness_of(mock, started, owner, pgid);
    mock.expect_run("ls-files", CmdOutput::success(""));
    common::script_xcode(mock);
}

// Each wait turn that reaches the bind observation sends one IPv6 probe.
fn wait_turns(mock: &MockRunner) -> usize {
    mock.calls
        .iter()
        .filter(|c| c.rendered().contains(common::V6_PROBE))
        .count()
}

// R4: a Metro that answers on [::1] only, and that the restart cannot stop, is refused in the turn that sees it,
// not at the build deadline; the refusal's own cleanup stops it once it can.
#[test]
fn ios_metro_answering_only_on_ipv6_is_refused_in_one_turn_with_its_cause() {
    let repo = common::temp_repo();
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_ios_prepare_until_metro_owned(&mut mock, &repo, |_| {});
    common::script_metro_bind_ipv6_only(&mut mock, 8791);
    script_metro_group_stop_unresolved(&mut mock, LSTART, "6001", "6000");
    common::script_ios_metro_cleanup(&mut mock);

    let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));

    let json = receipt.to_json();
    assert!(json.contains("\"METRO_BIND_IPV6_ONLY\""), "{json}");
    // Refused is exit 4.
    assert_eq!(receipt.result, ReceiptResult::Refused);
    assert_eq!(mock.remaining(), 0);
    assert_eq!(wait_turns(&mock), 1);
    let failure = receipt.failure.as_ref().unwrap();
    let detail = failure.detail.to_string();
    assert!(
        detail.starts_with(
            "Metro answered on [::1]:8791 and never on 127.0.0.1:8791, which QaReN and the dev client use"
        ),
        "{detail}"
    );
    assert!(
        detail.contains("listeners seen: pid 6001 [::1]:8791"),
        "{detail}"
    );
    assert!(
        detail.ends_with("the first Metro could not be stopped"),
        "{detail}"
    );
    assert_eq!(expo_starts(&mock).len(), 1);
    assert_eq!(
        failure.next_action.to_string(),
        format!(
            "qaren cleanup {} --json; then check whether the project sets Node's DNS result order (its Metro configuration, NODE_OPTIONS, or a pnpm node-options setting), then run again",
            receipt.run_id
        )
    );
    assert_eq!(receipt.metro_bind, Some(MetroBind::V6Only));
    // The bound address outlives the Metro resource that the refusal's cleanup cleared.
    let record = RunRecord::load(scenario.parent().unwrap(), &receipt.run_id).unwrap();
    assert!(record.resources.metro.is_none());
    assert_eq!(record.metro_bind, Some(MetroBind::V6Only));
    assert!(!mock.calls.iter().any(|c| c.label == "metro-manifest"));
}

// The restarted Metro is a different process: another pid, group and start time.
const RESTART_LSTART: &str = "Wed Aug 12 16:02:00 2026";

// The group stop of one recorded Metro, as the refusal cleanup makes it; the group is proven gone at the end.
fn script_metro_group_stop(mock: &mut MockRunner, started: &str, owner: &str, pgid: &str) {
    script_metro_group_signals(mock, started, owner, pgid);
    mock.expect_run("ps", CmdOutput::failed(1, ""));
    mock.expect_run("lsof", CmdOutput::failed(1, ""));
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
}

// The same stop whose group leader survives TERM and KILL: unresolved.
fn script_metro_group_stop_unresolved(
    mock: &mut MockRunner,
    started: &str,
    owner: &str,
    pgid: &str,
) {
    script_metro_group_signals(mock, started, owner, pgid);
    mock.expect_run("ps", CmdOutput::success(started));
    mock.expect_run("ps", CmdOutput::success("S"));
}

fn script_metro_group_signals(mock: &mut MockRunner, started: &str, owner: &str, pgid: &str) {
    mock.expect_run("ps", CmdOutput::success(started));
    mock.expect_run("ps", CmdOutput::success("S"));
    mock.expect_run("lsof", CmdOutput::success(owner));
    mock.expect_run("ps", CmdOutput::success(pgid));
    for _ in 0..2 {
        mock.expect_run("lstart=", CmdOutput::success(started));
        mock.expect_run("stat=", CmdOutput::success("S"));
        mock.expect_run(&format!("-- -{pgid}"), CmdOutput::success(""));
    }
}

// The second start: the same options read, then one spawn whose identity is captured.
fn script_metro_restart_spawn(mock: &mut MockRunner) {
    mock.expect_run(
        "pnpm config get node-options",
        CmdOutput::success("undefined\n"),
    );
    mock.expect_spawn(
        "expo start",
        Spawned {
            pid: 7000,
            pgid: 7000,
        },
    );
    mock.expect_run("ps", CmdOutput::success(RESTART_LSTART));
    mock.expect_run("ps", CmdOutput::success("node expo start"));
}

// One wait turn's liveness and port-owner proof for the restarted Metro.
fn script_restarted_metro_turn_owned(mock: &mut MockRunner) {
    mock.expect_run("ps", CmdOutput::success(RESTART_LSTART));
    mock.expect_run("ps", CmdOutput::success("S"));
    mock.expect_run("-tiTCP:8791", CmdOutput::success("7001"));
    mock.expect_run("ps", CmdOutput::success("7000"));
}

fn script_restarted_metro_ipv6_only(mock: &mut MockRunner) {
    let only_v6 = common::listening(&[(7001, "[::1]:8791")]);
    mock.expect_run(common::LISTEN_READ, only_v6.clone());
    mock.expect_run(common::V4_PROBE, common::connection_refused());
    mock.expect_run(common::V6_PROBE, common::packager_running());
    mock.expect_run(common::V4_PROBE, common::connection_refused());
    mock.expect_run(common::V4_PROBE, common::connection_refused());
    mock.expect_run(common::LISTEN_READ, only_v6);
}

fn names_pid(call: &qaren::exec::CmdSpec, pid: &str) -> bool {
    call.args
        .windows(2)
        .any(|pair| pair[0] == "-p" && pair[1] == pid)
        || call.args.iter().any(|arg| arg == &format!("-{pid}"))
}

fn expo_starts(mock: &MockRunner) -> Vec<qaren::exec::CmdSpec> {
    mock.calls
        .iter()
        .filter(|c| c.label == "expo-start")
        .cloned()
        .collect()
}

fn index_of_second_start(mock: &MockRunner) -> usize {
    mock.calls
        .iter()
        .enumerate()
        .filter(|(_, c)| c.label == "expo-start")
        .nth(1)
        .map(|(i, _)| i)
        .expect("a second expo start")
}

fn metro_logs(mock: &MockRunner) -> Vec<String> {
    mock.spawned_logs
        .iter()
        .filter_map(|p| p.file_name()?.to_str().map(str::to_string))
        .filter(|name| name.starts_with("metro"))
        .collect()
}

fn assert_metro_restart_disclosure(receipt: &qaren::receipt::Receipt, ending: &str) {
    let expected =
        format!("Metro was restarted once on all network interfaces during this run{ending}.");
    assert_eq!(receipt.outcomes["metro_bind_recovery"], expected);
    let report = std::fs::read_to_string(&receipt.artifacts["report"]).unwrap();
    assert!(report.lines().any(|line| line == expected), "{report}");
}

const HOSTNAME_PIN: (&str, &str) = ("REACT_NATIVE_PACKAGER_HOSTNAME", "127.0.0.1");

// R10: the first [::1]-only finding stops QaReN's Metro, starts it once on all interfaces, and the wait goes on with the second.
#[test]
fn ios_metro_answering_only_on_ipv6_is_restarted_once_on_all_interfaces_and_the_run_goes_on() {
    let repo = common::temp_repo();
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_ios_prepare_until_metro_owned(&mut mock, &repo, |_| {});
    common::script_metro_bind_ipv6_only(&mut mock, 8791);
    script_metro_group_stop(&mut mock, LSTART, "6001", "6000");
    script_metro_restart_spawn(&mut mock);
    script_restarted_metro_turn_owned(&mut mock);
    mock.expect_run(common::LISTEN_READ, common::listening(&[(7001, "*:8791")]));
    mock.expect_run(common::V4_PROBE, common::packager_running());
    mock.expect_run(common::V6_PROBE, common::packager_running());
    script_ios_prepare_after_metro_ready_of(&mut mock, RESTART_LSTART, "7001", "7000");

    let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));

    assert_eq!(
        receipt.result,
        ReceiptResult::Ready,
        "{}",
        receipt.to_json()
    );
    assert_eq!(mock.remaining(), 0);
    assert_eq!(receipt.metro_bind, Some(MetroBind::V4AfterRestart));
    assert!(receipt
        .to_json()
        .contains("\"metro_bind\": \"127.0.0.1 after restart on all interfaces\""));
    assert_metro_restart_disclosure(&receipt, "");
    let starts = expo_starts(&mock);
    assert_eq!(starts.len(), 2);
    // The second Metro starts like the first one.
    assert_eq!(common::app_starts(&mock.calls), ["expo-ios-build-help", "expo-run-ios", "expo-start", "expo-start"]);
    assert!(starts[0].args.iter().any(|a| a == "--localhost"));
    assert!(!starts[1].args.iter().any(|a| a == "--localhost"));
    let pin = (HOSTNAME_PIN.0.to_string(), HOSTNAME_PIN.1.to_string());
    assert!(!starts[0].env.contains(&pin));
    assert!(starts[1].env.contains(&pin));
    // Issue 1484, R15: only the first start carries the listen pin, and the restart takes no new read.
    let carries_listen_pin = |start: &qaren::exec::CmdSpec| {
        start
            .env
            .iter()
            .any(|(k, v)| k == "NODE_OPTIONS" && v.contains("metro-listen-pin.cjs"))
    };
    assert!(carries_listen_pin(&starts[0]));
    assert!(!carries_listen_pin(&starts[1]));
    assert!(!receipt.outcomes.contains_key("metro_bind_exposure"));
    assert_eq!(metro_logs(&mock), ["metro.log", "metro-restart.log"]);
    // The first group was signalled before the second start, and nothing after it names the first.
    let second = index_of_second_start(&mock);
    assert!(mock.calls[..second].iter().any(|c| names_pid(c, "6000")));
    for call in &mock.calls[second..] {
        assert!(
            !names_pid(call, "6000") && !names_pid(call, "6001"),
            "{}",
            call.rendered()
        );
    }
    assert!(mock.calls[second..].iter().any(|c| names_pid(c, "7000")));
    assert!(mock.calls[second..].iter().any(|c| names_pid(c, "7001")));
    let record = RunRecord::load(scenario.parent().unwrap(), &receipt.run_id).unwrap();
    let metro = record.resources.metro.as_ref().unwrap();
    assert_eq!(metro.spawned.pid, 7000);
    assert_eq!(metro.identity.as_ref().unwrap().started_at, RESTART_LSTART);
    assert!(metro.log.ends_with("logs/metro-restart.log"));
    assert_eq!(record.metro_bind, Some(MetroBind::V4AfterRestart));
}

// R10: a run cancelled between the first Metro's stop and the second start starts no second Metro.
#[test]
fn ios_metro_restart_cancelled_after_the_stop_starts_no_second_metro() {
    let repo = common::temp_repo();
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_ios_prepare_until_metro_owned(&mut mock, &repo, |_| {});
    common::script_metro_bind_ipv6_only(&mut mock, 8791);
    script_metro_group_stop(&mut mock, LSTART, "6001", "6000");
    mock.cancel_after = Some(("-- -6000".into(), "received SIGTERM".into()));

    let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));

    assert_eq!(
        receipt.failure.as_ref().unwrap().code,
        FailureCode::RunCancelled,
        "{}",
        receipt.to_json()
    );
    assert_eq!(mock.remaining(), 0);
    assert_eq!(expo_starts(&mock).len(), 1);
    let record = RunRecord::load(scenario.parent().unwrap(), &receipt.run_id).unwrap();
    assert!(record.resources.metro.is_none());
}

// R10: a run cancelled right after the second start has recorded it, and its cleanup stops that Metro.
#[test]
fn ios_metro_restart_cancelled_after_the_second_start_cleans_the_second_metro() {
    let repo = common::temp_repo();
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_ios_prepare_until_metro_owned(&mut mock, &repo, |_| {});
    common::script_metro_bind_ipv6_only(&mut mock, 8791);
    script_metro_group_stop(&mut mock, LSTART, "6001", "6000");
    script_metro_restart_spawn(&mut mock);
    script_metro_group_stop(&mut mock, RESTART_LSTART, "7001", "7000");
    mock.cancel_after = Some(("-p 7000".into(), "received SIGTERM".into()));

    let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));
    assert_metro_restart_disclosure(&receipt, " and has been stopped");

    assert_eq!(
        receipt.failure.as_ref().unwrap().code,
        FailureCode::RunCancelled,
        "{}",
        receipt.to_json()
    );
    assert_eq!(mock.remaining(), 0);
    assert_eq!(expo_starts(&mock).len(), 2);
    let second = index_of_second_start(&mock);
    assert!(mock.calls[second..]
        .iter()
        .any(|c| c.program == "/bin/kill" && names_pid(c, "7000")));
    let record = RunRecord::load(scenario.parent().unwrap(), &receipt.run_id).unwrap();
    assert!(record.resources.metro.is_none());
}

#[test]
fn ios_metro_restart_discloses_identity_failure_and_exit_before_readiness() {
    for identity_captured in [false, true] {
        let repo = common::temp_repo();
        let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
        let mut mock = MockRunner::new();
        script_ios_prepare_until_metro_owned(&mut mock, &repo, |_| {});
        common::script_metro_bind_ipv6_only(&mut mock, 8791);
        script_metro_group_stop(&mut mock, LSTART, "6001", "6000");
        if identity_captured {
            script_metro_restart_spawn(&mut mock);
            mock.expect_run("ps", CmdOutput::failed(1, ""));
            mock.expect_run("ps", CmdOutput::failed(1, ""));
        } else {
            mock.expect_run(
                "pnpm config get node-options",
                CmdOutput::success("undefined\n"),
            );
            mock.expect_spawn(
                "expo start",
                Spawned {
                    pid: 7000,
                    pgid: 7000,
                },
            );
            mock.expect_run("ps", CmdOutput::failed(1, ""));
            mock.expect_run("ps", CmdOutput::failed(1, ""));
        }
        mock.expect_run("lsof", CmdOutput::failed(1, ""));
        if identity_captured {
            mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
        }

        let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));

        assert_eq!(
            receipt.failure.as_ref().unwrap().code,
            FailureCode::BuildFailed
        );
        assert_eq!(receipt.metro_bind, Some(MetroBind::V6Only));
        assert_metro_restart_disclosure(
            &receipt,
            if identity_captured {
                " and has been stopped"
            } else {
                " and could not be confirmed stopped"
            },
        );
        assert_eq!(mock.remaining(), 0);
        assert_eq!(expo_starts(&mock).len(), 2);
        assert_eq!(receipt.metro.is_some(), !identity_captured);
    }
}

#[test]
fn ios_metro_restart_discloses_unresolved_cleanup_after_cancellation() {
    let repo = common::temp_repo();
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_ios_prepare_until_metro_owned(&mut mock, &repo, |_| {});
    common::script_metro_bind_ipv6_only(&mut mock, 8791);
    script_metro_group_stop(&mut mock, LSTART, "6001", "6000");
    script_metro_restart_spawn(&mut mock);
    script_metro_group_stop_unresolved(&mut mock, RESTART_LSTART, "7001", "7000");
    mock.cancel_after = Some(("-p 7000".into(), "received SIGTERM".into()));

    let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));

    assert_eq!(
        receipt.failure.as_ref().unwrap().code,
        FailureCode::RunCancelled
    );
    assert_metro_restart_disclosure(&receipt, " and could not be confirmed stopped");
    assert_eq!(mock.remaining(), 0);
    assert!(receipt.metro.is_some());
}

// R10: a second start that cannot spawn fails the build and still records why the restart was tried.
#[test]
fn ios_metro_restart_that_cannot_spawn_keeps_the_ipv6_only_finding() {
    let repo = common::temp_repo();
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_ios_prepare_until_metro_owned(&mut mock, &repo, |_| {});
    common::script_metro_bind_ipv6_only(&mut mock, 8791);
    script_metro_group_stop(&mut mock, LSTART, "6001", "6000");
    mock.expect_run(
        "pnpm config get node-options",
        CmdOutput::success("undefined\n"),
    );
    mock.expect_spawn_failure("expo start", "pnpm not found");

    let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));

    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(
        failure.code,
        FailureCode::BuildFailed,
        "{}",
        receipt.to_json()
    );
    assert_eq!(mock.remaining(), 0);
    assert_eq!(receipt.metro_bind, Some(MetroBind::V6Only));
    assert!(!receipt.outcomes.contains_key("metro_bind_recovery"));
    let record = RunRecord::load(scenario.parent().unwrap(), &receipt.run_id).unwrap();
    assert!(record.resources.metro.is_none());
    assert_eq!(record.metro_bind, Some(MetroBind::V6Only));
}

// R11: one restart only; a second [::1]-only finding refuses and names the restart.
#[test]
fn ios_metro_still_answering_only_on_ipv6_after_the_restart_is_refused_naming_it() {
    let repo = common::temp_repo();
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_ios_prepare_until_metro_owned(&mut mock, &repo, |_| {});
    common::script_metro_bind_ipv6_only(&mut mock, 8791);
    script_metro_group_stop(&mut mock, LSTART, "6001", "6000");
    script_metro_restart_spawn(&mut mock);
    script_restarted_metro_turn_owned(&mut mock);
    script_restarted_metro_ipv6_only(&mut mock);
    script_metro_group_stop(&mut mock, RESTART_LSTART, "7001", "7000");

    let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));
    assert_metro_restart_disclosure(&receipt, " and has been stopped");

    assert_eq!(
        receipt.result,
        ReceiptResult::Refused,
        "{}",
        receipt.to_json()
    );
    assert_eq!(mock.remaining(), 0);
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.code, FailureCode::MetroBindIpv6Only);
    let detail = failure.detail.to_string();
    assert!(
        detail.contains("listeners seen: pid 7001 [::1]:8791"),
        "{detail}"
    );
    assert!(
        detail.ends_with("QaReN restarted its Metro once on all interfaces"),
        "{detail}"
    );
    assert_eq!(expo_starts(&mock).len(), 2);
    assert_eq!(receipt.metro_bind, Some(MetroBind::V6Only));
    assert_eq!(
        failure.next_action.to_string(),
        format!(
            "qaren cleanup {} --json; then check whether the project sets Node's DNS result order (its Metro configuration, NODE_OPTIONS, or a pnpm node-options setting), then run again",
            receipt.run_id
        )
    );
}

// R12: a first Metro that cannot be stopped gets no second start and stays recorded while its stop is unresolved.
#[test]
fn ios_metro_that_cannot_be_stopped_is_refused_without_a_second_start() {
    let repo = common::temp_repo();
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_ios_prepare_until_metro_owned(&mut mock, &repo, |_| {});
    common::script_metro_bind_ipv6_only(&mut mock, 8791);
    script_metro_group_stop_unresolved(&mut mock, LSTART, "6001", "6000");
    // The refusal's own cleanup tries once more and is unresolved too.
    script_metro_group_stop_unresolved(&mut mock, LSTART, "6001", "6000");

    let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));

    assert_eq!(
        receipt.result,
        ReceiptResult::Refused,
        "{}",
        receipt.to_json()
    );
    assert_eq!(mock.remaining(), 0);
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.code, FailureCode::MetroBindIpv6Only);
    let detail = failure.detail.to_string();
    assert!(
        detail.ends_with("the first Metro could not be stopped"),
        "{detail}"
    );
    assert_eq!(expo_starts(&mock).len(), 1);
    let kills: Vec<_> = mock
        .calls
        .iter()
        .filter(|c| c.program == "/bin/kill")
        .collect();
    assert!(!kills.is_empty());
    assert!(kills.iter().all(|c| names_pid(c, "6000")));
    let record = RunRecord::load(scenario.parent().unwrap(), &receipt.run_id).unwrap();
    let metro = record.resources.metro.as_ref().unwrap();
    assert_eq!(metro.spawned.pid, 6000);
    assert!(metro.log.ends_with("logs/metro.log"));
}

// R13: the restart keeps the original deadline. The replacement does not answer, and the clock stands past
// the original deadline but well before a deadline counted from the restart.
#[test]
fn ios_metro_restart_does_not_extend_the_build_deadline() {
    let repo = common::temp_repo();
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_ios_prepare_until_metro_owned(&mut mock, &repo, |_| {});
    common::script_metro_bind_ipv6_only(&mut mock, 8791);
    script_metro_group_stop(&mut mock, LSTART, "6001", "6000");
    script_metro_restart_spawn(&mut mock);
    script_restarted_metro_turn_owned(&mut mock);
    mock.expect_run(common::LISTEN_READ, common::listening(&[(7001, "*:8791")]));
    mock.expect_run(common::V4_PROBE, common::connection_refused());
    mock.expect_run(common::V6_PROBE, common::connection_refused());
    script_metro_group_stop(&mut mock, RESTART_LSTART, "7001", "7000");
    // The wait starts at T; its observation sleeps 2 s and the stop 1.8 s. Each of the stop's two signals
    // advances the clock so that the restart ends 1 s before T + 2400 s; the next turn stands 1 s past it.
    mock.advance_on = Some(("-- -6000".into(), (2_400_000 - 4_800) / 2));

    let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));
    assert_metro_restart_disclosure(&receipt, " and has been stopped");

    assert_eq!(
        receipt.failure.as_ref().unwrap().code,
        FailureCode::ReadyDeadlineExceeded,
        "{}",
        receipt.to_json()
    );
    assert_eq!(mock.remaining(), 0);
    assert_eq!(expo_starts(&mock).len(), 2);
    let second = index_of_second_start(&mock);
    assert_eq!(
        mock.calls[second..]
            .iter()
            .filter(|c| c.rendered().contains(common::V6_PROBE))
            .count(),
        1
    );
    let detail = receipt.failure.as_ref().unwrap().detail.to_string();
    assert!(detail.contains("metro-restart.log"), "{detail}");
    let record = RunRecord::load(scenario.parent().unwrap(), &receipt.run_id).unwrap();
    assert!(record.resources.metro.is_none());
}

// R13: a restart that ends past the deadline fails in that same turn; the replacement is never probed or accepted,
// and no Metro of either start is left running.
#[test]
fn ios_metro_restart_ending_past_the_deadline_fails_in_that_turn_and_leaves_no_metro() {
    let repo = common::temp_repo();
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_ios_prepare_until_metro_owned(&mut mock, &repo, |_| {});
    common::script_metro_bind_ipv6_only(&mut mock, 8791);
    script_metro_group_stop(&mut mock, LSTART, "6001", "6000");
    script_metro_restart_spawn(&mut mock);
    script_metro_group_stop(&mut mock, RESTART_LSTART, "7001", "7000");
    mock.advance_on = Some(("-- -6000".into(), 1_200_000));

    let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));
    assert_metro_restart_disclosure(&receipt, " and has been stopped");

    assert_eq!(
        receipt.failure.as_ref().unwrap().code,
        FailureCode::ReadyDeadlineExceeded,
        "{}",
        receipt.to_json()
    );
    assert_eq!(mock.remaining(), 0);
    let second = index_of_second_start(&mock);
    assert!(!mock.calls[second..].iter().any(|c| {
        let rendered = c.rendered();
        rendered.contains(common::V4_PROBE)
            || rendered.contains(common::V6_PROBE)
            || rendered.contains(common::LISTEN_READ)
    }));
    // Both groups were stopped and proven gone; the record holds no Metro.
    assert!(mock.calls[..second]
        .iter()
        .any(|c| c.program == "/bin/kill" && names_pid(c, "6000")));
    assert!(mock.calls[second..]
        .iter()
        .any(|c| c.program == "/bin/kill" && names_pid(c, "7000")));
    let record = RunRecord::load(scenario.parent().unwrap(), &receipt.run_id).unwrap();
    assert!(record.resources.metro.is_none());
    assert_ne!(receipt.metro_bind, Some(MetroBind::V4AfterRestart));
}

// R5: the dual-stack race: IPv4 times out, IPv6 answers, IPv4 answers on the next look.
#[test]
fn ios_metro_whose_ipv4_side_answers_on_the_second_look_is_ready() {
    let repo = common::temp_repo();
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_ios_prepare_until_metro_owned(&mut mock, &repo, |_| {});
    mock.expect_run(
        common::LISTEN_READ,
        common::listening(&[(6001, "[::1]:8791")]),
    );
    mock.expect_run(common::V4_PROBE, common::probe_timed_out());
    mock.expect_run(common::V6_PROBE, common::packager_running());
    mock.expect_run(common::V4_PROBE, common::packager_running());
    mock.expect_run(
        common::LISTEN_READ,
        common::listening(&[(6001, "127.0.0.1:8791"), (6001, "[::1]:8791")]),
    );
    script_ios_prepare_after_metro_ready(&mut mock);

    let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));

    assert_eq!(
        receipt.result,
        ReceiptResult::Ready,
        "{}",
        receipt.to_json()
    );
    assert_eq!(receipt.metro_bind, Some(MetroBind::V4));
    assert_eq!(mock.remaining(), 0);
    // G4: a Metro that answers on 127.0.0.1 is never restarted, even after IPv6 answered first.
    assert_eq!(expo_starts(&mock).len(), 1);
    assert!(!receipt.outcomes.contains_key("metro_bind_recovery"));
}

// R6: the listener's pid changes between the reads: no refusal; the next turn agrees and IPv4 answers.
#[test]
fn ios_metro_whose_listener_changes_between_reads_is_not_refused() {
    let repo = common::temp_repo();
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_ios_prepare_until_metro_owned(&mut mock, &repo, |_| {});
    mock.expect_run(
        common::LISTEN_READ,
        common::listening(&[(6001, "[::1]:8791")]),
    );
    mock.expect_run(common::V4_PROBE, common::connection_refused());
    mock.expect_run(common::V6_PROBE, common::packager_running());
    mock.expect_run(common::V4_PROBE, common::connection_refused());
    mock.expect_run(common::V4_PROBE, common::connection_refused());
    mock.expect_run(
        common::LISTEN_READ,
        common::listening(&[(6002, "[::1]:8791")]),
    );
    script_metro_turn_owned(&mut mock);
    mock.expect_run(
        common::LISTEN_READ,
        common::listening(&[(6001, "[::1]:8791"), (6001, "127.0.0.1:8791")]),
    );
    mock.expect_run(common::V4_PROBE, common::packager_running());
    mock.expect_run(common::V6_PROBE, common::packager_running());
    mock.expect_run(
        common::LISTEN_READ,
        common::listening(&[(6001, "[::1]:8791"), (6001, "127.0.0.1:8791")]),
    );
    script_ios_prepare_after_metro_ready(&mut mock);

    let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));

    assert_eq!(
        receipt.result,
        ReceiptResult::Ready,
        "{}",
        receipt.to_json()
    );
    assert_eq!(wait_turns(&mock), 2);
    assert_eq!(mock.remaining(), 0);
}

// G2: a Metro that exits while it is still pending keeps today's exit detection, not a bind refusal.
#[test]
fn ios_metro_that_exits_while_pending_fails_as_metro_exited() {
    let repo = common::temp_repo();
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    mock.metro_log = Some(format!("{}\n", common::canary::line()));
    script_ios_prepare_until_metro_owned(&mut mock, &repo, |_| {});
    common::script_metro_bind_not_ready(&mut mock);
    mock.expect_run("ps", CmdOutput::failed(1, ""));
    common::script_ios_metro_cleanup(&mut mock);

    let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));

    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.code, FailureCode::BuildFailed);
    assert!(failure.detail.to_string().starts_with("metro exited"));
    assert_eq!(receipt.metro_bind, None);
    let runs = scenario.parent().unwrap();
    common::canary::assert_log_pointer(
        &receipt.to_json(),
        &std::fs::read(RunRecord::path(runs, &receipt.run_id)).unwrap(),
        &RunRecord::run_dir(runs, &receipt.run_id).join("logs/metro.log"),
        &[],
    );
    assert_eq!(wait_turns(&mock), 1);
    assert_eq!(mock.remaining(), 0);
}

// A Metro that never answers keeps today's deadline refusal and records the bind as inconclusive.
#[test]
fn ios_metro_that_never_answers_reaches_the_deadline_with_an_inconclusive_bind() {
    let repo = common::temp_repo();
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_ios_prepare_until_metro_owned(&mut mock, &repo, |_| {});
    common::script_metro_bind_not_ready(&mut mock);
    mock.advance_on = Some((common::V6_PROBE.into(), 2_400_000));
    common::script_ios_metro_cleanup(&mut mock);

    let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));

    assert_eq!(
        receipt.failure.as_ref().unwrap().code,
        FailureCode::ReadyDeadlineExceeded
    );
    assert_eq!(receipt.metro_bind, Some(MetroBind::Inconclusive));
    let record = RunRecord::load(scenario.parent().unwrap(), &receipt.run_id).unwrap();
    assert_eq!(record.metro_bind, Some(MetroBind::Inconclusive));
    assert_eq!(mock.remaining(), 0);
}

// G1: both addresses answer: ready, with exactly today's later commands.
// G2: listening but not yet ready, then ready: no refusal.
#[test]
fn ios_metro_that_is_still_starting_or_answers_on_both_addresses_is_ready() {
    let repo = common::temp_repo();
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_ios_prepare_until_metro_owned(&mut mock, &repo, |_| {});
    mock.expect_run(
        common::LISTEN_READ,
        common::listening(&[(6001, "127.0.0.1:8791")]),
    );
    mock.expect_run(
        common::V4_PROBE,
        CmdOutput {
            stdout: "\n000".into(),
            ..CmdOutput::failed(52, "")
        },
    );
    mock.expect_run(common::V6_PROBE, common::connection_refused());
    script_metro_turn_owned(&mut mock);
    mock.expect_run(
        common::LISTEN_READ,
        common::listening(&[(6001, "127.0.0.1:8791"), (6001, "[::1]:8791")]),
    );
    mock.expect_run(common::V4_PROBE, common::packager_running());
    mock.expect_run(common::V6_PROBE, common::packager_running());
    mock.expect_run(
        common::LISTEN_READ,
        common::listening(&[(6001, "127.0.0.1:8791"), (6001, "[::1]:8791")]),
    );
    script_ios_prepare_after_metro_ready(&mut mock);

    let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));

    assert_eq!(
        receipt.result,
        ReceiptResult::Ready,
        "{}",
        receipt.to_json()
    );
    assert_eq!(wait_turns(&mock), 2);
    // R7: a ready run records where Metro answered.
    assert_eq!(receipt.metro_bind, Some(MetroBind::V4));
    let record = RunRecord::load(scenario.parent().unwrap(), &receipt.run_id).unwrap();
    assert_eq!(record.metro_bind, Some(MetroBind::V4));
    assert_eq!(mock.remaining(), 0);
}

// Issue 1484: a first iOS start whose Metro is ready in one turn; `first` is the turn's listener read
// and `after_answer` the read taken once 127.0.0.1 answered.
fn ios_prepare_with_listeners(
    first: &str,
    after_answer: &str,
    listen_pin_applied: bool,
) -> (common::TempRepo, qaren::receipt::Receipt) {
    let repo = common::temp_repo();
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    mock.listen_pin_applied = listen_pin_applied;
    script_ios_prepare_until_metro_owned(&mut mock, &repo, |_| {});
    mock.expect_run(common::LISTEN_READ, common::listening(&[(6001, first)]));
    mock.expect_run(common::V4_PROBE, common::packager_running());
    mock.expect_run(common::V6_PROBE, common::connection_refused());
    mock.expect_run(
        common::LISTEN_READ,
        common::listening(&[(6001, after_answer)]),
    );
    script_ios_prepare_after_metro_ready(&mut mock);

    let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));

    assert_eq!(
        receipt.result,
        ReceiptResult::Ready,
        "{}",
        receipt.to_json()
    );
    assert_eq!(mock.remaining(), 0);
    let record = RunRecord::load(scenario.parent().unwrap(), &receipt.run_id).unwrap();
    assert_eq!(record.metro_bind, receipt.metro_bind);
    (repo, receipt)
}

fn exposure_notice(receipt: &qaren::receipt::Receipt) -> Option<String> {
    let notice = receipt.outcomes.get("metro_bind_exposure").cloned();
    let report = std::fs::read_to_string(&receipt.artifacts["report"]).unwrap();
    match &notice {
        Some(notice) => assert!(report.lines().any(|line| line == notice), "{report}"),
        None => assert!(!report.contains("Metro listened on all network interfaces"), "{report}"),
    }
    notice
}

// Issue 1484, R9: a first iOS Metro listening on all interfaces is named, with whether the bind took effect.
#[test]
fn ios_metro_listening_on_all_interfaces_is_named_with_whether_the_bind_took_effect() {
    for (applied, cause) in [
        (false, "QaReN's 127.0.0.1 bind did not take effect in the dev server."),
        (true, "the dev server opened a listener that QaReN's 127.0.0.1 bind did not cover."),
    ] {
        let (_repo, receipt) = ios_prepare_with_listeners("127.0.0.1:8791", "*:8791", applied);

        assert_eq!(receipt.metro_bind, Some(MetroBind::V4Wide));
        assert!(receipt
            .to_json()
            .contains("\"metro_bind\": \"127.0.0.1 on all interfaces\""));
        assert_eq!(
            exposure_notice(&receipt).as_deref(),
            Some(format!("Metro listened on all network interfaces during this run; {cause}").as_str())
        );
        assert!(!receipt.outcomes.contains_key("metro_bind_recovery"));
    }
}

// Issue 1484, R10: the verdict comes from the listener read after Metro answered, not the turn's read before it.
#[test]
fn ios_metro_bind_is_judged_by_the_listener_read_after_the_answer() {
    let (_repo, receipt) = ios_prepare_with_listeners("*:8791", "127.0.0.1:8791", false);
    assert_eq!(receipt.metro_bind, Some(MetroBind::V4));
    assert!(receipt.to_json().contains("\"metro_bind\": \"127.0.0.1\""));
    assert_eq!(exposure_notice(&receipt), None);

    let (_repo, receipt) = ios_prepare_with_listeners("127.0.0.1:8791", "*:8791", false);
    assert_eq!(receipt.metro_bind, Some(MetroBind::V4Wide));
    assert!(exposure_notice(&receipt).is_some());
}

fn script_volume_sample(mock: &mut MockRunner, slow: bool) {
    let output = if slow {
        r#"{"files":32,"elapsed_ms":2000}"#
    } else {
        r#"{"files":32,"elapsed_ms":1}"#
    };
    mock.expect_run("--internal-volume-sample", CmdOutput::success(output));
}

fn manifest_answered_in(duration_ms: u64) -> CmdOutput {
    CmdOutput {
        duration_ms,
        ..CmdOutput::success("")
    }
}

#[test]
fn a_spent_preparation_budget_does_not_claim_manifest_warmup_was_attempted() {
    let repo = common::temp_repo();
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_ios_prepare_before_request_probe(&mut mock, &repo);
    mock.advance_on = Some(("/status".into(), 2_400_000));
    common::script_ios_metro_cleanup(&mut mock);
    let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));
    assert_eq!(
        receipt.failure.as_ref().unwrap().code,
        FailureCode::ReadyDeadlineExceeded
    );
    assert!(!mock.calls.iter().any(|c| c.label == "metro-manifest"));
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn ios_prepare_warms_metro_until_the_manifest_answers_twice_inside_half_the_dev_client_timeout() {
    let repo = common::temp_repo();
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_ios_prepare_before_manifest(&mut mock, &repo);
    // 7 s fits the dev client's 10 s limit but not the 5 s margin, so it restarts the count.
    let answers = [12_000, 4_000, 7_000, 4_999, 1_000];
    for (index, ms) in answers.into_iter().enumerate() {
        mock.expect_run("expo-platform", manifest_answered_in(ms));
        if index == 0 {
            script_volume_sample(&mut mock, false);
        }
    }
    common::script_devmenu_defaults(&mut mock, CmdOutput::success(""));
    common::script_ios_launch(&mut mock);
    script_ios_readiness(&mut mock);
    mock.expect_run("ls-files", CmdOutput::success(""));
    common::script_xcode(&mut mock);

    let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));

    assert_eq!(
        receipt.result,
        ReceiptResult::Ready,
        "{}",
        receipt.to_json()
    );
    for (attempt, ms) in answers.into_iter().enumerate() {
        assert_eq!(
            receipt.timings_ms[&format!("metro-manifest_attempt_{}", attempt + 1)],
            ms
        );
    }
    let labels: Vec<&str> = mock.calls.iter().map(|c| c.label.as_str()).collect();
    let manifests: Vec<usize> = (0..labels.len())
        .filter(|i| labels[*i] == "metro-manifest")
        .collect();
    assert_eq!(manifests.len(), 5);
    let launch = labels.iter().position(|l| *l == "simctl-launch").unwrap();
    assert!(manifests[4] < launch);
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn ios_prepare_retries_a_manifest_request_timeout_with_the_original_attempt_bound() {
    let repo = common::temp_repo();
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_ios_prepare_before_manifest(&mut mock, &repo);
    mock.expect_run(
        "expo-platform",
        CmdOutput {
            timed_out: true,
            duration_ms: 60_000,
            ..Default::default()
        },
    );
    script_volume_sample(&mut mock, false);
    mock.expect_run("expo-platform", manifest_answered_in(4_999));
    mock.expect_run("expo-platform", manifest_answered_in(4_999));
    common::script_devmenu_defaults(&mut mock, CmdOutput::success(""));
    common::script_ios_launch(&mut mock);
    script_ios_readiness(&mut mock);
    mock.expect_run("ls-files", CmdOutput::success(""));
    common::script_xcode(&mut mock);

    let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));

    assert_eq!(
        receipt.result,
        ReceiptResult::Ready,
        "{}",
        receipt.to_json()
    );
    assert_eq!(receipt.timings_ms["metro-manifest_attempt_1"], 60_000);
    assert_eq!(receipt.timings_ms["metro-manifest_attempt_2"], 4_999);
    assert_eq!(receipt.timings_ms["metro-manifest_attempt_3"], 4_999);
    assert!(receipt.outcomes["metro-manifest_attempt_1"].contains("timed out"));
    let manifests: Vec<_> = mock
        .calls
        .iter()
        .filter(|c| c.label == "metro-manifest")
        .collect();
    assert_eq!(manifests.len(), 3);
    assert!(manifests.iter().all(|c| c.timeout_seconds == 60));
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn ios_prepare_refuses_when_the_manifest_never_answers_twice_inside_half_the_dev_client_timeout() {
    let repo = common::temp_repo();
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_ios_prepare_before_manifest(&mut mock, &repo);
    for (index, ms) in [12_000, 1_000, 12_000].into_iter().enumerate() {
        mock.expect_run("expo-platform", manifest_answered_in(ms));
        if index == 0 {
            script_volume_sample(&mut mock, false);
        }
    }
    common::script_ios_metro_cleanup(&mut mock);
    mock.advance_on = Some(("expo-platform".into(), 150_000));

    let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));

    let failure = receipt.failure.as_ref().expect("slow manifest refuses");
    assert_eq!(failure.code, FailureCode::ManifestNotWarm);
    assert!(
        failure
            .detail
            .starts_with("dev client manifest did not warm within its stage budget"),
        "{failure:?}"
    );
    assert!(failure.detail.contains("attempts=3"), "{failure:?}");
    assert_eq!(receipt.timings_ms["manifest_warmup_elapsed"], 450_000);
    assert_eq!(receipt.outcomes["substage"], "dev_client_manifest");
    for (attempt, ms) in [12_000, 1_000, 12_000].into_iter().enumerate() {
        assert_eq!(
            receipt.timings_ms[&format!("metro-manifest_attempt_{}", attempt + 1)],
            ms
        );
    }
    let count = |label: &str| mock.calls.iter().filter(|c| c.label == label).count();
    assert_eq!(count("metro-manifest"), 3);
    assert_eq!(count("simctl-devmenu-defaults"), 0);
    assert_eq!(count("simctl-launch"), 0);
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn manifest_timeout_records_the_request_handler_cause_without_raw_output() {
    for (watch_output, expected_watch) in [
        (CmdOutput::success(r#"{"watch":"/candidate"}"#), "ready"),
        (
            CmdOutput::failed(127, "private-watchman-output"),
            "unavailable",
        ),
    ] {
        let repo = common::temp_repo();
        let scenario = write_scenario(
            &repo,
            &format!(
                "{}deadlines:\n  manifest_warmup_seconds: 30\n",
                ios_scenario_yaml(8791)
            ),
        );
        let mut mock = MockRunner::new();
        script_ios_prepare_before_request_probe(&mut mock, &repo);
        mock.expect_run(
            "qaren-request-probe",
            CmdOutput {
                timed_out: true,
                duration_ms: 15_000,
                stdout: "private-probe-output".into(),
                ..Default::default()
            },
        );
        script_volume_sample(&mut mock, false);
        mock.expect_run("watch-project", watch_output);
        if expected_watch == "ready" {
            mock.expect_run("watchman", CmdOutput::success(r#"{"clock":"c:1"}"#));
        }
        for _ in 0..2 {
            mock.expect_run(
                "expo-platform",
                CmdOutput {
                    timed_out: true,
                    duration_ms: 15_000,
                    stderr: "private-probe-output".into(),
                    ..Default::default()
                },
            );
        }
        mock.advance_on = Some(("expo-platform".into(), 15_000));
        common::script_ios_metro_cleanup(&mut mock);
        let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));
        let failure = receipt.failure.as_ref().unwrap();
        assert_eq!(failure.code, FailureCode::ManifestNotWarm);
        assert!(failure.code.is_refusal());
        assert!(failure
            .next_action
            .contains("Metro answered /status but not its request handler within 15 s"));
        assert!(failure.next_action.contains("re-run once"));
        assert!(receipt.outcomes["manifest_warmup"].contains("timeouts=2"));
        assert!(receipt.outcomes["manifest_warmup"].contains("request_probe_timed_out=true"));
        assert!(!receipt.to_json().contains("private-probe-output"));
        assert!(!receipt.to_json().contains("private-watchman-output"));
        assert_eq!(receipt.outcomes["watchman_volume_probe"], expected_watch);
        let limits: Vec<_> = mock
            .calls
            .iter()
            .filter(|c| c.label == "metro-manifest")
            .map(|c| c.timeout_seconds)
            .collect();
        assert_eq!(limits, [30, 15]);
        assert!(!mock.calls.iter().any(|c| c.label == "simctl-launch"));
        assert_eq!(mock.remaining(), 0);
    }
}

// The built app embeds the fingerprint policy; with `resolved`, the dev server reports serving the pin.
fn embed_fingerprint_policy(mock: &mut MockRunner, runs_root: std::path::PathBuf, resolved: bool) {
    use qaren::expo_updates::RESOLVED_MARKER;
    mock.observe = Some(Box::new(move |spec| {
        for run in std::fs::read_dir(&runs_root)
            .into_iter()
            .flatten()
            .flatten()
        {
            // Before verification hashes the freshly built app.
            let app = run.path().join("ios-build/testapp.app");
            if app.is_dir() && !app.join("Expo.plist").exists() {
                std::fs::write(app.join("Expo.plist"), "plist").unwrap();
                std::fs::create_dir_all(app.join("EXUpdates.bundle")).unwrap();
                std::fs::write(app.join("EXUpdates.bundle/fingerprint"), "secret-hash").unwrap();
            }
            if resolved && spec.label == "metro-manifest" && run.path().join("run.json").is_file() {
                std::fs::write(run.path().join(RESOLVED_MARKER), "6001 ios\n").unwrap();
            }
        }
    }));
}

#[test]
fn a_slow_manifest_for_an_unpinned_fingerprint_app_names_the_policy_and_a_served_pin_does_not() {
    use qaren::expo_updates::{EmbeddedPolicy, PinState, PIN_FILE};
    for resolved in [false, true] {
        let repo = common::temp_repo();
        let scenario = write_scenario(
            &repo,
            &format!(
                "{}deadlines:\n  manifest_warmup_seconds: 30\n",
                ios_scenario_yaml(8791)
            ),
        );
        let mut mock = MockRunner::new();
        embed_fingerprint_policy(
            &mut mock,
            scenario.parent().unwrap().to_path_buf(),
            resolved,
        );
        script_ios_prepare_before_request_probe_reading(&mut mock, &repo, |m| {
            m.expect_run(
                "plutil -convert json",
                CmdOutput::success(r#"{"EXUpdatesRuntimeVersion":"file:fingerprint"}"#),
            );
        });
        mock.expect_run("qaren-request-probe", CmdOutput::success(""));
        let slow = CmdOutput {
            timed_out: true,
            duration_ms: 15_000,
            ..Default::default()
        };
        mock.expect_run("expo-platform", slow.clone());
        script_volume_sample(&mut mock, false);
        mock.expect_run("expo-platform", slow);
        mock.advance_on = Some(("expo-platform".into(), 15_000));
        common::script_ios_metro_cleanup(&mut mock);
        let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));
        let failure = receipt.failure.as_ref().unwrap();
        assert_eq!(failure.code, FailureCode::ManifestNotWarm);
        let named = failure
            .detail
            .to_string()
            .contains("runtimeVersion policy is fingerprint");
        assert_eq!(named, !resolved);
        assert_eq!(
            failure
                .next_action
                .to_string()
                .contains("runtime_version.pin=written"),
            !resolved
        );
        assert!(failure.next_action.contains("re-run once"));
        let runtime = receipt.runtime_version.as_ref().unwrap();
        assert_eq!(runtime.embedded_policy, EmbeddedPolicy::Fingerprint);
        assert_eq!(runtime.source, "artifact");
        assert_eq!(
            runtime.pin,
            if resolved {
                PinState::Resolved
            } else {
                PinState::Written
            }
        );
        assert_eq!(
            runtime.value_sha256_prefix.as_deref(),
            Some(&qaren::candidate::sha256_hex(b"secret-hash")[..8])
        );
        assert!(!receipt.to_json().contains("secret-hash"));
        let pin: serde_json::Value = serde_json::from_slice(
            &std::fs::read(
                RunRecord::run_dir(scenario.parent().unwrap(), &receipt.run_id).join(PIN_FILE),
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(
            pin,
            serde_json::json!({"platform": "ios", "value": "secret-hash"})
        );
        // The dev server was started with the run's preload.
        let metro = mock.calls.iter().find(|c| c.label == "expo-start").unwrap();
        assert!(metro
            .env
            .iter()
            .any(|(k, v)| k == "NODE_OPTIONS" && v.contains("runtime-version-pin.cjs")));
        assert_eq!(mock.remaining(), 0);
    }
}

#[test]
fn a_confirmed_watchman_volume_stall_refuses_without_looping_or_launching() {
    for (watch_output, expected_watch) in [
        (
            CmdOutput {
                timed_out: true,
                duration_ms: 5_000,
                stderr: "private-watchman-output".into(),
                ..Default::default()
            },
            "timed_out",
        ),
        (
            CmdOutput::success(r#"{"error":"private-watchman-output"}"#),
            "rejected",
        ),
    ] {
        let repo = common::temp_repo();
        let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
        let mut mock = MockRunner::new();
        script_ios_prepare_before_request_probe(&mut mock, &repo);
        mock.expect_run(
            "qaren-request-probe",
            CmdOutput {
                timed_out: true,
                duration_ms: 15_000,
                ..Default::default()
            },
        );
        script_volume_sample(&mut mock, false);
        mock.expect_run("watch-project", watch_output);
        mock.advance_on = Some(("watch-project".into(), 5_000));
        common::script_ios_metro_cleanup(&mut mock);
        let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));
        let failure = receipt.failure.as_ref().unwrap();
        assert_eq!(failure.code, FailureCode::ManifestNotWarm);
        assert_eq!(receipt.result, ReceiptResult::Refused);
        assert!(failure
            .next_action
            .contains("watchman cannot watch this volume"));
        assert!(failure.next_action.contains("fseventsd"));
        assert!(failure.next_action.contains("Privacy & Security"));
        assert!(failure.next_action.contains("qaren cleanup"));
        assert_eq!(receipt.outcomes["watchman_volume_probe"], expected_watch);
        assert!(receipt.outcomes["manifest_warmup"]
            .contains(&format!("watchman_volume_probe={expected_watch}")));
        assert!(!receipt.to_json().contains("private-watchman-output"));
        assert!(!mock
            .calls
            .iter()
            .any(|c| matches!(c.label.as_str(), "metro-manifest" | "simctl-launch")));
        assert_eq!(mock.remaining(), 0);
    }
}

fn script_watchman_sync_probe(mock: &mut MockRunner, repo: &std::path::Path) {
    script_ios_prepare_before_request_probe(mock, repo);
    mock.expect_run(
        "qaren-request-probe",
        CmdOutput {
            timed_out: true,
            duration_ms: 15_000,
            ..Default::default()
        },
    );
    script_volume_sample(mock, false);
    mock.expect_run(
        "watch-project",
        CmdOutput::success(r#"{"watch":"/resolved-private-root"}"#),
    );
}

#[test]
fn watchman_cookie_stall_and_sync_rejection_refuse_before_manifest_or_launch() {
    for (error, outcome, code) in [
        ("/private-watchman-output: timed out waiting for cookie file to be observed by watcher within 4000 milliseconds", "stalled", FailureCode::WatchmanVolumeStalled),
        ("private-watchman-output", "rejected", FailureCode::ManifestNotWarm),
    ] {
        let repo = common::temp_repo();
        let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
        let mut mock = MockRunner::new();
        script_watchman_sync_probe(&mut mock, &repo);
        mock.expect_run("watchman", CmdOutput { duration_ms: 4000, ..CmdOutput::success(&serde_json::json!({"error":error}).to_string()) });
        common::script_ios_metro_cleanup(&mut mock);
        let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));
        let failure = receipt.failure.as_ref().unwrap();
        assert_eq!(failure.code, code);
        assert_eq!(failure.phase, "build");
        assert!(failure.code.is_refusal());
        assert_eq!(receipt.result, ReceiptResult::Refused);
        assert_eq!(receipt.outcomes["watchman_volume_probe"], outcome);
        assert!(receipt.outcomes["manifest_warmup"].contains(&format!("watchman_volume_probe={outcome}")));
        assert_eq!(receipt.timings_ms["watchman-clock-sync_attempt_1"], 4000);
        assert_eq!(receipt.outcomes["watchman-clock-sync_attempt_1"], "ok=true; timed out=false; timeout_seconds=5");
        assert!(!failure.detail.contains("watch-project"));
        assert!(failure.detail.contains("sync"));
        assert!(failure.next_action.contains("fseventsd"));
        assert!(failure.next_action.contains("qaren cleanup"));
        if outcome == "stalled" {
            assert!(failure.detail.contains("the file watcher is stalled or still crawling the root"));
            assert!(failure.next_action.contains("sync cookie"));
            assert!(receipt.to_json().contains("WATCHMAN_VOLUME_STALLED"));
        }
        assert!(!receipt.to_json().contains("private-watchman-output"));
        assert!(!receipt.to_json().contains("resolved-private-root"));
        assert!(!mock.calls.iter().any(|c| matches!(c.label.as_str(), "metro-manifest" | "simctl-launch")));
        assert!(mock.private_inputs.iter().any(|input| serde_json::from_slice::<serde_json::Value>(input).ok() == Some(serde_json::json!(["clock", "/resolved-private-root", {"sync_timeout":4000}]))));
        assert_eq!(mock.remaining(), 0);
    }
}

#[test]
fn unavailable_sync_preserves_the_manifest_exhaustion_reason() {
    for sync in [
        CmdOutput {
            timed_out: true,
            duration_ms: 5000,
            ..Default::default()
        },
        CmdOutput::success("private-invalid-sync-output"),
    ] {
        let repo = common::temp_repo();
        let scenario = write_scenario(
            &repo,
            &format!(
                "{}deadlines:\n  manifest_warmup_seconds: 30\n",
                ios_scenario_yaml(8791)
            ),
        );
        let mut mock = MockRunner::new();
        script_watchman_sync_probe(&mut mock, &repo);
        mock.expect_run("watchman", sync);
        for _ in 0..2 {
            mock.expect_run(
                "expo-platform",
                CmdOutput {
                    timed_out: true,
                    duration_ms: 15_000,
                    ..Default::default()
                },
            );
        }
        mock.advance_on = Some(("expo-platform".into(), 15_000));
        common::script_ios_metro_cleanup(&mut mock);
        let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));
        let failure = receipt.failure.as_ref().unwrap();
        assert_eq!(failure.code, FailureCode::ManifestNotWarm);
        assert_eq!(receipt.result, ReceiptResult::Refused);
        assert!(failure
            .detail
            .starts_with("dev client manifest did not warm within its stage budget"));
        assert!(!failure.detail.contains("watch-project"));
        assert_eq!(receipt.outcomes["watchman_volume_probe"], "unavailable");
        assert!(receipt.outcomes["manifest_warmup"].contains("watchman_volume_probe=unavailable"));
        assert_eq!(
            mock.calls
                .iter()
                .filter(|c| c.label == "metro-manifest")
                .count(),
            2
        );
        assert!(!receipt.to_json().contains("private-invalid-sync-output"));
        assert_eq!(mock.remaining(), 0);
    }
}

#[test]
fn ready_or_unavailable_cookie_sync_continues_the_existing_warm_path() {
    for (sync, outcome) in [
        (CmdOutput::success(r#"{"clock":"c:1"}"#), "ready"),
        (
            CmdOutput {
                timed_out: true,
                duration_ms: 5000,
                ..Default::default()
            },
            "unavailable",
        ),
    ] {
        let repo = common::temp_repo();
        let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
        let mut mock = MockRunner::new();
        script_watchman_sync_probe(&mut mock, &repo);
        mock.expect_run("watchman", sync);
        mock.expect_run("expo-platform", manifest_answered_in(4999));
        mock.expect_run("expo-platform", manifest_answered_in(4999));
        common::script_devmenu_defaults(&mut mock, CmdOutput::success(""));
        common::script_ios_launch(&mut mock);
        script_ios_readiness(&mut mock);
        mock.expect_run("ls-files", CmdOutput::success(""));
        common::script_xcode(&mut mock);
        let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));
        assert_eq!(
            receipt.result,
            ReceiptResult::Ready,
            "{}",
            receipt.to_json()
        );
        assert_eq!(receipt.outcomes["watchman_volume_probe"], outcome);
        let labels: Vec<_> = mock.calls.iter().map(|c| c.label.as_str()).collect();
        assert!(
            labels
                .iter()
                .position(|l| *l == "watchman-clock-sync")
                .unwrap()
                < labels.iter().position(|l| *l == "metro-manifest").unwrap()
        );
        assert_eq!(mock.remaining(), 0);
    }
}

#[test]
fn cookie_sync_requires_five_seconds_left_on_the_original_warm_clock() {
    for remaining in [4999, 5000] {
        let repo = common::temp_repo();
        let scenario = write_scenario(
            &repo,
            &format!(
                "{}deadlines:\n  manifest_warmup_seconds: 30\n",
                ios_scenario_yaml(8791)
            ),
        );
        let mut mock = MockRunner::new();
        script_watchman_sync_probe(&mut mock, &repo);
        mock.advance_on = Some(("watch-project".into(), 30_000 - remaining));
        if remaining == 5000 {
            mock.expect_run("watchman", CmdOutput::success(r#"{"clock":"c:1"}"#));
        }
        mock.expect_run(
            "expo-platform",
            CmdOutput::failed(1, "private-manifest-error"),
        );
        common::script_ios_metro_cleanup(&mut mock);
        let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));
        assert_eq!(
            receipt.failure.as_ref().unwrap().code,
            FailureCode::BuildFailed
        );
        let syncs: Vec<_> = mock
            .calls
            .iter()
            .filter(|c| c.label == "watchman-clock-sync")
            .collect();
        assert_eq!(syncs.len(), usize::from(remaining == 5000));
        if remaining == 5000 {
            assert_eq!(syncs[0].timeout_seconds, 5);
        }
        assert_eq!(
            mock.calls
                .iter()
                .find(|c| c.label == "metro-manifest")
                .unwrap()
                .timeout_seconds,
            remaining / 1000
        );
        assert_eq!(mock.remaining(), 0);
    }
}

#[test]
fn cancellation_after_watch_project_or_during_sync_preempts_all_manifest_requests() {
    for after in [
        "watch-project",
        "watchman --no-spawn --no-local --output-encoding=json -j",
    ] {
        let repo = common::temp_repo();
        let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
        let mut mock = MockRunner::new();
        script_watchman_sync_probe(&mut mock, &repo);
        if after != "watch-project" {
            mock.expect_run("watchman", CmdOutput::success(r#"{"clock":"c:1"}"#));
        }
        mock.cancel_after = Some((after.into(), "received SIGTERM".into()));
        common::script_ios_metro_cleanup(&mut mock);
        let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));
        assert_eq!(
            receipt.failure.as_ref().unwrap().code,
            FailureCode::RunCancelled
        );
        assert!(!mock
            .calls
            .iter()
            .any(|c| matches!(c.label.as_str(), "metro-manifest" | "simctl-launch")));
        assert_eq!(
            mock.calls
                .iter()
                .filter(|c| c.label == "watchman-clock-sync")
                .count(),
            usize::from(after != "watch-project")
        );
        assert_eq!(mock.remaining(), 0);
    }
}

#[test]
fn manifest_attempt_cap_stops_probes_even_when_the_clock_does_not_advance() {
    let repo = common::temp_repo();
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_ios_prepare_before_manifest(&mut mock, &repo);
    for _ in 0..64 {
        mock.expect_run(
            "expo-platform",
            CmdOutput {
                timed_out: true,
                ..Default::default()
            },
        );
    }
    common::script_ios_metro_cleanup(&mut mock);
    let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));
    assert_eq!(
        receipt.failure.as_ref().unwrap().code,
        FailureCode::ManifestNotWarm
    );
    assert!(receipt.outcomes["manifest_warmup"].contains("attempts=64"));
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn mixed_slow_answers_with_a_thirty_second_median_explain_an_online_account_lookup() {
    let repo = common::temp_repo();
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    mock.environment.insert("EXPO_OFFLINE".into(), "0".into());
    script_ios_prepare_before_manifest(&mut mock, &repo);
    for index in 0..14 {
        mock.expect_run(
            "expo-platform",
            manifest_answered_in([27_000, 30_000, 42_000][index % 3]),
        );
        if index == 0 {
            script_volume_sample(&mut mock, true);
        }
    }
    mock.advance_on = Some(("expo-platform".into(), 30_000));
    common::script_ios_metro_cleanup(&mut mock);
    let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.code, FailureCode::ManifestNotWarm);
    assert!(failure.detail.contains("median_answer_ms=30000"));
    assert!(failure.next_action.contains("external service"));
    assert!(failure.next_action.contains("unset EXPO_OFFLINE"));
    assert!(failure
        .next_action
        .contains("move the project to a faster or internal disk"));
    assert!(receipt.outcomes["candidate_volume_speed"].contains("sample_files=32"));
    assert_eq!(receipt.timings_ms["manifest_warmup_elapsed"], 420_000);
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn ios_manifest_error_after_a_slow_answer_stays_a_build_failure() {
    let repo = common::temp_repo();
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_ios_prepare_before_manifest(&mut mock, &repo);
    mock.expect_run("expo-platform", manifest_answered_in(12_000));
    script_volume_sample(&mut mock, false);
    mock.expect_run("expo-platform", CmdOutput::failed(22, "HTTP 500"));
    common::script_ios_metro_cleanup(&mut mock);

    let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));

    assert_eq!(
        receipt.failure.as_ref().unwrap().code,
        FailureCode::BuildFailed,
        "{}",
        receipt.to_json()
    );
    let count = |label: &str| mock.calls.iter().filter(|c| c.label == label).count();
    assert_eq!(count("metro-manifest"), 2);
    assert_eq!(count("simctl-devmenu-defaults"), 0);
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn ios_prepare_cancellation_preempts_a_slow_manifest_retry() {
    let repo = common::temp_repo();
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_ios_prepare_before_manifest(&mut mock, &repo);
    mock.expect_run("expo-platform", manifest_answered_in(12_000));
    common::script_ios_metro_cleanup(&mut mock);
    mock.cancel_after = Some(("expo-platform".into(), "received SIGTERM".into()));

    let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));

    assert_eq!(
        receipt.failure.as_ref().unwrap().code,
        FailureCode::RunCancelled
    );
    assert_eq!(receipt.timings_ms["metro-manifest_attempt_1"], 12_000);
    assert_eq!(receipt.outcomes["substage"], "dev_client_manifest");
    assert_eq!(
        mock.calls
            .iter()
            .filter(|c| c.label == "metro-manifest")
            .count(),
        1
    );
    assert_eq!(mock.remaining(), 0);
}

fn script_ios_prepare_before_install(mock: &mut MockRunner, repo: &std::path::Path) {
    script_ios_prepare_reading_artifact(mock, repo, |_| {});
}

// `read_artifact` scripts the runtime-version read between artifact verification and Metro's spawn.
fn script_ios_prepare_reading_artifact(
    mock: &mut MockRunner,
    repo: &std::path::Path,
    read_artifact: impl FnOnce(&mut MockRunner),
) {
    script_ios_prepare_reading_artifact_with_options(
        mock,
        repo,
        read_artifact,
        CmdOutput::success("undefined\n"),
    );
}

fn script_ios_prepare_reading_artifact_with_options(
    mock: &mut MockRunner,
    repo: &std::path::Path,
    read_artifact: impl FnOnce(&mut MockRunner),
    options: CmdOutput,
) {
    script_validation(mock, repo, IOS_TOOLS);
    mock.expect_run("lsof", free_port());
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 15:59:00 2026\n"));
    mock.expect_run("ps", CmdOutput::success("qaren prepare\n"));
    common::script_ios_deps(mock);
    script_ios_build_until_metro(mock, "expo run:ios", read_artifact);
    common::script_ios_metro_spawn_with_options(mock, options);
}

// From the build plan through the runtime-version read, after which Metro starts.
fn script_ios_build_until_metro(
    mock: &mut MockRunner,
    command: &str,
    read_artifact: impl FnOnce(&mut MockRunner),
) {
    mock.expect_run("ls-files", CmdOutput::success(""));
    common::script_xcode(mock);
    mock.expect_run("simctl create", CmdOutput::success(&format!("{UDID}\n")));
    mock.expect_run("simctl bootstatus", CmdOutput::success("finished"));
    common::script_finite_ios_build_only(mock, command);
    script_ios_prepublish(mock, "", |m| {
        m.expect_run("ls-files", CmdOutput::success(""));
        common::script_xcode(m);
    });
    common::script_ios_app_verification(mock);
    read_artifact(mock);
}

// The provenance and fingerprint checks that run under the build lock before cache publication.
fn script_ios_prepublish(
    mock: &mut MockRunner,
    porcelain: &str,
    fingerprint: impl FnOnce(&mut MockRunner),
) {
    mock.expect_run("git", CmdOutput::success(&format!("{}\n", "b".repeat(40))));
    mock.expect_run("git", CmdOutput::success(porcelain));
    fingerprint(mock);
}

#[test]
fn ios_prepare_retries_timeouts_until_the_shared_budget_is_spent() {
    for label in ["simctl-launch", "simctl-devmenu-defaults"] {
        let repo = common::temp_repo();
        let scenario = write_scenario(
            &repo,
            &format!(
                "{}deadlines:\n  build_seconds: 150\n",
                ios_scenario_yaml(8791)
            ),
        );
        let mut mock = MockRunner::new();
        script_ios_prepare_before_devmenu(&mut mock, &repo);
        if label == "simctl-launch" {
            common::script_devmenu_defaults(&mut mock, CmdOutput::success(""));
            for _ in 0..3 {
                mock.expect_run("launchctl list", CmdOutput::success(""));
            }
        }
        let durations: Vec<u64> = if label == "simctl-launch" {
            vec![60_000, 60_000, 10_000]
        } else {
            vec![
                20_000, 20_000, 20_000, 20_000, 20_000, 20_000, 20_000, 10_000,
            ]
        };
        mock.timeouts = durations.iter().map(|ms| (label.into(), *ms)).collect();
        if label == "simctl-launch" {
            mock.timeouts
                .push_front(("simctl-devmenu-defaults".into(), 20_000));
        }
        common::script_ios_metro_cleanup(&mut mock);

        let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));

        assert_eq!(
            receipt.result,
            ReceiptResult::Refused,
            "{}",
            receipt.to_json()
        );
        assert_eq!(
            receipt.failure.as_ref().unwrap().code,
            FailureCode::CoreRefused
        );
        assert_eq!(receipt.outcomes["launch_ready_budget"], "spent");
        let substage = if label == "simctl-launch" {
            "app_launch"
        } else {
            "dev_menu_defaults"
        };
        assert_eq!(receipt.outcomes["substage"], substage);
        for (index, duration) in durations.iter().enumerate() {
            let key = format!("{label}_attempt_{}", index + 1);
            assert_eq!(receipt.timings_ms[&key], *duration);
            assert!(receipt.outcomes[&key].contains("timed out"));
        }
        let attempts: Vec<_> = mock
            .calls
            .iter()
            .filter(|spec| spec.label == label)
            .collect();
        assert_eq!(attempts.len(), durations.len());
        assert_eq!(
            attempts.last().unwrap().timeout_seconds * 1000,
            *durations.last().unwrap()
        );
        assert!(mock.timeouts.is_empty());
        assert_eq!(mock.remaining(), 0);
        let count = |want: &str| mock.calls.iter().filter(|c| c.label == want).count();
        assert_eq!(count("simctl-app-container"), 0, "readiness never ran");
        let receipts = if label == "simctl-launch" { 3 } else { 0 };
        assert_eq!(count("simctl-launchctl"), receipts);
    }
}

#[test]
fn ios_prepare_cancellation_preempts_a_timeout_retry() {
    for label in ["simctl-launch", "simctl-devmenu-defaults"] {
        let repo = common::temp_repo();
        let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
        let mut mock = MockRunner::new();
        script_ios_prepare_before_devmenu(&mut mock, &repo);
        if label == "simctl-launch" {
            common::script_devmenu_defaults(&mut mock, CmdOutput::success(""));
        }
        let hint = if label == "simctl-launch" {
            "simctl launch"
        } else {
            "defaults write"
        };
        mock.cancel_after = Some((hint.into(), "received SIGTERM".into()));
        mock.timeouts = [(label.into(), 20_000)].into();
        common::script_ios_metro_cleanup(&mut mock);

        let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));

        assert_eq!(
            receipt.failure.as_ref().unwrap().code,
            FailureCode::RunCancelled
        );
        assert_eq!(receipt.timings_ms[&format!("{label}_attempt_1")], 20_000);
        assert_eq!(
            mock.calls.iter().filter(|spec| spec.label == label).count(),
            1
        );
        assert_eq!(mock.remaining(), 0);
    }
}

#[test]
fn ios_prepare_writes_dev_menu_defaults_on_the_app_domain_before_launch() {
    let repo = common::temp_repo();
    let scenario_path = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_ios_prepare(&mut mock, &repo, CmdOutput::success(""));
    let receipt = prepare(&mut mock, &prepare_args(&scenario_path, false, None));
    assert_eq!(receipt.result, ReceiptResult::Ready);
    let labels: Vec<&str> = mock.calls.iter().map(|c| c.label.as_str()).collect();
    let launch = labels.iter().position(|l| *l == "simctl-launch").unwrap();
    let writes: Vec<_> = mock
        .calls
        .iter()
        .enumerate()
        .filter(|(_, c)| c.label == "simctl-devmenu-defaults")
        .collect();
    assert_eq!(writes.len(), 3);
    assert!(writes.iter().all(|(i, _)| *i < launch));
    let expected = [
        ("EXDevMenuShowFloatingActionButton", "NO"),
        ("EXDevMenuShowsAtLaunch", "NO"),
        ("EXDevMenuIsOnboardingFinished", "YES"),
    ];
    for ((_, call), (key, value)) in writes.iter().zip(expected) {
        assert_eq!(
            call.args,
            vec![
                "simctl",
                "spawn",
                UDID,
                "defaults",
                "write",
                "com.rndevagent.testapp",
                key,
                "-bool",
                value
            ]
        );
    }
    assert!(!receipt.outcomes.contains_key("dev_menu_defaults"));
}

#[test]
fn ios_prepare_continues_with_a_note_when_dev_menu_defaults_fail() {
    let repo = common::temp_repo();
    let scenario_path = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_ios_prepare(&mut mock, &repo, CmdOutput::failed(1, "defaults failed"));
    let receipt = prepare(&mut mock, &prepare_args(&scenario_path, false, None));
    assert_eq!(receipt.result, ReceiptResult::Ready);
    assert!(mock.calls.iter().any(|c| c.label == "simctl-launch"));
    assert_eq!(
        receipt
            .outcomes
            .get("dev_menu_defaults")
            .map(String::as_str),
        Some("unconfirmed")
    );
}

fn script_ios_prepare(mock: &mut MockRunner, repo: &std::path::Path, defaults: CmdOutput) {
    script_ios_prepare_install(mock, repo, defaults, |m| {
        m.expect_run(
            "simctl list devices -j",
            CmdOutput::success(&common::sim_inventory(common::CREATED_UDID, "Booted")),
        );
        m.expect_run("simctl install", CmdOutput::success(""))
    });
}

fn script_ios_prepare_install(
    mock: &mut MockRunner,
    repo: &std::path::Path,
    defaults: CmdOutput,
    install: impl FnOnce(&mut qaren::exec::MockRunner),
) {
    let empty = |m: &mut MockRunner| {
        m.expect_run("ls-files", CmdOutput::success(""));
        common::script_xcode(m);
    };
    script_ios_prepare_fingerprints(
        mock,
        repo,
        defaults,
        empty,
        empty,
        empty,
        install,
        common::script_ios_launch,
    );
}

fn script_ios_prepare_launch(
    mock: &mut MockRunner,
    repo: &std::path::Path,
    launch: impl FnOnce(&mut qaren::exec::MockRunner),
) {
    let empty = |m: &mut MockRunner| {
        m.expect_run("ls-files", CmdOutput::success(""));
        common::script_xcode(m);
    };
    script_ios_prepare_fingerprints(
        mock,
        repo,
        CmdOutput::success(""),
        empty,
        empty,
        empty,
        |m| common::script_proven_install(m, CmdOutput::success("")),
        launch,
    );
}

#[allow(clippy::too_many_arguments)]
fn script_ios_prepare_fingerprints(
    mock: &mut MockRunner,
    repo: &std::path::Path,
    defaults: CmdOutput,
    plan: impl FnOnce(&mut MockRunner),
    prepublish: impl FnOnce(&mut MockRunner),
    recheck: impl FnOnce(&mut MockRunner),
    install: impl FnOnce(&mut qaren::exec::MockRunner),
    launch: impl FnOnce(&mut qaren::exec::MockRunner),
) {
    script_validation(mock, repo, IOS_TOOLS);
    mock.expect_run("lsof", free_port());
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 15:59:00 2026\n")); // self lstart
    mock.expect_run("ps", CmdOutput::success("qaren prepare\n")); // self command
    common::script_ios_deps(mock);
    plan(mock);
    mock.expect_run("simctl create", CmdOutput::success(&format!("{UDID}\n")));
    mock.expect_run(
        "simctl bootstatus",
        CmdOutput::success("Boot status: finished\n"),
    );
    common::script_finite_ios_build_only(mock, "expo run:ios");
    script_ios_prepublish(mock, "", prepublish);
    common::script_ios_after_publish(mock, defaults, install, launch);
    script_ios_readiness(mock);
    recheck(mock);
}

fn script_ios_readiness(mock: &mut MockRunner) {
    script_ios_readiness_of(mock, LSTART, "6001", "6000");
}

fn script_ios_readiness_of(mock: &mut MockRunner, started: &str, owner: &str, pgid: &str) {
    mock.expect_run("ps", CmdOutput::success(&format!("{started}\n"))); // liveness probe
    mock.expect_run("ps", CmdOutput::success("S\n")); // not a zombie
    mock.expect_run("lsof", CmdOutput::success(&format!("{owner}\n")));
    mock.expect_run("ps", CmdOutput::success(&format!("{pgid}\n"))); // port owner pgid
    mock.expect_run("curl", CmdOutput::success("packager-status:running"));
    mock.expect_run(
        "simctl get_app_container",
        CmdOutput::success("/containers/app\n"),
    );
    mock.expect_run(
        "simctl spawn",
        CmdOutput::success("512\t0\tUIKitApplication:com.rndevagent.testapp[abc]"),
    );
    mock.expect_run("simctl spawn", CmdOutput::success(common::APP_RUNNING));
    // Provenance recheck immediately before ready.
    script_clean_recheck(mock);
}

// The candidate comparison of a checkout that did not move: the same commit, still clean.
fn script_clean_recheck(mock: &mut MockRunner) {
    mock.expect_run("git", CmdOutput::success(&format!("{}\n", "b".repeat(40))));
    mock.expect_run("git", CmdOutput::success(""));
}

#[test]
fn expo_hash_drift_between_plan_and_readiness_fails_as_candidate_drift() {
    const XCODE: &str = "Xcode 27.0\nBuild version 27A266a\n";
    let repo = common::temp_repo();
    std::fs::write(
        repo.join("test-app/app.config.ts"),
        "export default () => ({});\n",
    )
    .unwrap();
    let scenario_path = write_scenario(&repo, &ios_scenario_yaml(8791));
    let fingerprint = |hash: &'static str| {
        move |m: &mut MockRunner| {
            m.expect_run("ls-files", CmdOutput::success("test-app/app.config.ts\0"));
            common::script_expo_fingerprint(m, hash, XCODE);
        }
    };
    let mut mock = MockRunner::new();
    script_ios_prepare_fingerprints(
        &mut mock,
        &repo,
        CmdOutput::success(""),
        fingerprint("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"),
        fingerprint("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"),
        |m| {
            fingerprint("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb")(m);
            script_clean_recheck(m);
        },
        |m| common::script_proven_install(m, CmdOutput::success("")),
        common::script_ios_launch,
    );
    common::script_ios_metro_cleanup(&mut mock);
    let receipt = prepare(&mut mock, &prepare_args(&scenario_path, false, None));
    assert_eq!(mock.remaining(), 0);
    let failure = receipt.failure.expect("drift must fail prepare");
    assert_eq!(failure.code, FailureCode::CandidateDrifted, "{failure:?}");
    assert!(failure
        .detail
        .contains("native inputs changed during preparation"));
}

#[test]
fn expo_hash_drift_before_publication_never_publishes_or_installs() {
    const XCODE: &str = "Xcode 27.0\nBuild version 27A266a\n";
    let repo = common::temp_repo();
    std::fs::write(
        repo.join("test-app/app.config.ts"),
        "export default () => ({});\n",
    )
    .unwrap();
    let scenario_path = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_validation(&mut mock, &repo, IOS_TOOLS);
    mock.expect_run("lsof", free_port());
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 15:59:00 2026\n"));
    mock.expect_run("ps", CmdOutput::success("qaren prepare\n"));
    common::script_ios_deps(&mut mock);
    mock.expect_run("ls-files", CmdOutput::success("test-app/app.config.ts\0"));
    common::script_expo_fingerprint(&mut mock, &"a".repeat(40), XCODE);
    mock.expect_run("simctl create", CmdOutput::success(&format!("{UDID}\n")));
    mock.expect_run(
        "simctl bootstatus",
        CmdOutput::success("Boot status: finished\n"),
    );
    common::script_finite_ios_build_only(&mut mock, "expo run:ios");
    script_ios_prepublish(&mut mock, "", |m| {
        m.expect_run("ls-files", CmdOutput::success("test-app/app.config.ts\0"));
        common::script_expo_fingerprint(m, &"b".repeat(40), XCODE);
        script_clean_recheck(m);
    });

    let receipt = prepare(&mut mock, &prepare_args(&scenario_path, false, None));

    assert_eq!(mock.remaining(), 0);
    let failure = receipt.failure.expect("drift must fail prepare");
    assert_eq!(failure.code, FailureCode::CandidateDrifted, "{failure:?}");
    assert!(!labels(&mock)
        .iter()
        .any(|l| matches!(l.as_str(), "simctl-install" | "expo-start")));
    // Nothing reached the machine store or the worktree's native state.
    assert!(!matches!(
        qaren::buildplan::load_state(&repo, "ios", "com.rndevagent.testapp"),
        qaren::buildplan::StateStatus::Loaded(_)
    ));
    let store = scenario_path.parent().unwrap().join(".native-store");
    assert!(walk_files(&store).is_empty(), "{:?}", walk_files(&store));
}

fn walk_files(root: &std::path::Path) -> Vec<std::path::PathBuf> {
    let Ok(entries) = std::fs::read_dir(root) else {
        return Vec::new();
    };
    entries
        .flatten()
        .flat_map(|entry| {
            let path = entry.path();
            if path.is_dir() {
                walk_files(&path)
            } else {
                vec![path]
            }
        })
        .collect()
}

fn assert_ios_ready(mock: &MockRunner, repo: &std::path::Path, receipt: qaren::receipt::Receipt) {
    assert_eq!(
        receipt.result,
        ReceiptResult::Ready,
        "failure: {:?}",
        receipt.failure
    );
    assert_eq!(mock.remaining(), 0);
    assert!(receipt.run_id.starts_with("ios-simulator-"));
    let device = receipt.device.unwrap();
    assert_eq!(device.ios_udid.as_deref(), Some(UDID));
    assert_eq!(
        device.ios_name.as_deref(),
        Some(format!("qaren-{}", receipt.run_id).as_str())
    );
    let metro = receipt.metro.unwrap();
    assert_eq!(metro.port, 8791);
    assert_eq!(metro.endpoint, "http://127.0.0.1:8791");
    assert_eq!(metro.pid, Some(6000));
    let candidate = receipt.candidate.unwrap();
    assert_eq!(candidate.git_sha, "b".repeat(40));
    assert!(!candidate.git_dirty);
    assert!(candidate.lockfile_sha256.is_some());
    assert!(receipt.timings_ms.contains_key("total"));
    assert_eq!(receipt.commands_executed, mock.calls.len() as u64);

    let record = RunRecord::load(&repo, &receipt.run_id).unwrap();
    assert_eq!(record.phase, Phase::Ready);
    let sim = record.resources.ios_simulator.as_ref().unwrap();
    assert_eq!(sim.udid, UDID);
    assert_eq!(sim.name, format!("qaren-{}", receipt.run_id));
    let metro = record.resources.metro.as_ref().unwrap();
    assert_eq!(metro.spawned.pgid, 6000);
    assert_eq!(metro.identity.as_ref().unwrap().started_at, LSTART);

    // Only installation and launch target the owned simulator; compilation is generic.
    let create = mock
        .calls
        .iter()
        .find(|c| c.label == "simctl-create")
        .unwrap();
    assert_eq!(create.args[2], format!("qaren-{}", receipt.run_id));
    let build = mock
        .calls
        .iter()
        .find(|c| c.label == "expo-run-ios")
        .unwrap();
    let device_pos = build.args.iter().position(|a| a == "--device").unwrap();
    assert_eq!(build.args[device_pos + 1], "generic");
    assert!(build.args.contains(&"--no-bundler".into()));
    assert!(!build.args.contains(&"--port".into()));
    let install = mock
        .calls
        .iter()
        .find(|c| c.label == "simctl-install")
        .unwrap();
    assert_eq!(install.args[2], UDID);
    assert!(install.args[3].contains(&receipt.run_id));
    let launch = mock
        .calls
        .iter()
        .find(|c| c.label == "simctl-launch")
        .unwrap();
    assert_eq!(
        launch.args,
        vec![
            "simctl",
            "launch",
            "--terminate-running-process",
            UDID,
            "com.rndevagent.testapp",
            "--initialUrl",
            "http://127.0.0.1:8791/?disableOnboarding=1"
        ]
    );
}

#[test]
fn android_prepare_happy_path_leases_tunnels_and_pins_serial() {
    let repo = common::temp_repo();
    let scenario_path = write_scenario(&repo, &common::android_scenario_yaml(8792));
    let sdk = repo.join("fake-sdk");
    std::fs::create_dir_all(sdk.join("platform-tools")).unwrap();
    std::fs::write(sdk.join("platform-tools").join("adb"), "").unwrap();

    let mut mock = MockRunner::new();
    script_validation(&mut mock, &repo, ANDROID_TOOLS);
    mock.expect_run("lsof", free_port()); // metro port
    mock.expect_run("lsof", free_port()); // adb server port
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 15:59:00 2026\n"));
    mock.expect_run("ps", CmdOutput::success("qaren prepare\n"));
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    mock.expect_run("ls-files", CmdOutput::success(""));
    mock.expect_run(
        "~/bin/android-farm status",
        CmdOutput::success(
            "slot=1 avd=Pixel_10a serial=emulator-5554 adb_port=5555 lease=free state=down\n",
        ),
    );
    // farm adb port preflight on this host
    mock.expect_run("lsof", free_port());
    // MockRunner's clock is fixed until the first sleep, so the run id (and
    // therefore the echoed lease holder) is deterministic.
    let expected_holder = format!(
        "qaren-nuc-android-{}",
        qaren::timefmt::compact_utc(1_770_000_000_000)
    );
    mock.expect_run(
        "~/bin/android-farm start 1",
        CmdOutput::success(&format!(
            "started slot=1 serial=emulator-5554 adb_port=5555 lease={expected_holder}\n"
        )),
    );
    mock.expect_spawn(
        "ssh",
        Spawned {
            pid: 7000,
            pgid: 7000,
        },
    );
    mock.expect_run("ps", CmdOutput::success(&format!("{LSTART}\n")));
    mock.expect_run("ps", CmdOutput::success("ssh -N\n"));
    mock.expect_run("lsof", CmdOutput::success("7000\n"));
    mock.expect_run("ps", CmdOutput::success("7000\n")); // listener pgid == tunnel pgid
    mock.expect_run(
        "cat ~/.android/adbkey",
        CmdOutput::success("-----BEGIN PRIVATE KEY-----\nFAKE\n-----END PRIVATE KEY-----\n"),
    );
    mock.expect_spawn(
        "server nodaemon",
        Spawned {
            pid: 7100,
            pgid: 7100,
        },
    );
    mock.expect_run("ps", CmdOutput::success(&format!("{LSTART}\n")));
    mock.expect_run(
        "ps",
        CmdOutput::success("adb -L tcp:127.0.0.1:15037 nodaemon server\n"),
    );
    mock.expect_run("lsof", CmdOutput::success("7100\n"));
    mock.expect_run("ps", CmdOutput::success("7100\n")); // listener pgid == server pgid
    mock.expect_run(
        "connect 127.0.0.1:5555",
        CmdOutput::success("connected to 127.0.0.1:5555\n"),
    );
    mock.expect_run(
        "-s 127.0.0.1:5555 get-state",
        CmdOutput::success("device\n"),
    );
    // The worker cap comes from the machine: 18 cores and 24 GiB give 8.
    if cfg!(target_os = "linux") {
        mock.expect_run(
            "cat /proc/meminfo",
            CmdOutput::success("MemTotal: 25165824 kB\n"),
        );
        let cpus: String = (0..18).map(|n| format!("cpu{n} 1\n")).collect();
        mock.expect_run(
            "cat /proc/loadavg /proc/stat",
            CmdOutput::success(&format!("0.1 0.2 0.3 1/100 1\ncpu 1 0 0 1\n{cpus}")),
        );
    } else {
        mock.expect_run("vm_stat", CmdOutput::success(""));
        mock.expect_run(
            "sysctl",
            CmdOutput::success("hw.logicalcpu: 18\nhw.memsize: 25769803776\n"),
        );
    }
    mock.expect_spawn(
        "expo run:android",
        Spawned {
            pid: 6000,
            pgid: 6000,
        },
    );
    mock.expect_run("ps", CmdOutput::success(&format!("{LSTART}\n")));
    mock.expect_run("ps", CmdOutput::success("node expo run:android\n"));
    mock.expect_run("ps", CmdOutput::success(&format!("{LSTART}\n")));
    mock.expect_run("ps", CmdOutput::success("S\n")); // not a zombie
    mock.expect_run("lsof", CmdOutput::success("6001\n"));
    mock.expect_run("ps", CmdOutput::success("6000\n"));
    mock.expect_run("curl", CmdOutput::success("packager-status:running"));
    mock.expect_run(
        "-s 127.0.0.1:5555 shell pm path",
        CmdOutput::success("package:/data/app/base.apk\n"),
    );
    mock.expect_run(
        "-s 127.0.0.1:5555 shell pidof",
        CmdOutput::success("12345\n"),
    );
    // Provenance recheck immediately before ready: unchanged sha, still clean.
    mock.expect_run("git", CmdOutput::success(&format!("{}\n", "b".repeat(40))));
    mock.expect_run("git", CmdOutput::success(""));
    mock.expect_run("ls-files", CmdOutput::success(""));

    let receipt = prepare(
        &mut mock,
        &prepare_args(
            &scenario_path,
            false,
            Some(sdk.to_string_lossy().into_owned()),
        ),
    );
    assert!(!mock
        .calls
        .iter()
        .any(|c| c.label == "simctl-devmenu-defaults"));
    assert_eq!(
        receipt.result,
        ReceiptResult::Ready,
        "failure: {:?}",
        receipt.failure
    );
    assert_eq!(mock.remaining(), 0);
    let runtime = serde_json::to_value(receipt.runtime_version.as_ref().unwrap()).unwrap();
    assert_eq!(runtime["embedded_policy"], "unsupported");
    assert_eq!(runtime["pin"], "unsupported");
    assert_eq!(runtime["source"], "artifact");
    assert!(runtime.get("value_sha256_prefix").is_none());
    let device = receipt.device.unwrap();
    assert_eq!(device.farm_slot, Some(1));
    assert_eq!(
        device.farm_lease_holder.as_deref(),
        Some(format!("qaren-{}", receipt.run_id).as_str())
    );
    assert_eq!(device.remote_serial.as_deref(), Some("emulator-5554"));
    assert_eq!(device.local_adb_serial.as_deref(), Some("127.0.0.1:5555"));
    assert_eq!(device.tunnel_local_port, Some(5555));
    // The ask: a qaren killed before either of them is recorded leaves neither running.
    let tunnel = common::resources_at_start(&mock.inner, 7000).tunnel;
    assert_eq!(tunnel.unwrap().identity.unwrap().pid, 7000);
    let server = common::resources_at_start(&mock.inner, 7100).adb_server;
    assert_eq!(server.unwrap().identity.unwrap().pid, 7100);

    let record = RunRecord::load(&repo, &receipt.run_id).unwrap();
    assert_eq!(record.phase, Phase::Ready);
    assert_eq!(
        record.resources.farm.as_ref().unwrap().holder,
        format!("qaren-{}", receipt.run_id)
    );
    assert!(record
        .resources
        .adb_path
        .as_ref()
        .unwrap()
        .ends_with("platform-tools/adb"));
    let server = record.resources.adb_server.as_ref().unwrap();
    assert_eq!(server.server_port, 15037);
    assert!(
        record.resources.app_install.is_none(),
        "no hashed artifact means no install provenance can be claimed"
    );
    assert_eq!(
        serde_json::to_value(&record.runtime_version).unwrap(),
        runtime
    );
    let vendor_key = record.resources.adb_vendor_key.as_ref().unwrap();
    assert!(vendor_key.ends_with("nuc-adbkey"));
    let key_meta = std::fs::metadata(vendor_key).unwrap();
    use std::os::unix::fs::PermissionsExt;
    assert_eq!(
        key_meta.permissions().mode() & 0o777,
        0o600,
        "vendor key must be private"
    );

    // Every adb invocation must either name the loopback endpoint positionally
    // (connect/disconnect) or pin it with -s; the build must carry ANDROID_SERIAL.
    let start = mock.calls.iter().find(|c| c.label == "farm-start").unwrap();
    assert_eq!(
        start.args.last().unwrap(),
        &expected_holder,
        "farm start must claim our holder"
    );
    for call in mock.calls.iter().filter(|c| {
        (c.program.ends_with("/adb") || c.program == "adb") && c.label != "adb-private-server"
    }) {
        let pinned = (call.args.first().map(|a| a == "-s").unwrap_or(false)
            && call
                .args
                .get(1)
                .map(|a| a == "127.0.0.1:5555")
                .unwrap_or(false))
            || (matches!(
                call.args.first().map(String::as_str),
                Some("connect") | Some("disconnect")
            ) && call
                .args
                .get(1)
                .map(|a| a == "127.0.0.1:5555")
                .unwrap_or(false));
        assert!(pinned, "unpinned adb call: {}", call.rendered());
    }
    let build = mock
        .calls
        .iter()
        .find(|c| c.label == "expo-run-android")
        .unwrap();
    assert!(build
        .env
        .contains(&("ANDROID_SERIAL".to_string(), "127.0.0.1:5555".to_string())));
    assert!(
        build.env.contains(&(
            "ADB_SERVER_SOCKET".to_string(),
            "tcp:127.0.0.1:15037".to_string()
        )),
        "the build must route adb through the run-owned server"
    );
    assert!(build.args.contains(&"8792".to_string()));
    // Not a finite build: the spec itself carries nice, once, and Expo's Gradle keeps no daemon.
    assert_eq!(build.program, "nice");
    assert_eq!(build.args[..3], ["-n", "10", "pnpm"]);
    assert_eq!(build.args.iter().filter(|a| *a == "nice").count(), 0);
    assert!(build.env.contains(&(
        "GRADLE_OPTS".to_string(),
        "-Dorg.gradle.workers.max=8 -Dorg.gradle.daemon=false".to_string()
    )));
    assert_eq!(
        receipt.outcomes["build_policy:expo-run-android"],
        "priority nice 10; jobs 8 (machine: 18 cores, 24 GiB), set as org.gradle.workers.max over any value in the user's GRADLE_OPTS; native compile uncapped (expo run:android takes no init script)"
    );
    // G3: expo run:android takes no init script.
    assert!(!build.args.iter().any(|a| a == "--init-script"));
}

#[test]
fn occupied_metro_port_fails_before_any_allocation() {
    let repo = common::temp_repo();
    let scenario_path = write_scenario(&repo, &ios_scenario_yaml(8791));

    let mut mock = MockRunner::new();
    script_validation(&mut mock, &repo, IOS_TOOLS);
    mock.expect_run("lsof", CmdOutput::success("4321\n"));

    let receipt = prepare(&mut mock, &prepare_args(&scenario_path, false, None));
    assert_eq!(receipt.result, ReceiptResult::Failed);
    assert_eq!(
        receipt.failure.as_ref().unwrap().code,
        FailureCode::MetroPortOccupied
    );
    assert_eq!(receipt.run_id, "none", "no run may exist before allocation");
    let mut entries: Vec<String> = std::fs::read_dir(&repo)
        .unwrap()
        .flatten()
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    entries.sort();
    assert_eq!(
        entries,
        ["scenario.yaml", "test-app"],
        "no run dir may exist"
    );
}

#[test]
fn android_prepare_refuses_leased_slot_and_records_failure() {
    let repo = common::temp_repo();
    let scenario_path = write_scenario(&repo, &common::android_scenario_yaml(8792));
    let sdk = repo.join("fake-sdk");
    std::fs::create_dir_all(sdk.join("platform-tools")).unwrap();
    std::fs::write(sdk.join("platform-tools").join("adb"), "").unwrap();

    let mut mock = MockRunner::new();
    script_validation(&mut mock, &repo, ANDROID_TOOLS);
    mock.expect_run("lsof", free_port()); // metro port
    mock.expect_run("lsof", free_port()); // adb server port
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 15:59:00 2026\n"));
    mock.expect_run("ps", CmdOutput::success("qaren prepare\n"));
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    mock.expect_run("ls-files", CmdOutput::success(""));
    mock.expect_run(
        "~/bin/android-farm status",
        CmdOutput::success("slot=1 avd=Pixel_10a serial=emulator-5554 adb_port=5555 lease=other-holder state=device\n"),
    );

    let receipt = prepare(
        &mut mock,
        &prepare_args(
            &scenario_path,
            false,
            Some(sdk.to_string_lossy().into_owned()),
        ),
    );
    assert_eq!(receipt.result, ReceiptResult::Failed);
    assert_eq!(
        receipt.failure.as_ref().unwrap().code,
        FailureCode::FarmSlotLeased
    );
    assert_eq!(
        mock.remaining(),
        0,
        "farm start must never run against a leased slot"
    );

    let record = RunRecord::load(&repo, &receipt.run_id).unwrap();
    assert_eq!(record.phase, Phase::Failed);
    assert!(
        record.resources.farm.is_none(),
        "no lease was claimed, none may be recorded"
    );
}

#[test]
fn android_prepare_refuses_unleased_but_running_emulator() {
    let repo = common::temp_repo();
    let scenario_path = write_scenario(&repo, &common::android_scenario_yaml(8792));
    let sdk = repo.join("fake-sdk");
    std::fs::create_dir_all(sdk.join("platform-tools")).unwrap();
    std::fs::write(sdk.join("platform-tools").join("adb"), "").unwrap();

    let mut mock = MockRunner::new();
    script_validation(&mut mock, &repo, ANDROID_TOOLS);
    mock.expect_run("lsof", free_port()); // metro port
    mock.expect_run("lsof", free_port()); // adb server port
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 15:59:00 2026\n"));
    mock.expect_run("ps", CmdOutput::success("qaren prepare\n"));
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    mock.expect_run("ls-files", CmdOutput::success(""));
    mock.expect_run(
        "~/bin/android-farm status",
        CmdOutput::success(
            "slot=1 avd=Pixel_10a serial=emulator-5554 adb_port=5555 lease=free state=device\n",
        ),
    );

    let receipt = prepare(
        &mut mock,
        &prepare_args(
            &scenario_path,
            false,
            Some(sdk.to_string_lossy().into_owned()),
        ),
    );
    assert_eq!(receipt.result, ReceiptResult::Failed);
    assert_eq!(
        receipt.failure.as_ref().unwrap().code,
        FailureCode::FarmSlotLeased
    );
    assert_eq!(mock.remaining(), 0);
}

fn android_sdk(repo: &std::path::Path) -> std::path::PathBuf {
    let sdk = repo.join("fake-sdk");
    std::fs::create_dir_all(sdk.join("platform-tools")).unwrap();
    std::fs::write(sdk.join("platform-tools").join("adb"), "").unwrap();
    sdk
}

fn script_android_through_farm_status(
    mock: &mut MockRunner,
    repo: &std::path::Path,
    slot_line: &str,
) {
    script_validation(mock, repo, ANDROID_TOOLS);
    mock.expect_run("lsof", free_port()); // metro port
    mock.expect_run("lsof", free_port()); // adb server port
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 15:59:00 2026\n"));
    mock.expect_run("ps", CmdOutput::success("qaren prepare\n"));
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    mock.expect_run("ls-files", CmdOutput::success(""));
    mock.expect_run("~/bin/android-farm status", CmdOutput::success(slot_line));
}

const FREE_SLOT_LINE: &str =
    "slot=1 avd=Pixel_10a serial=emulator-5554 adb_port=5555 lease=free state=down\n";

#[test]
fn a_failing_farm_status_never_records_a_truncated_key_after_a_marker_mention() {
    let repo = common::temp_repo();
    let scenario_path = write_scenario(&repo, &common::android_scenario_yaml(8792));
    let sdk = android_sdk(&repo);
    let mut mock = MockRunner::new();
    script_validation(&mut mock, &repo, ANDROID_TOOLS);
    mock.expect_run("lsof", free_port());
    mock.expect_run("lsof", free_port());
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 15:59:00 2026\n"));
    mock.expect_run("ps", CmdOutput::success("qaren prepare\n"));
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    mock.expect_run("ls-files", CmdOutput::success(""));
    mock.expect_run(
        "~/bin/android-farm status",
        CmdOutput::failed(
            255,
            "error: unterminated -----BEGIN marker\n-----BEGIN PRIVATE KEY-----\nFAKEKEYBODY1\nFAKEKEYBODY2\nFAKEKEYBODY3\n",
        ),
    );
    let receipt = prepare(
        &mut mock,
        &prepare_args(
            &scenario_path,
            false,
            Some(sdk.to_string_lossy().into_owned()),
        ),
    );
    assert_eq!(receipt.result, ReceiptResult::Failed);
    let printed = serde_json::to_string(&receipt).unwrap();
    let recorded = std::fs::read_to_string(RunRecord::path(&repo, &receipt.run_id)).unwrap();
    for evidence in [&printed, &recorded] {
        assert!(!evidence.contains("FAKEKEYBODY"), "{evidence}");
    }
    assert!(
        printed.contains(qaren::redact::PRIVATE_KEY_WITHHELD),
        "{printed}"
    );
}

#[test]
fn android_prepare_fails_when_farm_adb_port_is_occupied_locally() {
    let repo = common::temp_repo();
    let scenario_path = write_scenario(&repo, &common::android_scenario_yaml(8792));
    let sdk = android_sdk(&repo);

    let mut mock = MockRunner::new();
    script_android_through_farm_status(&mut mock, &repo, FREE_SLOT_LINE);
    // Preflight of the farm-advertised adb port on this host: occupied.
    mock.expect_run("lsof", CmdOutput::success("4321\n"));

    let receipt = prepare(
        &mut mock,
        &prepare_args(
            &scenario_path,
            false,
            Some(sdk.to_string_lossy().into_owned()),
        ),
    );
    assert_eq!(receipt.result, ReceiptResult::Failed);
    assert_eq!(
        receipt.failure.as_ref().unwrap().code,
        FailureCode::TunnelFailed
    );
    assert!(
        !mock.calls.iter().any(|c| c.label == "farm-start"),
        "no lease may be claimed while the local tunnel port is occupied"
    );
    assert_eq!(mock.remaining(), 0);

    let record = RunRecord::load(&repo, &receipt.run_id).unwrap();
    assert_eq!(record.phase, Phase::Failed);
    assert!(
        record.resources.farm.is_none(),
        "no lease was claimed, none may be recorded"
    );
}

#[test]
fn android_prepare_refuses_foreign_listener_on_tunnel_port() {
    let repo = common::temp_repo();
    let scenario_path = write_scenario(&repo, &common::android_scenario_yaml(8792));
    let sdk = android_sdk(&repo);

    let mut mock = MockRunner::new();
    script_android_through_farm_status(&mut mock, &repo, FREE_SLOT_LINE);
    mock.expect_run("lsof", free_port()); // tunnel port preflight: free
    let expected_holder = format!(
        "qaren-nuc-android-{}",
        qaren::timefmt::compact_utc(1_770_000_000_000)
    );
    mock.expect_run(
        "~/bin/android-farm start 1",
        CmdOutput::success(&format!(
            "started slot=1 serial=emulator-5554 adb_port=5555 lease={expected_holder}\n"
        )),
    );
    mock.expect_spawn(
        "ssh",
        Spawned {
            pid: 7000,
            pgid: 7000,
        },
    );
    mock.expect_run("ps", CmdOutput::success(&format!("{LSTART}\n")));
    mock.expect_run("ps", CmdOutput::success("ssh -N\n"));
    // The port is listening, but its owner belongs to a foreign process group.
    mock.expect_run("lsof", CmdOutput::success("9999\n"));
    mock.expect_run("ps", CmdOutput::success("4242\n"));

    let receipt = prepare(
        &mut mock,
        &prepare_args(
            &scenario_path,
            false,
            Some(sdk.to_string_lossy().into_owned()),
        ),
    );
    assert_eq!(receipt.result, ReceiptResult::Failed);
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.code, FailureCode::TunnelFailed);
    assert!(
        failure.next_action.contains("cleanup"),
        "owned resources exist, so cleanup must be the next action"
    );
    assert!(
        !mock
            .calls
            .iter()
            .any(|c| c.label == "fetch-adbkey" || c.label == "adb-connect"),
        "a foreign listener must stop the run before any adb activity"
    );
    assert_eq!(mock.remaining(), 0);

    let record = RunRecord::load(&repo, &receipt.run_id).unwrap();
    assert_eq!(record.phase, Phase::Failed);
    assert!(
        record.resources.farm.is_some() && record.resources.tunnel.is_some(),
        "the claimed lease and spawned tunnel must stay recorded for cleanup"
    );
}

#[test]
fn android_prepare_refuses_foreign_listener_on_adb_server_port() {
    let repo = common::temp_repo();
    let scenario_path = write_scenario(&repo, &common::android_scenario_yaml(8792));
    let sdk = android_sdk(&repo);

    let mut mock = MockRunner::new();
    script_android_through_farm_status(&mut mock, &repo, FREE_SLOT_LINE);
    mock.expect_run("lsof", free_port()); // tunnel port preflight: free
    let expected_holder = format!(
        "qaren-nuc-android-{}",
        qaren::timefmt::compact_utc(1_770_000_000_000)
    );
    mock.expect_run(
        "~/bin/android-farm start 1",
        CmdOutput::success(&format!(
            "started slot=1 serial=emulator-5554 adb_port=5555 lease={expected_holder}\n"
        )),
    );
    mock.expect_spawn(
        "ssh",
        Spawned {
            pid: 7000,
            pgid: 7000,
        },
    );
    mock.expect_run("ps", CmdOutput::success(&format!("{LSTART}\n")));
    mock.expect_run("ps", CmdOutput::success("ssh -N\n"));
    mock.expect_run("lsof", CmdOutput::success("7000\n"));
    mock.expect_run("ps", CmdOutput::success("7000\n")); // tunnel listener is ours
    mock.expect_run(
        "cat ~/.android/adbkey",
        CmdOutput::success("-----BEGIN PRIVATE KEY-----\nFAKE\n-----END PRIVATE KEY-----\n"),
    );
    mock.expect_spawn(
        "server nodaemon",
        Spawned {
            pid: 7100,
            pgid: 7100,
        },
    );
    mock.expect_run("ps", CmdOutput::success(&format!("{LSTART}\n")));
    mock.expect_run(
        "ps",
        CmdOutput::success("adb -L tcp:127.0.0.1:15037 nodaemon server\n"),
    );
    // A foreign process owns the private adb server port.
    mock.expect_run("lsof", CmdOutput::success("8888\n"));
    mock.expect_run("ps", CmdOutput::success("4242\n"));

    let receipt = prepare(
        &mut mock,
        &prepare_args(
            &scenario_path,
            false,
            Some(sdk.to_string_lossy().into_owned()),
        ),
    );
    assert_eq!(receipt.result, ReceiptResult::Failed);
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.code, FailureCode::AdbServerFailed);
    assert!(
        failure.next_action.contains("cleanup"),
        "owned resources exist, so cleanup must be the next action"
    );
    assert!(
        !mock.calls.iter().any(|c| c.label == "adb-connect"),
        "adb connect must never run against an unproven server"
    );
    assert_eq!(mock.remaining(), 0);

    let record = RunRecord::load(&repo, &receipt.run_id).unwrap();
    assert_eq!(record.phase, Phase::Failed);
    assert!(
        record.resources.farm.is_some()
            && record.resources.tunnel.is_some()
            && record.resources.adb_server.is_some(),
        "the lease, tunnel, and spawned adb server must stay recorded for cleanup"
    );
}

#[test]
fn android_prepare_never_records_key_bytes_from_a_failed_key_fetch() {
    let repo = common::temp_repo();
    let scenario_path = write_scenario(&repo, &common::android_scenario_yaml(8792));
    let sdk = android_sdk(&repo);

    let mut mock = MockRunner::new();
    script_android_through_farm_status(&mut mock, &repo, FREE_SLOT_LINE);
    mock.expect_run("lsof", free_port());
    let expected_holder = format!(
        "qaren-nuc-android-{}",
        qaren::timefmt::compact_utc(1_770_000_000_000)
    );
    mock.expect_run(
        "~/bin/android-farm start 1",
        CmdOutput::success(&format!(
            "started slot=1 serial=emulator-5554 adb_port=5555 lease={expected_holder}\n"
        )),
    );
    mock.expect_spawn(
        "ssh",
        Spawned {
            pid: 7000,
            pgid: 7000,
        },
    );
    mock.expect_run("ps", CmdOutput::success(&format!("{LSTART}\n")));
    mock.expect_run("ps", CmdOutput::success("ssh -N\n"));
    mock.expect_run("lsof", CmdOutput::success("7000\n"));
    mock.expect_run("ps", CmdOutput::success("7000\n"));
    // SSH delivers part of the key, then the connection drops.
    let key_lines = [
        "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7leakA",
        "Zq3rT9vLmN2pQxW8yK4bH1cF6dJ0sE5gU7iO3aR2tY9wX1zV8nM4kLeakB",
    ];
    mock.expect_run(
        "cat ~/.android/adbkey",
        CmdOutput {
            exit_code: Some(255),
            stdout: format!(
                "-----BEGIN PRIVATE KEY-----\n{}\n{}\n",
                key_lines[0], key_lines[1]
            ),
            stderr: "Connection to farm closed by remote host.\n".to_string(),
            ..Default::default()
        },
    );

    let receipt = prepare(
        &mut mock,
        &prepare_args(
            &scenario_path,
            false,
            Some(sdk.to_string_lossy().into_owned()),
        ),
    );
    assert_eq!(receipt.result, ReceiptResult::Failed);
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.code, FailureCode::AdbServerFailed);
    assert!(
        failure.detail.contains("exit=Some(255)"),
        "{}",
        failure.detail
    );
    assert_eq!(mock.remaining(), 0);

    let printed = serde_json::to_string(&receipt).unwrap();
    let recorded = std::fs::read_to_string(RunRecord::path(&repo, &receipt.run_id)).unwrap();
    for evidence in [&printed, &recorded] {
        for line in key_lines {
            assert!(!evidence.contains(line), "key bytes leaked: {evidence}");
        }
        assert!(!evidence.contains("PRIVATE KEY"), "{evidence}");
    }
}

#[test]
fn android_prepare_fails_fast_when_the_tunnel_dies_before_listening() {
    let repo = common::temp_repo();
    let scenario_path = write_scenario(&repo, &common::android_scenario_yaml(8792));
    let sdk = android_sdk(&repo);

    let mut mock = MockRunner::new();
    script_android_through_farm_status(&mut mock, &repo, FREE_SLOT_LINE);
    mock.expect_run("lsof", free_port()); // tunnel port preflight: free
    let expected_holder = format!(
        "qaren-nuc-android-{}",
        qaren::timefmt::compact_utc(1_770_000_000_000)
    );
    mock.expect_run(
        "~/bin/android-farm start 1",
        CmdOutput::success(&format!(
            "started slot=1 serial=emulator-5554 adb_port=5555 lease={expected_holder}\n"
        )),
    );
    mock.inner.expect_spawn_with_log(
        "ssh",
        Spawned {
            pid: 7000,
            pgid: 7000,
        },
        &format!("{}\n", common::canary::line()),
    );
    mock.expect_run("ps", CmdOutput::success(&format!("{LSTART}\n")));
    mock.expect_run("ps", CmdOutput::success("ssh -N\n"));
    mock.expect_run("lsof", free_port()); // nothing listening yet
    mock.expect_run("ps", CmdOutput::failed(1, "")); // ...because the tunnel already exited

    let receipt = prepare(
        &mut mock,
        &prepare_args(
            &scenario_path,
            false,
            Some(sdk.to_string_lossy().into_owned()),
        ),
    );
    assert_eq!(receipt.result, ReceiptResult::Failed);
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.code, FailureCode::TunnelFailed);
    assert!(
        failure
            .detail
            .contains("exited before the port started listening"),
        "a dead tunnel must be reported as such, not as a deadline: {}",
        failure.detail
    );
    let runs = scenario_path.parent().unwrap();
    common::canary::assert_log_pointer(
        &receipt.to_json(),
        &std::fs::read(RunRecord::path(runs, &receipt.run_id)).unwrap(),
        &RunRecord::run_dir(runs, &receipt.run_id).join("logs/tunnel.log"),
        &[],
    );
    assert_eq!(
        mock.remaining(),
        0,
        "the wait must end on the first poll, not burn the full deadline"
    );
}

#[test]
fn vendor_key_is_recorded_before_the_adb_server_spawns() {
    let repo = common::temp_repo();
    let scenario_path = write_scenario(&repo, &common::android_scenario_yaml(8792));
    let sdk = android_sdk(&repo);

    let mut mock = MockRunner::new();
    script_android_through_farm_status(&mut mock, &repo, FREE_SLOT_LINE);
    mock.expect_run("lsof", free_port());
    let expected_holder = format!(
        "qaren-nuc-android-{}",
        qaren::timefmt::compact_utc(1_770_000_000_000)
    );
    mock.expect_run(
        "~/bin/android-farm start 1",
        CmdOutput::success(&format!(
            "started slot=1 serial=emulator-5554 adb_port=5555 lease={expected_holder}\n"
        )),
    );
    mock.expect_spawn(
        "ssh",
        Spawned {
            pid: 7000,
            pgid: 7000,
        },
    );
    mock.expect_run("ps", CmdOutput::success(&format!("{LSTART}\n")));
    mock.expect_run("ps", CmdOutput::success("ssh -N\n"));
    mock.expect_run("lsof", CmdOutput::success("7000\n"));
    mock.expect_run("ps", CmdOutput::success("7000\n"));
    mock.expect_run(
        "cat ~/.android/adbkey",
        CmdOutput::success("-----BEGIN PRIVATE KEY-----\nFAKE\n-----END PRIVATE KEY-----\n"),
    );
    mock.expect_spawn_failure("server nodaemon", "fork failed");

    let receipt = prepare(
        &mut mock,
        &prepare_args(
            &scenario_path,
            false,
            Some(sdk.to_string_lossy().into_owned()),
        ),
    );
    assert_eq!(receipt.result, ReceiptResult::Failed);
    assert_eq!(
        receipt.failure.as_ref().unwrap().code,
        FailureCode::AdbServerFailed
    );

    let record = RunRecord::load(&repo, &receipt.run_id).unwrap();
    assert!(
        record.resources.adb_server.is_none(),
        "the server never spawned"
    );
    let vendor_key = record
        .resources
        .adb_vendor_key
        .as_ref()
        .expect("the fetched key must be recorded independently of the server");
    assert!(vendor_key.exists(), "the key was written to the run dir");
}

// Observe durable ownership or inject a filesystem fault at a command boundary.
struct RecordProbeRunner {
    inner: MockRunner,
    repo: std::path::PathBuf,
    run_id: String,
    probe_label: String,
    observed: Option<String>,
    cancel_copy: Option<std::rc::Rc<std::cell::RefCell<std::path::PathBuf>>>,
    copied_bytes: std::cell::Cell<u64>,
    at_probe: Option<Box<dyn FnOnce(&std::path::Path)>>,
}

impl qaren::exec::Runner for RecordProbeRunner {
    fn cancellation(&self) -> Option<String> {
        if let Some(path) = &self.cancel_copy {
            let candidate = path.borrow().clone();
            if let Some(bucket) = candidate
                .parent()
                .and_then(|p| p.parent())
                .and_then(|p| p.parent())
            {
                if let Ok(entries) = std::fs::read_dir(bucket) {
                    if let Some(staging) = entries
                        .flatten()
                        .find(|e| e.file_name().to_string_lossy().starts_with(".staging-"))
                    {
                        *path.borrow_mut() = staging.path().join("testapp.app/binary");
                    }
                }
            }
            let bytes = std::fs::metadata(&*path.borrow())
                .map(|m| m.len())
                .unwrap_or(0);
            if bytes > 0 {
                self.copied_bytes.set(bytes);
            }
            if self.copied_bytes.get() > 0 {
                return Some("received SIGTERM".into());
            }
        }
        None
    }
    fn execute(&mut self, spec: &qaren::exec::CmdSpec, interruptible: bool) -> CmdOutput {
        // `label#n` probes the n-th call with that label; a bare label probes the first.
        let (label, nth) = match self.probe_label.split_once('#') {
            Some((label, nth)) => (label, nth.parse().unwrap()),
            None => (self.probe_label.as_str(), 1),
        };
        let seen = self.inner.calls.iter().filter(|c| c.label == label).count();
        if spec.label == label && seen + 1 == nth {
            self.observed = std::fs::read_to_string(RunRecord::path(&self.repo, &self.run_id)).ok();
            if let Some(probe) = self.at_probe.take() {
                probe(&RunRecord::run_dir(&self.repo, &self.run_id));
            }
        }
        self.inner.execute(spec, interruptible)
    }
    fn execute_private(
        &mut self,
        spec: &qaren::exec::CmdSpec,
        input: &[u8],
        interruptible: bool,
    ) -> qaren::exec::PrivateOutput {
        self.inner.execute_private(spec, input, interruptible)
    }
    fn spawn_group_unchecked(
        &mut self,
        spec: &qaren::exec::CmdSpec,
        log_path: &std::path::Path,
    ) -> std::io::Result<Spawned> {
        self.inner.spawn_group_unchecked(spec, log_path)
    }
    fn start_held(&mut self, pid: i32) -> std::io::Result<()> {
        self.inner.start_held(pid)
    }
    fn spawn_piped_unchecked(
        &mut self,
        spec: &qaren::exec::CmdSpec,
        stderr_log: &std::path::Path,
    ) -> std::io::Result<qaren::exec::PipedChild> {
        self.inner.spawn_piped_unchecked(spec, stderr_log)
    }
    fn sleep(&mut self, duration: std::time::Duration) {
        self.inner.sleep(duration)
    }
    fn log_lines(&mut self, log: &std::path::Path) -> Option<u64> {
        self.inner.log_lines(log)
    }
    fn now_epoch_ms(&self) -> u64 {
        self.inner.now_epoch_ms()
    }
    fn commands_executed(&self) -> u64 {
        self.inner.commands_executed()
    }
}

#[test]
fn prepare_refuses_preexisting_run_dir_without_clobbering() {
    let repo = common::temp_repo();
    let scenario_path = write_scenario(&repo, &ios_scenario_yaml(8791));
    // MockRunner's clock is frozen, so the run id is deterministic.
    let run_id = format!(
        "ios-simulator-{}",
        qaren::timefmt::compact_utc(1_770_000_000_000)
    );
    let run_dir = RunRecord::run_dir(&repo, &run_id);
    std::fs::create_dir_all(&run_dir).unwrap();
    std::fs::write(run_dir.join("run.json"), "SENTINEL").unwrap();

    let mut mock = MockRunner::new();
    script_validation(&mut mock, &repo, IOS_TOOLS);
    mock.expect_run("lsof", free_port());

    let receipt = prepare(&mut mock, &prepare_args(&scenario_path, false, None));
    assert_eq!(receipt.result, ReceiptResult::Failed);
    assert_eq!(
        receipt.failure.as_ref().unwrap().code,
        FailureCode::RunAlreadyExists
    );
    assert_eq!(
        std::fs::read_to_string(run_dir.join("run.json")).unwrap(),
        "SENTINEL",
        "an existing run's record must never be clobbered"
    );
}

#[test]
fn farm_lease_is_recorded_before_start_command() {
    let repo = common::temp_repo();
    let scenario_path = write_scenario(&repo, &common::android_scenario_yaml(8792));
    let sdk = android_sdk(&repo);
    let run_id = format!(
        "nuc-android-{}",
        qaren::timefmt::compact_utc(1_770_000_000_000)
    );

    let mut mock = MockRunner::new();
    script_android_through_farm_status(&mut mock, &repo, FREE_SLOT_LINE);
    mock.expect_run("lsof", free_port()); // tunnel port preflight
                                          // A crash inside `farm start` must still leave the claim discoverable, so
                                          // the pending lease has to be durable before the command runs at all.
    mock.expect_run(
        "~/bin/android-farm start 1",
        CmdOutput::failed(255, "ssh: killed"),
    );

    let mut probing = RecordProbeRunner {
        inner: mock,
        repo: repo.to_path_buf(),
        run_id: run_id.clone(),
        probe_label: "farm-start".to_string(),
        observed: None,
        cancel_copy: None,
        copied_bytes: std::cell::Cell::new(0),
        at_probe: None,
    };
    let receipt = prepare(
        &mut probing,
        &prepare_args(
            &scenario_path,
            false,
            Some(sdk.to_string_lossy().into_owned()),
        ),
    );
    assert_eq!(receipt.result, ReceiptResult::Failed);
    let at_start = probing
        .observed
        .expect("farm-start must have executed with a readable run record");
    let snapshot: RunRecord =
        serde_json::from_str(&at_start).expect("the durable record must be valid JSON mid-run");
    let farm = snapshot
        .resources
        .farm
        .expect("the pending lease must be durable before farm start runs");
    assert_eq!(farm.holder, format!("qaren-{run_id}"));
    assert_eq!(farm.slot, 1);
    assert_eq!(farm.remote_serial, "emulator-5554");
    assert_eq!(farm.adb_port, 5555);
    let record = RunRecord::load(&repo, &run_id).unwrap();
    assert!(
        record.resources.farm.is_some(),
        "the failed start must leave the lease recorded for cleanup"
    );
}

#[test]
fn simulator_allocation_is_recorded_before_create() {
    let repo = common::temp_repo();
    let scenario_path = write_scenario(&repo, &ios_scenario_yaml(8791));
    let run_id = format!(
        "ios-simulator-{}",
        qaren::timefmt::compact_utc(1_770_000_000_000)
    );

    let mut mock = MockRunner::new();
    script_validation(&mut mock, &repo, IOS_TOOLS);
    mock.expect_run("lsof", free_port());
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 15:59:00 2026\n"));
    mock.expect_run("ps", CmdOutput::success("qaren prepare\n"));
    common::script_ios_deps(&mut mock);
    mock.expect_run("ls-files", CmdOutput::success(""));
    common::script_xcode(&mut mock);
    mock.expect_run("simctl create", CmdOutput::failed(1, "boom"));

    let mut probing = RecordProbeRunner {
        inner: mock,
        repo: repo.to_path_buf(),
        run_id: run_id.clone(),
        probe_label: "simctl-create".to_string(),
        observed: None,
        cancel_copy: None,
        copied_bytes: std::cell::Cell::new(0),
        at_probe: None,
    };
    let receipt = prepare(&mut probing, &prepare_args(&scenario_path, false, None));
    assert_eq!(receipt.result, ReceiptResult::Failed);
    let at_create = probing
        .observed
        .expect("simctl-create must have executed with a readable run record");
    let snapshot: RunRecord =
        serde_json::from_str(&at_create).expect("the durable record must be valid JSON mid-run");
    let pending = snapshot
        .resources
        .ios_simulator
        .expect("the pending allocation must be durable before simctl create runs");
    assert_eq!(pending.name, format!("qaren-{run_id}"));
    assert_eq!(pending.udid, "", "no udid exists before create returns");
    let record = RunRecord::load(&repo, &run_id).unwrap();
    let sim = record
        .resources
        .ios_simulator
        .as_ref()
        .expect("pending allocation must survive the failed create");
    assert_eq!(sim.udid, "", "no udid may be invented for a failed create");
}

#[test]
fn candidate_drift_during_build_fails_prepare() {
    let repo = common::temp_repo();
    let scenario_path = write_scenario(&repo, &ios_scenario_yaml(8791));

    let mut mock = MockRunner::new();
    script_validation(&mut mock, &repo, IOS_TOOLS);
    mock.expect_run("lsof", free_port());
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 15:59:00 2026\n"));
    mock.expect_run("ps", CmdOutput::success("qaren prepare\n"));
    common::script_ios_deps(&mut mock);
    mock.expect_run("ls-files", CmdOutput::success(""));
    common::script_xcode(&mut mock);
    mock.expect_run("simctl create", CmdOutput::success(&format!("{UDID}\n")));
    mock.expect_run(
        "simctl bootstatus",
        CmdOutput::success("Boot status: finished\n"),
    );
    common::script_finite_ios_build_only(&mut mock, "expo run:ios");
    // Provenance recheck before publication: HEAD moved during the build.
    mock.expect_run("git", CmdOutput::success(&format!("{}\n", "d".repeat(40))));

    let receipt = prepare(&mut mock, &prepare_args(&scenario_path, false, None));
    assert_eq!(mock.remaining(), 0);
    assert!(!labels(&mock).iter().any(|l| l == "simctl-install"));
    assert_eq!(receipt.result, ReceiptResult::Failed);
    assert_eq!(
        receipt.failure.as_ref().unwrap().code,
        FailureCode::CandidateDrifted
    );
    assert!(
        receipt
            .failure
            .as_ref()
            .unwrap()
            .next_action
            .contains("cleanup"),
        "owned resources exist, so cleanup must be the next action"
    );
    let record = RunRecord::load(&repo, &receipt.run_id).unwrap();
    assert_eq!(record.phase, Phase::Failed);
}

#[test]
fn android_dry_run_plans_adb_connect_and_state_check() {
    let repo = common::temp_repo();
    let scenario_path = write_scenario(&repo, &common::android_scenario_yaml(8792));
    let sdk = android_sdk(&repo);

    let mut mock = MockRunner::new();
    script_validation(&mut mock, &repo, ANDROID_TOOLS);
    mock.expect_run("lsof", free_port());
    mock.expect_run("lsof", free_port());
    mock.expect_run("ls-files", CmdOutput::success(""));

    let receipt = prepare(
        &mut mock,
        &prepare_args(
            &scenario_path,
            true,
            Some(sdk.to_string_lossy().into_owned()),
        ),
    );
    assert_eq!(receipt.result, ReceiptResult::Planned);
    assert!(
        receipt
            .planned_commands
            .iter()
            .any(|c| c.contains("connect 127.0.0.1:<adb_port>")),
        "the plan must include the adb connect step: {:?}",
        receipt.planned_commands
    );
    assert!(
        receipt
            .planned_commands
            .iter()
            .any(|c| c.contains("-s 127.0.0.1:<adb_port> get-state")),
        "the planned state check must stay pinned to the leased serial: {:?}",
        receipt.planned_commands
    );
}

// The Android dry run explains a cold cache without creating or changing it.
#[test]
fn android_dry_run_does_not_create_cache_state_or_ignore_rules() {
    for existing in [false, true] {
        let repo = common::temp_repo();
        let scenario_path = write_scenario(&repo, &common::android_scenario_yaml(8792));
        let sdk = android_sdk(&repo);
        let cache = qaren::buildplan::cache_dir(&repo);
        if existing {
            std::fs::create_dir_all(&cache).unwrap();
        }
        let mut mock = MockRunner::new();
        script_validation(&mut mock, &repo, ANDROID_TOOLS);
        mock.expect_run("lsof", free_port());
        mock.expect_run("lsof", free_port());
        mock.expect_run("ls-files", CmdOutput::success(""));

        let receipt = prepare(
            &mut mock,
            &prepare_args(
                &scenario_path,
                true,
                Some(sdk.to_string_lossy().into_owned()),
            ),
        );

        assert_eq!(
            receipt.result,
            ReceiptResult::Planned,
            "{}",
            receipt.to_json()
        );
        assert_eq!(mock.remaining(), 0);
        assert_eq!(
            receipt
                .outcomes
                .get("native_cache_state_source")
                .map(String::as_str),
            Some("missing (no-retained-artifact)")
        );
        if existing {
            assert_eq!(std::fs::read_dir(cache).unwrap().count(), 0);
        } else {
            assert!(!cache.exists());
        }
    }
}

#[test]
fn candidate_dirty_drift_during_build_fails_prepare() {
    let repo = common::temp_repo();
    let scenario_path = write_scenario(&repo, &ios_scenario_yaml(8791));

    let mut mock = MockRunner::new();
    script_validation(&mut mock, &repo, IOS_TOOLS);
    mock.expect_run("lsof", free_port());
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 15:59:00 2026\n"));
    mock.expect_run("ps", CmdOutput::success("qaren prepare\n"));
    common::script_ios_deps(&mut mock);
    mock.expect_run("ls-files", CmdOutput::success(""));
    common::script_xcode(&mut mock);
    mock.expect_run("simctl create", CmdOutput::success(&format!("{UDID}\n")));
    mock.expect_run(
        "simctl bootstatus",
        CmdOutput::success("Boot status: finished\n"),
    );
    common::script_finite_ios_build_only(&mut mock, "expo run:ios");
    // Provenance recheck: HEAD unchanged, but the worktree went dirty.
    mock.expect_run("git", CmdOutput::success(&format!("{}\n", "b".repeat(40))));
    mock.expect_run("git", CmdOutput::success(" M test-app/App.tsx\0"));

    let receipt = prepare(&mut mock, &prepare_args(&scenario_path, false, None));
    assert_eq!(mock.remaining(), 0);
    assert_eq!(receipt.result, ReceiptResult::Failed);
    assert_eq!(
        receipt.failure.as_ref().unwrap().code,
        FailureCode::CandidateDrifted
    );
}

#[test]
fn candidate_dirty_content_drift_during_build_fails_prepare() {
    let repo = common::temp_repo();
    let scenario_path = write_scenario(&repo, &ios_scenario_yaml(8791));

    let mut mock = MockRunner::new();
    script_validation_porcelain(&mut mock, &repo, IOS_TOOLS, " M test-app/App.tsx\0");
    mock.expect_run("lsof", free_port());
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 15:59:00 2026\n"));
    mock.expect_run("ps", CmdOutput::success("qaren prepare\n"));
    common::script_ios_deps(&mut mock);
    mock.expect_run("ls-files", CmdOutput::success(""));
    common::script_xcode(&mut mock);
    mock.expect_run("simctl create", CmdOutput::success(&format!("{UDID}\n")));
    mock.expect_run(
        "simctl bootstatus",
        CmdOutput::success("Boot status: finished\n"),
    );
    common::script_finite_ios_build_only(&mut mock, "expo run:ios");
    // Provenance recheck: still dirty, but a different set of modifications.
    mock.expect_run("git", CmdOutput::success(&format!("{}\n", "b".repeat(40))));
    mock.expect_run("git", CmdOutput::success(" M test-app/Other.tsx\0"));

    let receipt = prepare(&mut mock, &prepare_args(&scenario_path, false, None));
    assert_eq!(mock.remaining(), 0);
    assert_eq!(receipt.result, ReceiptResult::Failed);
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.code, FailureCode::CandidateDrifted);
    assert!(
        failure.detail.contains("worktree contents changed"),
        "detail: {}",
        failure.detail
    );
}

// The full mock script of a prepare that reaches the readiness recheck, with
// the validation-time and recheck-time porcelain outputs as the variables
// under test.
fn script_prepare_to_recheck(
    mock: &mut MockRunner,
    repo: &std::path::Path,
    porcelain_at_validation: &str,
    porcelain_at_recheck: &str,
) {
    script_prepare_to_prepublish(mock, repo, porcelain_at_validation, porcelain_at_recheck);
    mock.expect_run("ls-files", CmdOutput::success(""));
    common::script_xcode(mock);
    common::script_ios_after_publish(
        mock,
        CmdOutput::success(""),
        |m| common::script_proven_install(m, CmdOutput::success("")),
        common::script_ios_launch,
    );
    mock.expect_run("ps", CmdOutput::success(&format!("{LSTART}\n")));
    mock.expect_run("ps", CmdOutput::success("S\n"));
    mock.expect_run("lsof", CmdOutput::success("6001\n"));
    mock.expect_run("ps", CmdOutput::success("6000\n"));
    mock.expect_run("curl", CmdOutput::success("packager-status:running"));
    mock.expect_run(
        "simctl get_app_container",
        CmdOutput::success("/containers/app\n"),
    );
    mock.expect_run(
        "simctl spawn",
        CmdOutput::success("512\t0\tUIKitApplication:com.rndevagent.testapp[abc]"),
    );
    mock.expect_run("simctl spawn", CmdOutput::success(common::APP_RUNNING));
    mock.expect_run("git", CmdOutput::success(&format!("{}\n", "b".repeat(40))));
    mock.expect_run("git", CmdOutput::success(porcelain_at_recheck));
}

// Through the build and the provenance recheck that runs under the lock before publication.
fn script_prepare_to_prepublish(
    mock: &mut MockRunner,
    repo: &std::path::Path,
    porcelain_at_validation: &str,
    porcelain_at_recheck: &str,
) {
    script_validation_porcelain(mock, repo, IOS_TOOLS, porcelain_at_validation);
    mock.expect_run("lsof", free_port());
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 15:59:00 2026\n"));
    mock.expect_run("ps", CmdOutput::success("qaren prepare\n"));
    common::script_ios_deps(mock);
    mock.expect_run("ls-files", CmdOutput::success(""));
    common::script_xcode(mock);
    mock.expect_run("simctl create", CmdOutput::success(&format!("{UDID}\n")));
    mock.expect_run(
        "simctl bootstatus",
        CmdOutput::success("Boot status: finished\n"),
    );
    common::script_finite_ios_build_only(mock, "expo run:ios");
    mock.expect_run("git", CmdOutput::success(&format!("{}\n", "b".repeat(40))));
    mock.expect_run("git", CmdOutput::success(porcelain_at_recheck));
}

// Regression for the external-worktree self-drift bug: prepare writes
// .qaren/runs/<run-id>/ into the candidate worktree after the cleanliness
// snapshot, so on a clean external project that does not gitignore .qaren
// the recheck used to see "?? .qaren/" and false-trigger CANDIDATE_DRIFTED.
#[test]
fn qaren_state_created_during_build_is_not_candidate_drift() {
    let repo = common::temp_repo();
    let scenario_path = write_scenario(&repo, &ios_scenario_yaml(8791));

    let mut mock = MockRunner::new();
    script_prepare_to_recheck(&mut mock, &repo, "", "?? .qaren/\0");
    mock.expect_run("ls-files", CmdOutput::success(""));
    common::script_xcode(&mut mock);

    let receipt = prepare(&mut mock, &prepare_args(&scenario_path, false, None));
    assert_eq!(
        receipt.result,
        ReceiptResult::Ready,
        "qaren's own state dir must not count as drift: {:?}",
        receipt.failure
    );
}

#[test]
fn preexisting_qaren_state_does_not_mark_the_candidate_dirty() {
    let repo = common::temp_repo();
    let scenario_path = write_scenario(&repo, &ios_scenario_yaml(8791));

    let mut mock = MockRunner::new();
    script_prepare_to_recheck(
        &mut mock,
        &repo,
        "?? .qaren/\0",
        "?? .qaren/runs/some-run/run.json\0",
    );
    mock.expect_run("ls-files", CmdOutput::success(""));
    common::script_xcode(&mut mock);

    let receipt = prepare(&mut mock, &prepare_args(&scenario_path, false, None));
    assert_eq!(
        receipt.result,
        ReceiptResult::Ready,
        "failure: {:?}",
        receipt.failure
    );
    let candidate = receipt.candidate.unwrap();
    assert!(
        !candidate.git_dirty,
        "leftover qaren state from an earlier run is not candidate dirt"
    );
}

#[test]
fn untracked_file_outside_qaren_state_during_build_fails_prepare() {
    let repo = common::temp_repo();
    let scenario_path = write_scenario(&repo, &ios_scenario_yaml(8791));

    let mut mock = MockRunner::new();
    script_prepare_to_prepublish(&mut mock, &repo, "", "?? .qaren/\0?? stray.txt\0");

    let receipt = prepare(&mut mock, &prepare_args(&scenario_path, false, None));
    assert_eq!(mock.remaining(), 0);
    assert_eq!(receipt.result, ReceiptResult::Failed);
    assert_eq!(
        receipt.failure.as_ref().unwrap().code,
        FailureCode::CandidateDrifted,
        "an untracked file outside .qaren is real drift even next to qaren state"
    );
}

#[test]
fn tracked_modification_alongside_qaren_state_during_build_fails_prepare() {
    let repo = common::temp_repo();
    let scenario_path = write_scenario(&repo, &ios_scenario_yaml(8791));

    let mut mock = MockRunner::new();
    script_prepare_to_prepublish(&mut mock, &repo, "", "?? .qaren/\0 M test-app/App.tsx\0");

    let receipt = prepare(&mut mock, &prepare_args(&scenario_path, false, None));
    assert_eq!(mock.remaining(), 0);
    assert_eq!(receipt.result, ReceiptResult::Failed);
    assert_eq!(
        receipt.failure.as_ref().unwrap().code,
        FailureCode::CandidateDrifted,
        "a tracked modification is real drift even next to qaren state"
    );
}

#[test]
fn i5_dry_run_lists_orphans_without_signals() {
    let repo = common::temp_repo();
    let scenario_path = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut inner = MockRunner::new();
    script_validation(&mut inner, &repo, IOS_TOOLS);
    inner.expect_run(
        "expo run:ios --help",
        CmdOutput::success(common::IOS_BUILD_HELP),
    );
    inner.expect_run("lsof", free_port());
    inner.expect_run("ls-files", CmdOutput::success(""));
    common::script_xcode(&mut inner);
    let mut runner = common::host::HostRunner::new(inner);
    runner.processes = Some(format!(
        "4242 1 {} 960.0 S Sun Nov 15 12:34:56 2026 netsimd /sdk/emulator/netsimd\n",
        unsafe { libc::geteuid() }
    ));
    let receipt = prepare(&mut runner, &prepare_args(&scenario_path, true, None));
    assert_eq!(receipt.result, ReceiptResult::Planned);
    assert_eq!(
        receipt.device_helpers[0].outcome,
        Some(qaren::device_helpers::Outcome::Listed)
    );
    assert_eq!(receipt.device_helpers[0].signals, Some(Vec::new()));
    assert!(runner
        .calls
        .iter()
        .all(|c| c.label != "device-helper-signal"));
    assert_eq!(
        runner
            .calls
            .iter()
            .filter(|c| c.label == "device-helpers")
            .count(),
        2
    );
    assert_eq!(runner.inner.remaining(), 0);
    assert!(!repo.join(".qaren").exists());
}

#[test]
fn dry_run_plans_without_allocating() {
    let repo = common::temp_repo();
    let scenario_path = write_scenario(&repo, &ios_scenario_yaml(8791));

    let mut mock = MockRunner::new();
    script_validation(&mut mock, &repo, IOS_TOOLS);
    mock.expect_run(
        "expo run:ios --help",
        CmdOutput::success(common::IOS_BUILD_HELP),
    );
    mock.expect_run("lsof", free_port());
    mock.expect_run("ls-files", CmdOutput::success(""));
    common::script_xcode(&mut mock);

    let receipt = prepare(&mut mock, &prepare_args(&scenario_path, true, None));
    assert_eq!(receipt.result, ReceiptResult::Planned);
    assert_eq!(mock.remaining(), 0);
    assert!(!receipt.planned_commands.is_empty());
    assert!(receipt
        .planned_commands
        .iter()
        .any(|c| c.contains("expo run:ios")));
    assert!(
        !repo.join(".qaren").exists(),
        "dry-run must not create run records"
    );
}

#[test]
fn ios_reuse_dry_run_lists_each_launch_step_once_in_execution_order() {
    use qaren::adapters::{ios, metro};
    use qaren::buildplan::{
        save_json, state_path, ArtifactKind, BuildDecision, NativeCacheState, CACHE_SCHEMA,
    };
    use qaren::exec::CmdSpec;

    let repo = common::temp_repo();
    let project = repo.join("test-app");
    let yaml = ios_scenario_yaml(8791);
    let scenario = common::scenario_from(&yaml);
    let scenario_path = write_scenario(&repo, &yaml);
    let artifact = repo.join("cached.app");
    std::fs::create_dir_all(&artifact).unwrap();
    std::fs::write(artifact.join("binary"), b"cached app").unwrap();
    let files = "test-app/package.json\0";
    let mut fp_runner = qaren::exec::MockRunner::new();
    fp_runner.expect_run("ls-files", CmdOutput::success(files));
    common::script_xcode(&mut fp_runner);
    let fp = qaren::fingerprint::compute(&mut fp_runner, &repo, &project, "ios").unwrap();
    assert!(fp.complete);
    let artifact = common::seed_store(
        &scenario_path.parent().unwrap().join(".native-store"),
        "ios",
        &fp.value,
        &artifact,
        ArtifactKind::AppBundle,
    )
    .path;
    let cache = NativeCacheState {
        schema: CACHE_SCHEMA.to_string(),
        fingerprint_parts: Default::default(),
        platform: "ios".to_string(),
        app_id: scenario.candidate.app_id.clone(),
        worktree_root: repo.to_path_buf(),
        fingerprint: fp.value,
        built_at: "2026-10-05T00:00:00Z".to_string(),
        candidate_sha: "b".repeat(40),
        lockfile_sha256: "c".repeat(64),
        generated_native_dirs: vec!["ios".to_string()],
        artifact: None,
    };
    save_json(
        &state_path(&repo, "ios", &scenario.candidate.app_id),
        &cache,
    )
    .unwrap();

    let mut mock = MockRunner::new();
    script_validation(&mut mock, &repo, IOS_TOOLS);
    mock.expect_run(
        "expo run:ios --help",
        CmdOutput::success(common::IOS_BUILD_HELP),
    );
    mock.expect_run("lsof", free_port());
    mock.expect_run("ls-files", CmdOutput::success(files));
    common::script_xcode(&mut mock);
    let receipt = prepare(&mut mock, &prepare_args(&scenario_path, true, None));
    assert_eq!(receipt.result, ReceiptResult::Planned);
    assert_eq!(
        receipt.build.as_ref().unwrap().decision,
        BuildDecision::Reuse
    );
    assert_eq!(mock.remaining(), 0);

    let ios_spec = scenario.ios.as_ref().unwrap();
    let mut expected = vec![
        CmdSpec::new(
            "pnpm-install",
            "pnpm",
            &["install", "--frozen-lockfile"],
            scenario.deadlines.install_deps_seconds,
        ),
        ios::create_spec(
            &ios::sim_name(&receipt.run_id),
            &ios_spec.device_type,
            &ios_spec.runtime,
        ),
        ios::bootstatus_spec("<udid>", scenario.deadlines.device_boot_seconds),
        metro::start_spec(&project, 8791, metro::Listen::Loopback, false, &[], None),
        ios::install_app_spec("<udid>", &artifact),
        metro::request_probe_spec(8791),
        metro::manifest_spec(8791, "ios"),
    ];
    expected.extend(ios::lane_read_specs("<udid>"));
    expected.extend(ios::devmenu_defaults_specs("<udid>", &cache.app_id));
    expected.extend([
        ios::launch_spec("<udid>", &cache.app_id, 8791),
        ios::app_container_spec("<udid>", &cache.app_id),
        ios::launchctl_list_spec("<udid>"),
    ]);
    assert_eq!(
        receipt.planned_commands,
        expected.iter().map(CmdSpec::rendered).collect::<Vec<_>>()
    );
}

#[test]
fn dry_run_plans_generated_native_regeneration_before_every_build_route() {
    use qaren::buildplan::{save_json, state_path, BuildDecision, NativeCacheState, CACHE_SCHEMA};
    use qaren::scenario::{AndroidUsbSpec, IosWorkspaceBuild, Platform};
    for route in ["ios", "ios-workspace", "android-farm", "android-usb"] {
        for incomplete in [false, true] {
            for generated in [false, true] {
                let repo = common::temp_repo();
                let project = repo.join("test-app");
                let scenario_yaml = if route.starts_with("ios") {
                    ios_scenario_yaml(8791)
                } else {
                    common::android_scenario_yaml(8792)
                };
                let mut scenario = common::scenario_from(&scenario_yaml);
                scenario.deps.registry_auth_env = vec!["PRIVATE_REGISTRY_TOKEN".into()];
                let platform = if scenario.platform == Platform::Ios {
                    "ios"
                } else {
                    "android"
                };
                std::fs::create_dir_all(project.join(platform)).unwrap();
                let mut files = "test-app/package.json\0".to_string();
                if incomplete {
                    std::fs::write(project.join("app.config.js"), "module.exports = {};\n")
                        .unwrap();
                    files.push_str("test-app/app.config.js\0");
                }
                if !generated {
                    std::fs::write(project.join(platform).join("native-input"), "native").unwrap();
                    files.push_str(&format!("test-app/{platform}/native-input\0"));
                }
                if route == "ios-workspace" {
                    let workspace = project.join("ios/App.xcworkspace");
                    std::fs::create_dir_all(&workspace).unwrap();
                    std::fs::write(workspace.join("contents.xcworkspacedata"), "<Workspace/>")
                        .unwrap();
                    scenario.build.ios_workspace = Some(IosWorkspaceBuild {
                        workspace: "ios/App.xcworkspace".to_string(),
                        scheme: "App".to_string(),
                    });
                } else if route == "android-usb" {
                    scenario.android = None;
                    scenario.android_usb = Some(AndroidUsbSpec {
                        serial: "test-usb-device".to_string(),
                        adb_server_port: Some(15037),
                    });
                }
                let yaml = serde_yaml::to_string(&scenario).unwrap();
                let scenario_path = write_scenario(&repo, &yaml);
                let mut fp_runner = qaren::exec::MockRunner::new();
                fp_runner.expect_run("ls-files", CmdOutput::success(&files));
                if incomplete && platform == "ios" {
                    common::script_expo_fingerprint_unresolvable(&mut fp_runner);
                } else if platform == "ios" {
                    common::script_xcode(&mut fp_runner);
                } else if incomplete {
                    common::script_expo_fingerprint_unresolvable(&mut fp_runner);
                }
                let fp = qaren::fingerprint::compute(&mut fp_runner, &repo, &project, platform)
                    .unwrap()
                    .with_ios_workspace(scenario.build.ios_workspace.as_ref());
                let cache = NativeCacheState {
                    schema: CACHE_SCHEMA.to_string(),
                    fingerprint_parts: Default::default(),
                    platform: platform.to_string(),
                    app_id: scenario.candidate.app_id.clone(),
                    worktree_root: repo.to_path_buf(),
                    fingerprint: if incomplete {
                        fp.value
                    } else {
                        "rnfp1:old".to_string()
                    },
                    built_at: "2026-10-05T00:00:00Z".to_string(),
                    candidate_sha: "b".repeat(40),
                    lockfile_sha256: "c".repeat(64),
                    generated_native_dirs: vec![platform.to_string()],
                    artifact: None,
                };
                save_json(
                    &state_path(&repo, platform, &scenario.candidate.app_id),
                    &cache,
                )
                .unwrap();
                let mut mock = MockRunner::new();
                let usb_tools = ["git", "pnpm", "node", "lsof", "curl", "ps", "java"];
                script_validation(
                    &mut mock,
                    &repo,
                    if platform == "ios" {
                        IOS_TOOLS
                    } else if route == "android-usb" {
                        &usb_tools
                    } else {
                        ANDROID_TOOLS
                    },
                );
                if route == "ios" {
                    mock.expect_run(
                        "expo run:ios --help",
                        CmdOutput::success(common::IOS_BUILD_HELP),
                    );
                }
                mock.expect_run("lsof", free_port());
                if platform == "android" {
                    mock.expect_run("lsof", free_port());
                }
                mock.expect_run("ls-files", CmdOutput::success(&files));
                if incomplete && platform == "ios" {
                    common::script_expo_fingerprint_unresolvable(&mut mock);
                } else if platform == "ios" {
                    common::script_xcode(&mut mock);
                } else if incomplete {
                    common::script_expo_fingerprint_unresolvable(&mut mock);
                }
                let sdk = (platform == "android").then(|| android_sdk(&repo));
                let receipt = prepare(
                    &mut mock,
                    &prepare_args(
                        &scenario_path,
                        true,
                        sdk.map(|path| path.to_string_lossy().into_owned()),
                    ),
                );
                assert_eq!(
                    receipt.result,
                    ReceiptResult::Planned,
                    "{route}: {:?}",
                    receipt.failure
                );
                assert_eq!(mock.remaining(), 0);
                let plan = receipt.build.unwrap();
                assert_eq!(
                    plan.decision,
                    if generated {
                        BuildDecision::Clean
                    } else {
                        BuildDecision::Incremental
                    }
                );
                assert_eq!(plan.regenerate_native_dir, generated);
                assert!(!receipt
                    .planned_commands
                    .join("\n")
                    .contains("PRIVATE_REGISTRY_TOKEN"));
                let prebuild = format!("pnpm exec expo prebuild --platform {platform} --clean");
                let regeneration: Vec<_> = receipt
                    .planned_commands
                    .iter()
                    .enumerate()
                    .filter(|(_, command)| **command == prebuild)
                    .collect();
                assert_eq!(
                    regeneration.len(),
                    usize::from(generated),
                    "{route}: {:?}",
                    receipt.planned_commands
                );
                if generated {
                    let compile = receipt
                        .planned_commands
                        .iter()
                        .position(|command| {
                            if route == "ios-workspace" {
                                command.starts_with("xcrun xcodebuild ")
                            } else {
                                command.starts_with(&format!("pnpm exec expo run:{platform} "))
                            }
                        })
                        .unwrap();
                    assert!(regeneration[0].0 < compile);
                }
                assert!(!mock.calls.iter().any(|spec| spec.label == "expo-prebuild"));
                assert!(!repo.join(".locks").exists());
            }
        }
    }
}

#[test]
fn revision_pin_mismatch_fails_validation() {
    let repo = common::temp_repo();
    let yaml =
        ios_scenario_yaml(8791).replace("revision: HEAD", &format!("revision: {}", "d".repeat(40)));
    let scenario_path = write_scenario(&repo, &yaml);

    let mut mock = MockRunner::new();
    mock.expect_run("git", CmdOutput::success(&format!("{}\n", repo.display())));
    mock.expect_run("git", CmdOutput::success(&format!("{}\n", "b".repeat(40))));

    let receipt = prepare(&mut mock, &prepare_args(&scenario_path, false, None));
    assert_eq!(receipt.result, ReceiptResult::Failed);
    assert_eq!(
        receipt.failure.as_ref().unwrap().code,
        FailureCode::CandidateRevisionMismatch
    );
}

#[test]
fn a_build_that_outlives_the_window_is_still_stopped_and_releases_the_lock() {
    let repo = common::temp_repo();
    let scenario_path = write_scenario(
        &repo,
        &format!(
            "{}deadlines:\n  build_seconds: 30\n",
            ios_scenario_yaml(8791)
        ),
    );
    let mut mock = MockRunner::new();
    script_ios_prepare_to_claim(&mut mock, &repo);
    mock.expect_spawn_piped("expo run:ios", 5000, "", None);
    mock.expect_run("ps", CmdOutput::success(LSTART));
    mock.expect_run("ps", CmdOutput::success("qaren-build"));
    // Teardown after the window expired: inventory, TERM, KILL, then proven absence.
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n5000 5000 S\n"));
    mock.expect_run("ps -p 5000 -o lstart=", CmdOutput::success(LSTART));
    mock.expect_run("ps -p 5000 -o stat=", CmdOutput::success("S"));
    mock.expect_run("lstart=", CmdOutput::success(LSTART));
    mock.expect_run("stat=", CmdOutput::success("S"));
    mock.expect_run("/bin/kill -TERM -- -5000", CmdOutput::success(""));
    mock.expect_run("lstart=", CmdOutput::success(LSTART));
    mock.expect_run("stat=", CmdOutput::success("S"));
    mock.expect_run("/bin/kill -KILL -- -5000", CmdOutput::success(""));
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
    let args = prepare_args(&scenario_path, false, None);

    let receipt = prepare(&mut mock, &args);

    assert_eq!(mock.remaining(), 0);
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.code, FailureCode::BuildFailed, "{failure:?}");
    // A silent build at 30 s: the idle floor of 300 s outlasts the 90 s window, which ends it.
    assert_eq!(
        failure.build_recovery().unwrap().reason,
        qaren::failure::RecoveryReason::BuildTimeLimit
    );
    assert_eq!(
        failure.limit.as_ref().unwrap().ended_by,
        qaren::failure::LimitEnd::Window
    );
    let record = RunRecord::load(&repo, &receipt.run_id).unwrap();
    assert!(record.resources.build_process().is_none(), "build stopped");
    assert!(record.resources.build_lock.is_none());
    assert!(!args.lock_root.join("native-build-ios").exists());
}

#[test]
fn build_budget_expiry_after_build_releases_lock_without_publication() {
    let repo = common::temp_repo();
    let scenario_path = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_ios_prepare_to_claim(&mut mock, &repo);
    mock.expect_spawn_piped("expo run:ios", 5000, "", Some(0));
    mock.expect_run("ps", CmdOutput::success(LSTART));
    mock.expect_run("ps", CmdOutput::success("qaren-build"));
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
    // Spend the whole window (three times the default limit) from the claim.
    mock.advance_on = Some(("ps -A".into(), 7_200_000));
    let args = prepare_args(&scenario_path, false, None);
    let receipt = prepare(&mut mock, &args);
    assert_eq!(receipt.result, ReceiptResult::Failed);
    let failure = receipt.failure.unwrap();
    assert_eq!(failure.code, FailureCode::BuildFailed);
    assert_eq!(
        failure.build_recovery().unwrap().reason,
        qaren::failure::RecoveryReason::BuildBudgetExhausted
    );
    let record = RunRecord::load(&repo, &receipt.run_id).unwrap();
    assert!(record.resources.build_lock.is_none());
    assert!(!args.lock_root.join("native-build-ios").exists());
    assert!(!qaren::buildplan::state_path(
        &record.candidate.repo_root,
        "ios",
        &record.candidate.app_id
    )
    .exists());
    let plan = record.build.unwrap();
    assert!(plan.artifact.is_none());
    assert!(!qaren::buildplan::store_dir(
        &args.native_cache_root,
        "ios",
        &record.candidate.app_id,
        &plan.fingerprint
    )
    .join("artifact.json")
    .exists());
    assert!(!mock.calls.iter().any(|call| call.label == "ios-app-info"));
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn build_process_death_fails_with_a_log_pointer_and_no_log_lines() {
    let repo = common::temp_repo();
    let scenario_path = write_scenario(&repo, &ios_scenario_yaml(8791));

    let mut mock = MockRunner::new();
    script_validation(&mut mock, &repo, IOS_TOOLS);
    mock.expect_run("lsof", free_port());
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 15:59:00 2026\n"));
    mock.expect_run("ps", CmdOutput::success("qaren prepare\n"));
    common::script_ios_deps(&mut mock);
    mock.expect_run("ls-files", CmdOutput::success(""));
    common::script_xcode(&mut mock);
    mock.expect_run("simctl create", CmdOutput::success(&format!("{UDID}\n")));
    mock.expect_run("simctl bootstatus", CmdOutput::success(""));
    mock.build_log = Some(format!(
        "CommandError: xcodebuild exited with error code 65\n{}\n",
        common::canary::line()
    ));
    mock.expect_spawn_piped("expo run:ios", 5000, "", Some(65));
    mock.expect_run("ps", CmdOutput::success(LSTART));
    mock.expect_run("ps", CmdOutput::success("qaren-build"));
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));

    let receipt = prepare(&mut mock, &prepare_args(&scenario_path, false, None));
    assert_eq!(receipt.result, ReceiptResult::Failed);
    assert!(!receipt.cleanup.contains_key("metro"));
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.code, FailureCode::BuildFailed);
    assert!(
        failure.next_action.contains("cleanup"),
        "cleanup must be the next action"
    );
    common::canary::assert_log_pointer(
        &receipt.to_json(),
        &std::fs::read(RunRecord::path(&repo, &receipt.run_id)).unwrap(),
        &RunRecord::run_dir(&repo, &receipt.run_id).join("logs/expo-run-ios.log"),
        &["error code 65"],
    );
    assert_eq!(mock.remaining(), 0, "the liveness probe must have run");
    let record = RunRecord::load(&repo, &receipt.run_id).unwrap();
    assert_eq!(record.phase, Phase::Failed);
    assert!(record.resources.build_lock.is_none());
    assert!(!prepare_args(&scenario_path, false, None)
        .lock_root
        .join("native-build-ios")
        .exists());
    assert!(
        record.resources.metro.is_none(),
        "Metro never starts before the build is published"
    );
    assert!(
        record.resources.ios_simulator.is_some(),
        "sim must stay recorded for cleanup"
    );
}

#[test]
fn expo_interface_failure_keeps_the_cause_and_remedy_after_build_cleanup() {
    for (explicit_versions, unresolved_cleanup) in
        [(true, false), (false, false), (true, true), (false, true)]
    {
        for placement in ["head", "middle", "tail", "after-long-line"] {
            let repo = common::temp_repo();
            let scenario_path = write_scenario(&repo, &ios_scenario_yaml(8791));
            let mut mock = MockRunner::new();
            script_validation(&mut mock, &repo, IOS_TOOLS);
            mock.expect_run("lsof", free_port());
            mock.expect_run("ps", CmdOutput::success("Wed Aug 12 15:59:00 2026\n"));
            mock.expect_run("ps", CmdOutput::success("qaren prepare\n"));
            common::script_ios_deps(&mut mock);
            mock.expect_run("ls-files", CmdOutput::success(""));
            common::script_xcode(&mut mock);
            mock.expect_run("simctl create", CmdOutput::success(&format!("{UDID}\n")));
            mock.expect_run("simctl bootstatus", CmdOutput::success(""));
            let diagnostic = if explicit_versions {
                include_str!("fixtures/ios-toolchain-mismatch.txt")
            } else {
                "ExpoModulesJSI.swiftinterface: error: cannot find type '__ObjC::expo'\n"
            };
            let diagnostic = format!(
                "ExpoModulesJSI.swiftinterface: error: cannot find type '__ObjC::expo'\n{diagnostic}"
            );
            let padding = "unrelated build output\n".repeat(450_000);
            let body = match placement {
                "head" => format!("{diagnostic}{padding}"),
                "middle" => format!("{padding}{diagnostic}{padding}"),
                "tail" => format!("{padding}{diagnostic}"),
                _ => format!("{}\n{diagnostic}", "x".repeat(9 * 1024 * 1024)),
            };
            mock.build_log = Some(format!("{body}{}", "unrelated build tail\n".repeat(40)));
            mock.expect_spawn_piped("expo run:ios", 5000, "", Some(65));
            mock.expect_run("ps", CmdOutput::success(LSTART));
            mock.expect_run("ps", CmdOutput::success("qaren-build"));
            mock.expect_run(
                "ps -A",
                if unresolved_cleanup {
                    CmdOutput::failed(1, "inventory unavailable")
                } else {
                    CmdOutput::success("1 1 S\n")
                },
            );
            let receipt = prepare(&mut mock, &prepare_args(&scenario_path, false, None));
            let failure = receipt.failure.as_ref().unwrap();
            assert_eq!(failure.code, FailureCode::BuildFailed);
            assert!(!receipt.cleanup.contains_key("metro"));
            assert_eq!(receipt.next_action, failure.next_action.to_string());
            assert!(receipt
                .next_action
                .starts_with(&format!("qaren cleanup {} --json", receipt.run_id)));
            let record = RunRecord::load(&repo, &receipt.run_id).unwrap();
            assert_eq!(
                record.resources.build_process().is_some(),
                unresolved_cleanup
            );
            assert!(record.resources.metro.is_none());
            assert_eq!(record.resources.build_lock.is_some(), unresolved_cleanup);
            if let Some(lock) = &record.resources.build_lock {
                assert!(lock.lock_dir.is_dir());
            }
            assert_eq!(
                record.failure.as_ref().unwrap().next_action,
                failure.next_action
            );
            assert!(receipt
                .next_action
                .contains("EXPO_USE_PRECOMPILED_MODULES=0"));
            assert!(receipt.next_action.contains("only after cleanup completes"));
            assert_eq!(
                receipt.outcomes["recovery_next_rung"],
                if explicit_versions {
                    "source-rebuild"
                } else {
                    "inspect-interface-compatibility"
                }
            );
            assert!(receipt.outcomes["recovery_unavailable_rungs"].contains("restart-device"));
            if explicit_versions {
                assert_eq!(
                    receipt.outcomes["build_failure_cause"],
                    "toolchain-newer-than-prebuilt"
                );
                assert!(failure.detail.contains("6.3.1"));
                assert!(failure.detail.contains("6.4"));
                assert!(failure
                    .evidence
                    .iter()
                    .all(|tail| !tail.contains("ExpoModulesCore")));
            } else {
                assert!(!receipt.outcomes.contains_key("build_failure_cause"));
                assert!(failure.detail.contains("compatibility is unproven"));
            }
            let json = serde_json::to_value(&receipt).unwrap();
            assert_eq!(json["failure"]["code"], "BUILD_FAILED");
            assert_eq!(json["next_action"], json["failure"]["next_action"]);
            assert_eq!(mock.remaining(), 0);
        }
    }
}

#[test]
fn recording_a_build_retires_run_output_and_publishes_to_the_machine_store_without_pruning() {
    let repo = common::temp_repo();
    let scenario_path = write_scenario(
        &repo,
        &format!(
            "{}deps:\n  registry_auth_env: [PRIVATE_REGISTRY_TOKEN]\n",
            ios_scenario_yaml(8797)
        ),
    );
    let retained_caches = ["test-app/ios/Pods/cached", "DerivedData/cached"];
    for cache in retained_caches {
        let path = repo.join(cache);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, b"retained cache").unwrap();
    }

    let products = repo
        .join("test-app")
        .join("ios")
        .join("build")
        .join("Build")
        .join("Products")
        .join("Debug-iphonesimulator");
    std::fs::create_dir_all(products.join("testapp.app")).unwrap();
    std::fs::write(products.join("testapp.app").join("binary"), b"native bits").unwrap();

    let store_root = scenario_path.parent().unwrap().join(".native-store");
    let older = repo.join("older.app");
    std::fs::create_dir_all(&older).unwrap();
    std::fs::write(older.join("binary"), b"old bits").unwrap();
    let older = common::seed_store(
        &store_root,
        "ios",
        &format!("rnfp1:{}", "a".repeat(64)),
        &older,
        qaren::buildplan::ArtifactKind::AppBundle,
    );

    let mut mock = MockRunner::new();
    script_validation(&mut mock, &repo, IOS_TOOLS);
    mock.expect_run("lsof", free_port());
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 15:59:00 2026\n"));
    mock.expect_run("ps", CmdOutput::success("qaren prepare\n"));
    common::script_ios_deps(&mut mock);
    mock.expect_run("ls-files", CmdOutput::success(""));
    common::script_xcode(&mut mock);
    mock.expect_run("simctl create", CmdOutput::success(&format!("{UDID}\n")));
    mock.expect_run(
        "simctl bootstatus",
        CmdOutput::success("Boot status: finished\n"),
    );
    // The ios/ dir is generated (untracked), so a clean build regenerates it.
    mock.expect_spawn_piped("expo prebuild", 5000, "", Some(0));
    mock.expect_run("ps", CmdOutput::success(LSTART));
    mock.expect_run("ps", CmdOutput::success("qaren-build"));
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
    common::script_finite_ios_build_only(&mut mock, "expo run:ios");
    script_ios_prepublish(&mut mock, "", |m| {
        m.expect_run("ls-files", CmdOutput::success(""));
        common::script_xcode(m);
    });
    common::script_ios_after_publish(
        &mut mock,
        CmdOutput::success(""),
        |m| common::script_proven_install(m, CmdOutput::success("")),
        common::script_ios_launch,
    );
    script_ios_readiness(&mut mock);
    mock.expect_run("ls-files", CmdOutput::success(""));
    common::script_xcode(&mut mock);

    let mut probing = RecordProbeRunner {
        inner: mock,
        repo: repo.to_path_buf(),
        run_id: format!(
            "ios-simulator-{}",
            qaren::timefmt::compact_utc(1_770_000_000_000)
        ),
        probe_label: "simctl-install".into(),
        observed: None,
        cancel_copy: None,
        copied_bytes: std::cell::Cell::new(0),
        at_probe: Some(Box::new(|run_dir| {
            let record: RunRecord =
                serde_json::from_slice(&std::fs::read(run_dir.join("run.json")).unwrap()).unwrap();
            let artifact = record.build.unwrap().artifact.unwrap();
            assert_eq!(
                qaren::buildplan::hash_artifact(&artifact.path).unwrap(),
                artifact.sha256
            );
        })),
    };
    let receipt = prepare(&mut probing, &prepare_args(&scenario_path, false, None));
    assert_eq!(
        receipt.result,
        ReceiptResult::Ready,
        "failure: {:?}",
        receipt.failure
    );

    let state = match qaren::buildplan::load_state(&repo, "ios", "com.rndevagent.testapp") {
        qaren::buildplan::StateStatus::Loaded(state) => state,
        other => panic!("expected recorded cache state, got {other:?}"),
    };
    let cached = &common::stored_record(&store_root, "ios", &state.fingerprint)
        .unwrap()
        .artifact;
    assert!(cached.path.starts_with(&store_root));
    assert!(cached.path.exists(), "the new artifact must survive");
    let reported = receipt.build.as_ref().unwrap().artifact.as_ref().unwrap();
    assert_eq!(reported.path, cached.path);
    assert_eq!(reported.sha256, cached.sha256);
    let installed_record: RunRecord =
        serde_json::from_str(probing.observed.as_ref().unwrap()).unwrap();
    assert!(installed_record.resources.build_process().is_none());
    let installed = installed_record.build.unwrap().artifact.unwrap();
    assert_eq!(cached.sha256, installed.sha256);
    assert_eq!(
        cached.sha256,
        qaren::buildplan::hash_artifact(&cached.path).unwrap()
    );
    let record = RunRecord::load(&repo, &receipt.run_id).unwrap();
    assert_eq!(record.build.unwrap().artifact.as_ref(), Some(cached));
    let install = probing
        .inner
        .calls
        .iter()
        .find(|c| c.label == "simctl-install")
        .unwrap();
    assert_eq!(installed.path, std::path::Path::new(&install.args[3]));
    assert!(
        !RunRecord::run_dir(&repo, &receipt.run_id)
            .join("ios-build")
            .exists(),
        "the run-owned output must retire after its verified cache copy is published"
    );
    assert_ne!(
        cached.sha256,
        qaren::buildplan::hash_artifact(&products.join("testapp.app")).unwrap()
    );
    assert_eq!(
        qaren::buildplan::hash_artifact(&older.path).unwrap(),
        older.sha256,
        "another fingerprint's stored build is never pruned"
    );
    assert_eq!(probing.inner.remaining(), 0);
    let prebuilds: Vec<_> = probing
        .inner
        .calls
        .iter()
        .filter(|spec| spec.label == "expo-prebuild")
        .collect();
    common::assert_registry_specs(&probing.inner.calls);
    assert_eq!(prebuilds.len(), 1);
    assert_eq!(prebuilds[0].program, "/bin/bash");
    assert_eq!(
        prebuilds[0].args[5..],
        [
            "pnpm",
            "exec",
            "expo",
            "prebuild",
            "--platform",
            "ios",
            "--clean"
        ]
    );
    for cache in retained_caches {
        assert_eq!(std::fs::read(repo.join(cache)).unwrap(), b"retained cache");
    }
}

#[test]
fn recording_a_build_retains_source_on_cache_or_evidence_publication_failure() {
    for fault in ["copy", "hash", "cache_save", "record_save"] {
        let repo = common::temp_repo();
        let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
        let mut mock = MockRunner::new();
        match fault {
            // A source altered after verification is refused at install, never installed.
            "hash" | "record_save" => {
                script_prepare_to_prepublish(&mut mock, &repo, "", "");
                mock.expect_run("ls-files", CmdOutput::success(""));
                common::script_xcode(&mut mock);
                if fault == "hash" {
                    common::script_ios_app_verification(&mut mock);
                }
            }
            _ => {
                script_prepare_to_recheck(&mut mock, &repo, "", "");
                mock.expect_run("ls-files", CmdOutput::success(""));
                common::script_xcode(&mut mock);
            }
        }
        let mut probing = RecordProbeRunner {
            inner: mock,
            repo: repo.to_path_buf(),
            run_id: format!(
                "ios-simulator-{}",
                qaren::timefmt::compact_utc(1_770_000_000_000)
            ),
            // The provenance recheck under the lock, after verification and before publication.
            probe_label: "git-head#2".into(),
            observed: None,
            cancel_copy: None,
            copied_bytes: std::cell::Cell::new(0),
            at_probe: Some(Box::new(move |run_dir| {
                let repo = run_dir.parent().unwrap();
                let cache = qaren::buildplan::cache_dir(repo);
                std::fs::create_dir_all(&cache).unwrap();
                match fault {
                    "copy" => {
                        std::fs::write(repo.join(".native-store"), b"not a directory").unwrap()
                    }
                    "hash" => std::fs::write(
                        run_dir.join("ios-build/testapp.app/binary"),
                        b"changed after verification",
                    )
                    .unwrap(),
                    "cache_save" => std::fs::create_dir(qaren::buildplan::state_path(
                        repo,
                        "ios",
                        "com.rndevagent.testapp",
                    ))
                    .unwrap(),
                    "record_save" => std::fs::create_dir(
                        run_dir.join(format!(".run.json.tmp.{}", std::process::id())),
                    )
                    .unwrap(),
                    _ => unreachable!(),
                }
            })),
        };
        let receipt = prepare(&mut probing, &prepare_args(&scenario, false, None));
        assert_eq!(
            receipt.result,
            if matches!(fault, "hash" | "record_save") {
                ReceiptResult::Failed
            } else {
                ReceiptResult::Ready
            },
            "{fault}"
        );
        assert!(
            !probing
                .inner
                .calls
                .iter()
                .any(|c| c.label == "simctl-install")
                || !matches!(fault, "hash" | "record_save"),
            "{fault}"
        );
        let source = RunRecord::run_dir(&repo, &receipt.run_id).join("ios-build/testapp.app");
        assert!(
            source.is_dir(),
            "{fault}: source must survive failed publication"
        );
        assert_eq!(
            receipt
                .build
                .as_ref()
                .unwrap()
                .artifact
                .as_ref()
                .unwrap()
                .path,
            source,
            "{fault}"
        );
        let record = RunRecord::load(&repo, &receipt.run_id).unwrap();
        assert_eq!(
            record.build.unwrap().artifact.unwrap().path,
            source,
            "{fault}"
        );
        let outcome = match fault {
            "copy" | "hash" => "artifact_cache",
            "cache_save" => "native_cache_state",
            "record_save" => "ios_build_output",
            _ => unreachable!(),
        };
        assert!(receipt.outcomes.contains_key(outcome), "{fault}");
        assert_eq!(probing.inner.remaining(), 0, "{fault}");
    }
}

#[test]
fn recording_a_build_does_not_retire_symlinked_paths() {
    for target in ["run", "output", "app"] {
        let repo = common::temp_repo();
        let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
        let mut mock = MockRunner::new();
        // A symlinked app bundle is retained but refused at install.
        if target == "app" {
            script_prepare_to_prepublish(&mut mock, &repo, "", "");
        } else {
            script_prepare_to_recheck(&mut mock, &repo, "", "");
        }
        mock.expect_run("ls-files", CmdOutput::success(""));
        common::script_xcode(&mut mock);
        let mut probing = RecordProbeRunner {
            inner: mock,
            repo: repo.to_path_buf(),
            run_id: format!(
                "ios-simulator-{}",
                qaren::timefmt::compact_utc(1_770_000_000_000)
            ),
            probe_label: "git-head#2".into(),
            observed: None,
            cancel_copy: None,
            copied_bytes: std::cell::Cell::new(0),
            at_probe: Some(Box::new(move |run_dir| {
                let path = match target {
                    "run" => run_dir.to_path_buf(),
                    "output" => run_dir.join("ios-build"),
                    "app" => run_dir.join("ios-build/testapp.app"),
                    _ => unreachable!(),
                };
                let elsewhere = run_dir.parent().unwrap().join("not-run-owned");
                std::fs::rename(&path, &elsewhere).unwrap();
                std::os::unix::fs::symlink(&elsewhere, &path).unwrap();
            })),
        };
        let receipt = prepare(&mut probing, &prepare_args(&scenario, false, None));
        if target == "app" {
            assert_eq!(
                receipt.failure.as_ref().map(|f| f.code),
                Some(FailureCode::ArtifactInstallFailed)
            );
            assert!(!probing
                .inner
                .calls
                .iter()
                .any(|c| c.label == "simctl-install"));
        } else {
            assert_eq!(receipt.result, ReceiptResult::Ready, "{target}");
        }
        let run_dir = RunRecord::run_dir(&repo, &receipt.run_id);
        let source = run_dir.join("ios-build/testapp.app");
        assert!(
            source.join("binary").is_file(),
            "{target}: must not delete through a symlink"
        );
        let link = match target {
            "run" => run_dir,
            "output" => run_dir.join("ios-build"),
            "app" => source,
            _ => unreachable!(),
        };
        assert!(
            std::fs::symlink_metadata(link).unwrap().is_symlink(),
            "{target}"
        );
        assert!(repo.join("not-run-owned").is_dir(), "{target}");
        assert_eq!(probing.inner.remaining(), 0, "{target}");
    }
}

#[test]
fn unproven_or_unpersisted_build_group_absence_retains_run_output() {
    for fault in ["unknown_group", "retirement_save"] {
        let repo = common::temp_repo();
        let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
        let mut mock = MockRunner::new();
        script_validation(&mut mock, &repo, IOS_TOOLS);
        mock.expect_run("lsof", free_port());
        mock.expect_run("ps", CmdOutput::success(LSTART));
        mock.expect_run("ps", CmdOutput::success("qaren prepare"));
        common::script_ios_deps(&mut mock);
        mock.expect_run("ls-files", CmdOutput::success(""));
        common::script_xcode(&mut mock);
        mock.expect_run("simctl create", CmdOutput::success(UDID));
        mock.expect_run("simctl bootstatus", CmdOutput::success(""));
        mock.expect_spawn_piped("expo run:ios", 5000, "", Some(0));
        mock.expect_run("ps", CmdOutput::success(LSTART));
        mock.expect_run("ps", CmdOutput::success("qaren-build"));
        mock.expect_run(
            "ps -A",
            if fault == "unknown_group" {
                CmdOutput::failed(1, "inventory unavailable")
            } else {
                CmdOutput::success("1 1 S\n")
            },
        );
        let mut probing = RecordProbeRunner {
            inner: mock,
            repo: repo.to_path_buf(),
            run_id: format!(
                "ios-simulator-{}",
                qaren::timefmt::compact_utc(1_770_000_000_000)
            ),
            probe_label: "ps-groups".into(),
            observed: None,
            cancel_copy: None,
            copied_bytes: std::cell::Cell::new(0),
            at_probe: Some(Box::new(move |run_dir| {
                if fault == "retirement_save" {
                    std::fs::create_dir(
                        run_dir.join(format!(".run.json.tmp.{}", std::process::id())),
                    )
                    .unwrap();
                }
            })),
        };
        let receipt = prepare(&mut probing, &prepare_args(&scenario, false, None));
        assert_eq!(receipt.result, ReceiptResult::Failed, "{fault}");
        assert_eq!(
            receipt.outcomes["build_lock_release"],
            "retained: the build group is not proven gone"
        );
        let record = RunRecord::load(&repo, &receipt.run_id).unwrap();
        assert!(record.resources.build_process().is_some(), "{fault}");
        assert!(
            record.resources.build_lock.unwrap().lock_dir.is_dir(),
            "{fault}"
        );
        assert!(
            RunRecord::run_dir(&repo, &receipt.run_id)
                .join("ios-build/testapp.app/binary")
                .is_file(),
            "{fault}"
        );
        assert!(matches!(
            qaren::buildplan::load_state(&repo, "ios", "com.rndevagent.testapp"),
            qaren::buildplan::StateStatus::Missing
        ));
        assert!(!probing
            .inner
            .calls
            .iter()
            .any(|spec| spec.label == "simctl-install"));
        assert_eq!(probing.inner.remaining(), 0, "{fault}");
    }
}

fn script_android_through_farm_allocation(mock: &mut MockRunner, repo: &std::path::Path) {
    script_android_through_farm_status(mock, repo, FREE_SLOT_LINE);
    mock.expect_run("lsof", free_port());
    let expected_holder = format!(
        "qaren-nuc-android-{}",
        qaren::timefmt::compact_utc(1_770_000_000_000)
    );
    mock.expect_run(
        "~/bin/android-farm start 1",
        CmdOutput::success(&format!(
            "started slot=1 serial=emulator-5554 adb_port=5555 lease={expected_holder}\n"
        )),
    );
    mock.expect_spawn(
        "ssh",
        Spawned {
            pid: 7000,
            pgid: 7000,
        },
    );
    mock.expect_run("ps", CmdOutput::success(&format!("{LSTART}\n")));
    mock.expect_run("ps", CmdOutput::success("ssh -N\n"));
    mock.expect_run("lsof", CmdOutput::success("7000\n"));
    mock.expect_run("ps", CmdOutput::success("7000\n"));
    mock.expect_run(
        "cat ~/.android/adbkey",
        CmdOutput::success("-----BEGIN PRIVATE KEY-----\nFAKE\n-----END PRIVATE KEY-----\n"),
    );
    mock.expect_spawn(
        "server nodaemon",
        Spawned {
            pid: 7100,
            pgid: 7100,
        },
    );
    mock.expect_run("ps", CmdOutput::success(&format!("{LSTART}\n")));
    mock.expect_run(
        "ps",
        CmdOutput::success("adb -L tcp:127.0.0.1:15037 nodaemon server\n"),
    );
    mock.expect_run("lsof", CmdOutput::success("7100\n"));
    mock.expect_run("ps", CmdOutput::success("7100\n"));
    mock.expect_run(
        "connect 127.0.0.1:5555",
        CmdOutput::success("connected to 127.0.0.1:5555\n"),
    );
    mock.expect_run(
        "-s 127.0.0.1:5555 get-state",
        CmdOutput::success("device\n"),
    );
}

#[test]
fn android_prepare_withdraws_an_absent_generated_dir_before_expo_run() {
    let repo = common::temp_repo();
    let scenario = write_scenario(&repo, &common::android_scenario_yaml(8792));
    let sdk = android_sdk(&repo);
    assert!(!repo.join("test-app/android").exists());
    let state_path = common::seed_generated_native_state(&repo, "android", "rnfp1:previous");
    let mut mock = MockRunner::new();
    script_android_through_farm_allocation(&mut mock, &repo);
    mock.expect_spawn_failure("expo run:android", "scripted build spawn failure");

    let receipt = prepare(
        &mut mock,
        &prepare_args(&scenario, false, Some(sdk.to_string_lossy().into_owned())),
    );

    let failure = receipt.failure.unwrap();
    assert_eq!(failure.code, FailureCode::BuildFailed);
    assert!(failure.detail.contains("scripted build spawn failure"));
    assert_eq!(mock.remaining(), 0);
    assert!(common::native_cache_state(&state_path)
        .generated_native_dirs
        .is_empty());
}

#[test]
fn android_prepare_removes_the_state_when_atomic_withdrawal_cannot_rewrite_it() {
    let repo = common::temp_repo();
    // The state filename fits the filesystem limit, while save_json's staging suffix exceeds it.
    let app_id = format!("com.{}", "a".repeat(238));
    let yaml = common::android_scenario_yaml(8792).replace("com.rndevagent.testapp", &app_id);
    let scenario = write_scenario(&repo, &yaml);
    let sdk = android_sdk(&repo);
    let seeded = common::seed_generated_native_state(&repo, "android", "rnfp1:previous");
    let mut state = common::native_cache_state(&seeded);
    state.app_id = app_id.clone();
    let state_path = qaren::buildplan::state_path(&repo, "android", &app_id);
    std::fs::write(&state_path, serde_json::to_vec(&state).unwrap()).unwrap();
    assert_eq!(
        qaren::buildplan::save_json(&state_path, &state)
            .unwrap_err()
            .raw_os_error(),
        Some(libc::ENAMETOOLONG)
    );
    let mut mock = MockRunner::new();
    script_android_through_farm_allocation(&mut mock, &repo);
    mock.expect_spawn_failure("expo run:android", "scripted build spawn failure");

    let receipt = prepare(
        &mut mock,
        &prepare_args(&scenario, false, Some(sdk.to_string_lossy().into_owned())),
    );

    assert_eq!(receipt.failure.unwrap().code, FailureCode::BuildFailed);
    assert_eq!(mock.remaining(), 0);
    assert!(!state_path.exists());
    assert!(receipt.outcomes["native_cache_state_withdrawal"]
        .contains("removed the native cache state instead"));
}

// Prepare does not tear down before failing: the receipt names this run's cleanup before the
// native-cache remedy, because the build lock and the allocated emulator are still owned.
#[test]
fn android_prepare_names_cleanup_before_the_remedy_when_withdrawal_and_removal_fail() {
    if unsafe { libc::geteuid() } == 0 {
        return;
    }
    let repo = common::temp_repo();
    let scenario = write_scenario(&repo, &common::android_scenario_yaml(8792));
    let sdk = android_sdk(&repo);
    let app = repo.join("test-app");
    std::fs::create_dir_all(app.join("android")).unwrap();
    std::fs::write(app.join("android/original"), b"original native inputs").unwrap();
    let state_path = common::seed_generated_native_state(&repo, "android", "rnfp1:previous");
    let state_before = std::fs::read(&state_path).unwrap();
    common::set_native_cache_writable(&repo, false);
    let mut mock = MockRunner::new();
    script_android_through_farm_allocation(&mut mock, &repo);

    let receipt = prepare(
        &mut mock,
        &prepare_args(&scenario, false, Some(sdk.to_string_lossy().into_owned())),
    );

    common::set_native_cache_writable(&repo, true);
    assert_eq!(mock.remaining(), 0);
    assert_eq!(receipt.result, ReceiptResult::Failed);
    let failure = receipt.failure.unwrap();
    assert_eq!(failure.code, FailureCode::BuildFailed);
    assert_eq!(
        failure.detail.as_str(),
        "QaReN could not update its native build record for this worktree, so it did not regenerate android/ and did not build."
    );
    let next = format!(
        "qaren cleanup {} --json; only after cleanup completes: Make `.qaren/native-cache` in this worktree writable for this user, or remove it, then run again.",
        receipt.run_id
    );
    assert_eq!(failure.next_action.as_str(), next);
    assert_eq!(receipt.next_action, next);
    assert!(receipt.outcomes["native_cache_state_withdrawal"]
        .contains("the state could not be removed either"));
    let record = RunRecord::load(&repo, &receipt.run_id).unwrap();
    assert!(record.resources.build_lock.is_some());
    assert!(record.resources.any_owned());
    assert!(!mock.calls.iter().any(|call| matches!(
        call.label.as_str(),
        "expo-prebuild" | "expo-run-android"
    )));
    assert_eq!(
        std::fs::read(app.join("android/original")).unwrap(),
        b"original native inputs"
    );
    assert_eq!(std::fs::read(&state_path).unwrap(), state_before);
}

// A clean regeneration, expo run:android to a ready app, and the candidate and fingerprint recheck.
fn script_android_clean_farm_build_to_ready(mock: &mut MockRunner) {
    mock.expect_spawn_piped(
        "expo prebuild --platform android --clean",
        5000,
        "",
        Some(0),
    );
    mock.expect_run("ps", CmdOutput::success(LSTART));
    mock.expect_run("ps", CmdOutput::success("qaren-build"));
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
    mock.expect_spawn(
        "expo run:android",
        Spawned {
            pid: 6000,
            pgid: 6000,
        },
    );
    mock.expect_run("ps", CmdOutput::success(&format!("{LSTART}\n")));
    mock.expect_run("ps", CmdOutput::success("node expo run:android\n"));
    mock.expect_run("ps", CmdOutput::success(&format!("{LSTART}\n")));
    mock.expect_run("ps", CmdOutput::success("S\n"));
    mock.expect_run("lsof", CmdOutput::success("6001\n"));
    mock.expect_run("ps", CmdOutput::success("6000\n"));
    mock.expect_run("curl", CmdOutput::success("packager-status:running"));
    mock.expect_run(
        "-s 127.0.0.1:5555 shell pm path",
        CmdOutput::success("package:/data/app/base.apk\n"),
    );
    mock.expect_run(
        "-s 127.0.0.1:5555 shell pidof",
        CmdOutput::success("12345\n"),
    );
    mock.expect_run("git", CmdOutput::success(&format!("{}\n", "b".repeat(40))));
    mock.expect_run("git", CmdOutput::success(""));
    mock.expect_run("ls-files", CmdOutput::success(""));
}

fn write_built_android_apk(app: &std::path::Path) {
    let apk = app.join("android/app/build/outputs/apk/debug/app-debug.apk");
    std::fs::create_dir_all(apk.parent().unwrap()).unwrap();
    std::fs::write(apk, b"apk bits").unwrap();
}

fn android_prepare_fingerprint(repo: &std::path::Path, app: &std::path::Path) -> String {
    let mut runner = qaren::exec::MockRunner::new();
    runner.expect_run("ls-files", CmdOutput::success(""));
    qaren::fingerprint::compute(&mut runner, repo, app, "android")
        .unwrap()
        .value
}

fn android_prepare_record(runs_root: &std::path::Path) -> RunRecord {
    let run_id = format!(
        "nuc-android-{}",
        qaren::timefmt::compact_utc(1_770_000_000_000)
    );
    RunRecord::load(runs_root, &run_id).unwrap()
}

// A former build-lock holder rewrote the record for other native inputs after this run planned an
// incremental build in the kept android/ dir. The run reproves provenance before compiling,
// withdraws the record, regenerates the dir, and records it again only after the build passes.
#[test]
fn android_prepare_regenerates_when_provenance_is_lost_before_the_build() {
    let repo = common::temp_repo();
    let scenario = write_scenario(&repo, &common::android_scenario_yaml(8792));
    let sdk = android_sdk(&repo);
    let app = repo.join("test-app");
    write_built_android_apk(&app);
    let fingerprint = android_prepare_fingerprint(&repo, &app);
    let state_path = common::seed_generated_native_state(&repo, "android", &fingerprint);
    let mut mock = MockRunner::new();
    script_android_through_farm_allocation(&mut mock, &repo);
    script_android_clean_farm_build_to_ready(&mut mock);
    let runs_root = repo.to_path_buf();
    let observed_state = state_path.clone();
    let mut rewrote = false;
    let prebuild_state = std::sync::Arc::new(std::sync::Mutex::new(None));
    let seen_at_prebuild = prebuild_state.clone();
    mock.observe = Some(Box::new(move |spec| {
        if !rewrote && spec.rendered().contains("android-farm status") {
            let record = android_prepare_record(&runs_root);
            assert_eq!(
                record.build.unwrap().decision,
                qaren::buildplan::BuildDecision::Incremental
            );
            let mut state = common::native_cache_state(&observed_state);
            state.fingerprint = "rnfp1:other-holder-inputs".to_string();
            qaren::buildplan::save_json(&observed_state, &state).unwrap();
            rewrote = true;
        }
        let mut seen = seen_at_prebuild.lock().unwrap();
        if spec.label == "expo-prebuild" && seen.is_none() {
            let state = common::native_cache_state(&observed_state);
            *seen = Some(state.generated_native_dirs.is_empty());
        }
    }));

    let receipt = prepare(
        &mut mock,
        &prepare_args(&scenario, false, Some(sdk.to_string_lossy().into_owned())),
    );

    assert_eq!(
        receipt.result,
        ReceiptResult::Ready,
        "failure: {:?}",
        receipt.failure
    );
    assert_eq!(mock.remaining(), 0);
    assert_eq!(*prebuild_state.lock().unwrap(), Some(true));
    let plan = receipt.build.unwrap();
    assert_eq!(plan.decision, qaren::buildplan::BuildDecision::Clean);
    assert!(plan.regenerate_native_dir);
    assert!(plan
        .evidence
        .iter()
        .any(|line| line.contains("compatibility was lost before the build lock was acquired")));
    let prebuild = mock
        .calls
        .iter()
        .find(|spec| spec.label == "expo-prebuild")
        .unwrap();
    assert_eq!(prebuild.args.last().map(String::as_str), Some("--clean"));
    assert!(receipt.outcomes.contains_key("clean_preparation"));
    let recorded = common::native_cache_state(&state_path);
    assert_eq!(recorded.generated_native_dirs, ["android"]);
    assert_eq!(recorded.fingerprint, fingerprint);
}

// A clean build planned while android/ was absent finds it generated by a former build-lock holder:
// the run regenerates it instead of building in a dir of unproven origin, then records it.
#[test]
fn android_prepare_regenerates_a_dir_that_appeared_before_the_clean_build() {
    let repo = common::temp_repo();
    let scenario = write_scenario(&repo, &common::android_scenario_yaml(8792));
    let sdk = android_sdk(&repo);
    let app = repo.join("test-app");
    assert!(!app.join("android").exists());
    let state_path = qaren::buildplan::state_path(&repo, "android", "com.rndevagent.testapp");
    let mut mock = MockRunner::new();
    script_android_through_farm_allocation(&mut mock, &repo);
    script_android_clean_farm_build_to_ready(&mut mock);
    let runs_root = repo.to_path_buf();
    let generated = app.clone();
    let mut appeared = false;
    mock.observe = Some(Box::new(move |spec| {
        if !appeared && spec.rendered().contains("android-farm status") {
            let plan = android_prepare_record(&runs_root).build.unwrap();
            assert_eq!(plan.decision, qaren::buildplan::BuildDecision::Clean);
            assert!(!plan.regenerate_native_dir);
            write_built_android_apk(&generated);
            appeared = true;
        }
    }));

    let receipt = prepare(
        &mut mock,
        &prepare_args(&scenario, false, Some(sdk.to_string_lossy().into_owned())),
    );

    assert_eq!(
        receipt.result,
        ReceiptResult::Ready,
        "failure: {:?}",
        receipt.failure
    );
    assert_eq!(mock.remaining(), 0);
    let plan = receipt.build.unwrap();
    assert_eq!(plan.decision, qaren::buildplan::BuildDecision::Clean);
    assert!(plan.regenerate_native_dir);
    let prebuild = mock
        .calls
        .iter()
        .find(|spec| spec.label == "expo-prebuild")
        .unwrap();
    assert_eq!(prebuild.args.last().map(String::as_str), Some("--clean"));
    assert!(receipt.outcomes.contains_key("clean_preparation"));
    assert_eq!(
        common::native_cache_state(&state_path).generated_native_dirs,
        ["android"]
    );
}

#[test]
fn android_build_route_records_install_provenance_from_the_hashed_apk() {
    let repo = common::temp_repo();
    let scenario_path = write_scenario(
        &repo,
        &format!(
            "{}deps:\n  registry_auth_env: [PRIVATE_REGISTRY_TOKEN]\n",
            common::android_scenario_yaml(8792)
        ),
    );
    let sdk = android_sdk(&repo);
    let retained_caches = [
        "test-app/android/build/cached",
        "test-app/android/app/build/cached",
        "test-app/android/.gradle/cached",
        "gradle-cache/cached",
    ];
    for cache in retained_caches {
        let path = repo.join(cache);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, b"retained cache").unwrap();
    }
    let apk = repo
        .join("test-app")
        .join("android")
        .join("app")
        .join("build")
        .join("outputs")
        .join("apk")
        .join("debug")
        .join("app-debug.apk");
    std::fs::create_dir_all(apk.parent().unwrap()).unwrap();
    std::fs::write(&apk, b"apk bits").unwrap();

    let mut mock = MockRunner::new();
    script_android_through_farm_allocation(&mut mock, &repo);
    // The android/ dir is generated (untracked), so a clean build regenerates it.
    script_android_clean_farm_build_to_ready(&mut mock);

    let receipt = prepare(
        &mut mock,
        &prepare_args(
            &scenario_path,
            false,
            Some(sdk.to_string_lossy().into_owned()),
        ),
    );
    assert_eq!(
        receipt.result,
        ReceiptResult::Ready,
        "failure: {:?}",
        receipt.failure
    );
    assert_eq!(mock.remaining(), 0);

    let record = RunRecord::load(&repo, &receipt.run_id).unwrap();
    let install = record
        .resources
        .app_install
        .as_ref()
        .expect("a ready build through the run's own adb server is install provenance");
    assert_eq!(install.app_id, "com.rndevagent.testapp");
    assert_eq!(install.serial, "127.0.0.1:5555");
    assert_eq!(install.server_port, 15037);
    assert_eq!(install.via, "expo-run-android");
    assert_eq!(
        install.artifact.sha256,
        qaren::candidate::sha256_hex(b"apk bits"),
        "the provenance hash is the hash of the artifact this run built and installed"
    );
    assert_eq!(install.artifact.kind, qaren::buildplan::ArtifactKind::Apk);
    assert!(!install.installed_at.is_empty());
    assert!(install.removal.is_none());
    let prebuilds: Vec<_> = mock
        .calls
        .iter()
        .filter(|spec| spec.label == "expo-prebuild")
        .collect();
    common::assert_registry_specs(&mock.calls);
    assert_eq!(prebuilds.len(), 1);
    assert_eq!(prebuilds[0].program, "/bin/bash");
    assert!(prebuilds[0].args[3].ends_with(r#"exec nice -n 10 "$@" >&2"#));
    assert_eq!(mock.piped_stdin_text(0), "start\n");
    assert_eq!(
        receipt.outcomes["build_policy:expo-prebuild"],
        "priority nice 10; jobs none"
    );
    assert_eq!(
        prebuilds[0].args[5..],
        [
            "pnpm",
            "exec",
            "expo",
            "prebuild",
            "--platform",
            "android",
            "--clean"
        ]
    );
    for cache in retained_caches {
        assert_eq!(std::fs::read(repo.join(cache)).unwrap(), b"retained cache");
    }
}

#[test]
fn recording_a_build_cancelled_mid_copy_preserves_previous_cache() {
    let repo = common::temp_repo();
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let run_id = format!(
        "ios-simulator-{}",
        qaren::timefmt::compact_utc(1_770_000_000_000)
    );
    let staged_binary = std::rc::Rc::new(std::cell::RefCell::new(std::path::PathBuf::new()));
    let copy_path = staged_binary.clone();
    let store_root = scenario.parent().unwrap().join(".native-store");
    let probe_store = store_root.clone();
    let previous = std::rc::Rc::new(std::cell::RefCell::new(std::path::PathBuf::new()));
    let previous_path = previous.clone();
    let saved_state = std::rc::Rc::new(std::cell::RefCell::new(Vec::new()));
    let expected_state = saved_state.clone();
    let state_path = qaren::buildplan::state_path(&repo, "ios", "com.rndevagent.testapp");
    let mut mock = MockRunner::new();
    script_prepare_to_prepublish(&mut mock, &repo, "", "");
    mock.expect_run("ls-files", CmdOutput::success(""));
    common::script_xcode(&mut mock);
    let mut probing = RecordProbeRunner {
        inner: mock,
        repo: repo.to_path_buf(),
        run_id: run_id.clone(),
        probe_label: "git-head#2".into(),
        observed: None,
        cancel_copy: Some(staged_binary),
        copied_bytes: std::cell::Cell::new(0),
        at_probe: Some(Box::new(move |run_dir| {
            let record: RunRecord =
                serde_json::from_slice(&std::fs::read(run_dir.join("run.json")).unwrap()).unwrap();
            let fp = record.build.as_ref().unwrap().fingerprint.clone();
            let root = record.candidate.repo_root.clone();
            *copy_path.borrow_mut() =
                qaren::buildplan::store_dir(&probe_store, "ios", "com.rndevagent.testapp", &fp)
                    .join(".pending")
                    .join("testapp.app/binary");
            std::fs::write(
                run_dir.join("ios-build/testapp.app/binary"),
                vec![7u8; 2 * 1024 * 1024],
            )
            .unwrap();
            let old_source = root.join("previous.app");
            std::fs::create_dir(&old_source).unwrap();
            std::fs::write(old_source.join("binary"), b"previous build").unwrap();
            let store = qaren::buildplan::open_native_store_root(&probe_store, true)
                .unwrap()
                .unwrap();
            let bucket =
                qaren::buildplan::store_dir(&probe_store, "ios", "com.rndevagent.testapp", &fp);
            let entry = store
                .entry(bucket.strip_prefix(&probe_store).unwrap(), true)
                .unwrap()
                .unwrap();
            let old = entry
                .copy_app(
                    &qaren::exec::MockRunner::new(),
                    &old_source,
                    std::ffi::OsStr::new("previous"),
                    &qaren::buildplan::hash_artifact(&old_source).unwrap(),
                )
                .unwrap()
                .retain()
                .path;
            let state = qaren::buildplan::NativeCacheState {
                schema: qaren::buildplan::CACHE_SCHEMA.into(),
                fingerprint_parts: Default::default(),
                platform: "ios".into(),
                app_id: "com.rndevagent.testapp".into(),
                worktree_root: root.clone(),
                fingerprint: fp,
                built_at: "previous".into(),
                candidate_sha: record.candidate.git_sha,
                lockfile_sha256: String::new(),
                generated_native_dirs: Vec::new(),
                artifact: None,
            };
            let path = qaren::buildplan::state_path(&root, "ios", "com.rndevagent.testapp");
            qaren::buildplan::save_json(&path, &state).unwrap();
            *expected_state.borrow_mut() = std::fs::read(path).unwrap();
            *previous_path.borrow_mut() = old;
        })),
    };
    let receipt = prepare(&mut probing, &prepare_args(&scenario, false, None));
    assert_eq!(receipt.result, ReceiptResult::Refused);
    assert_eq!(
        receipt.failure.as_ref().unwrap().code,
        FailureCode::RunCancelled
    );
    assert!(probing.copied_bytes.get() > 0 && probing.copied_bytes.get() < 2 * 1024 * 1024);
    assert_eq!(
        std::fs::read(previous.borrow().join("binary")).unwrap(),
        b"previous build"
    );
    assert_eq!(std::fs::read(&state_path).unwrap(), *saved_state.borrow());
    let staged = probing.cancel_copy.as_ref().unwrap().borrow();
    let staging_dir = staged.parent().unwrap().parent().unwrap();
    assert!(!staging_dir.exists());
    assert!(!staging_dir
        .parent()
        .unwrap()
        .join(qaren::buildplan::STORE_RECORD)
        .exists());
    assert!(!staging_dir.parent().unwrap().join(&run_id).exists());
    let record = RunRecord::load(&repo, &run_id).unwrap();
    assert!(record
        .build
        .unwrap()
        .artifact
        .unwrap()
        .path
        .starts_with(RunRecord::run_dir(&repo, &run_id)));
    assert_eq!(probing.inner.remaining(), 0);
}

#[test]
fn dry_run_reports_hash_only_parts_and_the_completeness_gate_without_its_reasons() {
    const CANARY: &str = "qaren-canary-private-pkg-5c1d";
    for (files, complete) in [
        ("test-app/package.json\0", true),
        ("test-app/package.json\0test-app/app.json\0", false),
    ] {
        let repo = common::temp_repo();
        let project = repo.join("test-app");
        std::fs::write(
            project.join("app.json"),
            format!("{{\"expo\":{{\"icon\":\"./{CANARY}/icon.png\"}}}}"),
        )
        .unwrap();
        let yaml = ios_scenario_yaml(8791);
        let scenario_path = write_scenario(&repo, &yaml);
        let mut fp_runner = qaren::exec::MockRunner::new();
        fp_runner.expect_run("ls-files", CmdOutput::success(files));
        common::script_xcode(&mut fp_runner);
        let fp = qaren::fingerprint::compute(&mut fp_runner, &repo, &project, "ios").unwrap();
        assert_eq!(fp.complete, complete);
        assert_eq!(
            fp.incompleteness
                .iter()
                .any(|reason| reason.contains(CANARY)),
            !complete,
            "the canary must reach the withheld reasons"
        );

        let mut mock = MockRunner::new();
        script_validation(&mut mock, &repo, IOS_TOOLS);
        mock.expect_run(
            "expo run:ios --help",
            CmdOutput::success(common::IOS_BUILD_HELP),
        );
        mock.expect_run("lsof", free_port());
        mock.expect_run("ls-files", CmdOutput::success(files));
        common::script_xcode(&mut mock);
        let receipt = prepare(&mut mock, &prepare_args(&scenario_path, true, None));

        assert_eq!(receipt.result, ReceiptResult::Planned);
        assert_eq!(mock.remaining(), 0);
        assert_eq!(
            receipt.build.as_ref().unwrap().fingerprint,
            fp.value,
            "the dry run plans with the same fingerprint the gate computes"
        );
        assert_eq!(
            receipt
                .outcomes
                .get("fingerprint_complete")
                .map(String::as_str),
            Some(complete.to_string().as_str())
        );
        let parts = fp
            .parts
            .iter()
            .map(|(part, hash)| format!("{part}={hash}"))
            .collect::<Vec<_>>()
            .join(" ");
        assert_eq!(receipt.outcomes.get("fingerprint_parts"), Some(&parts));
        let json = serde_json::to_string(&receipt).unwrap();
        assert!(!json.contains(CANARY), "{json}");
    }
}

#[test]
fn dry_run_records_static_expo_fallback_without_forbidding_reuse() {
    const CANARY: &str = "qaren-private-expo-failure-7f28";
    let repo = common::temp_repo();
    std::fs::write(
        repo.join("test-app/package.json"),
        r#"{"dependencies":{"expo":"56.0.23"}}"#,
    )
    .unwrap();
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_validation(&mut mock, &repo, IOS_TOOLS);
    mock.expect_run(
        "expo run:ios --help",
        CmdOutput::success(common::IOS_BUILD_HELP),
    );
    mock.expect_run("lsof", free_port());
    mock.expect_run("ls-files", CmdOutput::success("test-app/package.json\0"));
    mock.advance_on = Some(("require.resolve".to_string(), 243));
    mock.expect_run("require.resolve", CmdOutput::failed(1, CANARY));
    common::script_xcode(&mut mock);
    let receipt = prepare(&mut mock, &prepare_args(&scenario, true, None));
    assert_eq!(receipt.result, ReceiptResult::Planned);
    assert_eq!(mock.remaining(), 0);
    assert_eq!(
        receipt
            .outcomes
            .get("fingerprint_complete")
            .map(String::as_str),
        Some("true")
    );
    assert_eq!(
        receipt
            .outcomes
            .get("expo_fingerprint_ms")
            .map(String::as_str),
        Some("243")
    );
    assert_eq!(
        receipt
            .outcomes
            .get("expo_fingerprint_unavailable")
            .map(String::as_str),
        Some("@expo/fingerprint does not resolve through the app's expo install (exit 1)")
    );
    assert!(!serde_json::to_string(&receipt).unwrap().contains(CANARY));
}

#[test]
fn dry_run_total_timing_includes_the_fingerprint_computation() {
    let repo = common::temp_repo();
    let scenario_path = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    mock.advance_on = Some(("ls-files".to_string(), 4_434));
    script_validation(&mut mock, &repo, IOS_TOOLS);
    mock.expect_run(
        "expo run:ios --help",
        CmdOutput::success(common::IOS_BUILD_HELP),
    );
    mock.expect_run("lsof", free_port());
    mock.expect_run("ls-files", CmdOutput::success("test-app/package.json\0"));
    common::script_xcode(&mut mock);
    let receipt = prepare(&mut mock, &prepare_args(&scenario_path, true, None));

    assert_eq!(receipt.result, ReceiptResult::Planned);
    assert_eq!(mock.remaining(), 0);
    assert_eq!(receipt.timings_ms.get("total"), Some(&4_434));
}

#[test]
fn prepare_keeps_scenario_deadlines_when_app_config_disagrees() {
    let conflicting = "appId: com.rndevagent.testapp\ndevClientScheme: rndatest\ndeadlines:\n  install_deps_seconds: 30\n  build_seconds: 31\n  device_boot_seconds: 32\n";
    let explicit = format!(
        "{}deadlines:\n  build_seconds: 5400\n",
        ios_scenario_yaml(8791)
    );
    for (yaml, deps, build, boot) in [
        (explicit, 900, 5400, 420),
        (ios_scenario_yaml(8791), 900, 2400, 420),
    ] {
        let repo = common::temp_repo();
        let config_dir = repo.join("test-app/.qaren");
        std::fs::create_dir_all(&config_dir).unwrap();
        std::fs::write(config_dir.join("config.yaml"), conflicting).unwrap();
        let scenario = write_scenario(&repo, &yaml);
        let mut mock = MockRunner::new();
        script_ios_prepare(&mut mock, &repo, CmdOutput::success(""));
        let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));
        assert_eq!(
            receipt.result,
            ReceiptResult::Ready,
            "{}",
            receipt.to_json()
        );
        assert_eq!(mock.remaining(), 0);
        let record = RunRecord::load(&repo, &receipt.run_id).unwrap();
        assert_eq!(record.scenario.deadlines.install_deps_seconds, deps);
        assert_eq!(record.scenario.deadlines.build_seconds, build);
        assert_eq!(record.scenario.deadlines.device_boot_seconds, boot);
        let timeout = |label: &str| {
            mock.calls
                .iter()
                .find(|call| call.label == label)
                .unwrap()
                .timeout_seconds
        };
        assert_eq!(timeout("pnpm-install"), deps);
        // The compile's timeout is the build window: three times the limit, at most 7200 s.
        assert_eq!(timeout("expo-run-ios"), (build * 3).min(7200));
        assert_eq!(timeout("simctl-bootstatus"), boot);
        assert_eq!(
            std::fs::read_to_string(config_dir.join("config.yaml")).unwrap(),
            conflicting
        );
    }
}

const BORROWED: &str = "1DC408C4-51DA-4C4F-ACA1-39881C916FDD";

fn borrowed_inventory(state: &str) -> String {
    serde_json::json!({"devices": {"com.apple.CoreSimulator.SimRuntime.iOS-26-4": [{
        "udid": BORROWED,
        "name": "qa-lane",
        "state": state,
        "isAvailable": true,
        "deviceTypeIdentifier": "com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro",
    }]}})
    .to_string()
}

fn borrowed_args(scenario_path: &std::path::Path, boot_device: bool) -> PrepareArgs {
    let mut args = prepare_args(scenario_path, false, None);
    args.device = Some(BORROWED.to_string());
    args.boot_device = boot_device;
    args.new_device = false;
    args
}

fn clear_admission() -> CmdOutput {
    CmdOutput::success(
        &serde_json::json!({"v":1,"platform":"ios","deviceId":BORROWED,"status":"clear"})
            .to_string(),
    )
}

fn script_borrowed_until_lease(mock: &mut MockRunner, repo: &std::path::Path, state: &str) {
    script_validation(mock, repo, IOS_TOOLS);
    mock.expect_run(
        "simctl list devices -j",
        CmdOutput::success(&borrowed_inventory(state)),
    );
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 15:59:00 2026\n")); // self lstart
    mock.expect_run("ps", CmdOutput::success("qaren prepare\n")); // self command
}

// Everything a borrowed prepare runs up to (not including) the explicit boot stage.
fn script_borrowed_until_boot(mock: &mut MockRunner, repo: &std::path::Path, state: &str) {
    script_borrowed_until_lease(mock, repo, state);
    mock.expect_run("lsof", free_port()); // Metro port, checked under the lease
    mock.expect_run(
        "simctl list devices -j",
        CmdOutput::success(&borrowed_inventory(state)),
    );
    mock.expect_run(
        "fresh-install-preflight.js --platform ios --device",
        clear_admission(),
    );
    common::script_ios_deps(mock);
    mock.expect_run(
        "fresh-install-preflight.js --platform ios --device",
        clear_admission(),
    );
}

fn script_borrowed_after_boot(mock: &mut MockRunner, before_install: &str) {
    mock.expect_run("ls-files", CmdOutput::success(""));
    common::script_xcode(mock);
    script_borrowed_after_plan(mock, before_install);
}

fn script_borrowed_after_plan(mock: &mut MockRunner, before_install: &str) {
    let empty = |m: &mut MockRunner| {
        m.expect_run("ls-files", CmdOutput::success(""));
        common::script_xcode(m);
    };
    script_borrowed_build(mock);
    mock.expect_run("simctl list devices -j", CmdOutput::success(before_install));
    mock.expect_run("simctl install", CmdOutput::success(""));
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 16:01:00 2026"));
    mock.expect_run("ps", CmdOutput::success("S"));
    mock.expect_run("lsof", CmdOutput::success("6001"));
    mock.expect_run("ps", CmdOutput::success("6000"));
    common::script_metro_bind_ready(mock);
    mock.expect_run("qaren-request-probe", CmdOutput::success(""));
    mock.expect_run("expo-platform", CmdOutput::success(""));
    mock.expect_run("expo-platform", CmdOutput::success(""));
    mock.expect_run(
        "simctl list devices -j",
        CmdOutput::success(&borrowed_inventory("Booted")),
    );
    common::script_devmenu_defaults(mock, CmdOutput::success(""));
    common::script_ios_launch(mock);
    script_ios_readiness(mock);
    empty(mock);
    mock.expect_run(
        "simctl list devices -j",
        CmdOutput::success(&borrowed_inventory("Booted")),
    );
}

fn script_borrowed_build(mock: &mut MockRunner) {
    common::script_finite_ios_build_only(mock, "expo run:ios");
    script_ios_prepublish(mock, "", |m| {
        m.expect_run("ls-files", CmdOutput::success(""));
        common::script_xcode(m);
    });
    common::script_ios_app_verification(mock);
    common::script_ios_metro_spawn(mock);
}

fn replace_borrowed_lease_on(mock: &mut MockRunner, repo: &std::path::Path, command: &'static str) {
    let lock = repo.join(".locks").join(qaren::lease::lock_name(
        qaren::scenario::Platform::Ios,
        BORROWED,
    ));
    mock.observe = Some(Box::new(move |spec| {
        if spec.rendered().contains(command) {
            let mut holder = qaren::buildplan::read_holder(&lock).unwrap();
            holder.run_id = "replacement-run".to_string();
            holder.holder = "replacement-holder".to_string();
            qaren::buildplan::save_json(&lock.join("holder.json"), &holder).unwrap();
        }
    }));
}

// Every device effect happens while the durable record names this run's lease and the borrowed target.
fn observe_borrowed_custody(mock: &mut MockRunner, runs_root: &std::path::Path) {
    let runs_root = runs_root.to_path_buf();
    mock.observe = Some(Box::new(move |spec: &qaren::exec::CmdSpec| {
        if !matches!(
            spec.label.as_str(),
            "fresh-install-admission"
                | "pnpm-install"
                | "simctl-bootstatus"
                | "simctl-install"
                | "simctl-launch"
        ) {
            return;
        }
        let run = std::fs::read_dir(&runs_root)
            .unwrap()
            .filter_map(Result::ok)
            .find(|e| {
                e.file_name()
                    .to_string_lossy()
                    .starts_with("ios-simulator-")
            })
            .expect("run directory claimed before any effect");
        let record = RunRecord::load(&runs_root, &run.file_name().to_string_lossy()).unwrap();
        assert!(record.resources.device_borrowed, "{}", spec.label);
        assert_eq!(
            record.resources.ios_simulator.as_ref().unwrap().udid,
            BORROWED
        );
        let lease = record.resources.lease.as_ref().expect("lease recorded");
        let holder = qaren::buildplan::read_holder(&lease.lock_dir).expect("lease held");
        assert_eq!(holder.run_id, record.run_id);
        assert_eq!(holder.holder, lease.holder);
        assert_eq!(
            lease.lock_dir.file_name().unwrap().to_string_lossy(),
            qaren::lease::lock_name(qaren::scenario::Platform::Ios, BORROWED)
        );
    }));
}

fn labels(mock: &MockRunner) -> Vec<String> {
    mock.calls.iter().map(|c| c.label.clone()).collect()
}

fn script_cap_fallback_tail(mock: &mut MockRunner) {
    mock.expect_run("lsof", free_port());
    common::script_ios_deps(mock);
    mock.expect_run("ls-files", CmdOutput::success(""));
    common::script_xcode(mock);
    mock.expect_run("simctl create", CmdOutput::failed(1, "boom"));
}

fn assert_cap_fallback(repo: &std::path::Path, receipt: &qaren::receipt::Receipt, reason: &str) {
    assert_eq!(
        receipt.result,
        ReceiptResult::Failed,
        "{}",
        receipt.to_json()
    );
    let outcome = &receipt.outcomes["device_pool"];
    assert!(
        outcome.starts_with("fresh: the QaReN simulator pool is at ios.max_devices 1 and "),
        "{outcome}"
    );
    assert!(outcome.contains(reason), "{outcome}");
    let record = RunRecord::load(repo, &receipt.run_id).unwrap();
    assert_eq!(
        record.resources.ios_simulator.as_ref().unwrap().name,
        format!("qaren-{}", receipt.run_id)
    );
    assert!(record.resources.lease.is_none());
    assert!(!record.resources.device_borrowed);
    assert!(record.resources.pool_create_lock.is_none());
}

fn assert_no_simulator_power(mock: &MockRunner) {
    for call in &mock.calls {
        let rendered = call.rendered();
        for verb in [
            "create",
            "boot ",
            "bootstatus",
            "shutdown",
            "delete",
            "erase",
        ] {
            assert!(!rendered.contains(&format!("simctl {verb}")), "{rendered}");
        }
    }
}

fn assert_borrowed_status_and_cleanup(repo: &std::path::Path, run_id: &str) {
    let record = RunRecord::load(repo, run_id).unwrap();
    let lock = record.resources.lease.as_ref().unwrap().lock_dir.clone();
    let mut mock = MockRunner::new();
    mock.expect_run("lsof", CmdOutput::success("6001\n"));
    mock.expect_run("ps", CmdOutput::success("6000\n"));
    mock.expect_run("curl", CmdOutput::success("packager-status:running"));
    mock.expect_run(
        "simctl list devices -j",
        CmdOutput::success(&borrowed_inventory("Booted")),
    );
    mock.expect_run(
        "simctl get_app_container",
        CmdOutput::success("/containers/app\n"),
    );
    mock.expect_run(
        "simctl spawn",
        CmdOutput::success("512\t0\tUIKitApplication:com.rndevagent.testapp[abc]"),
    );
    let receipt = qaren::commands::status::status(&mut mock, repo, run_id);
    assert_eq!(
        receipt.result,
        ReceiptResult::Ready,
        "{}",
        receipt.to_json()
    );
    assert_eq!(mock.remaining(), 0);

    mock.expect_run("ps", CmdOutput::failed(1, "")); // prepare owner exited
    common::script_ios_metro_cleanup(&mut mock);
    let receipt = qaren::commands::cleanup::cleanup(&mut mock, repo, run_id);
    assert_eq!(
        receipt.result,
        ReceiptResult::Cleaned,
        "{}",
        receipt.to_json()
    );
    assert_eq!(receipt.cleanup["simulator"], "kept");
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    assert!(!lock.exists());
    assert_eq!(RunRecord::load(repo, run_id).unwrap().phase, Phase::Cleaned);
    assert_no_simulator_power(&mock);
    assert_eq!(mock.remaining(), 0);
}

fn assert_no_borrowed_effects(mock: &MockRunner, repo: &std::path::Path) {
    assert!(!labels(mock).iter().any(|l| matches!(
        l.as_str(),
        "pnpm-install" | "fresh-install-admission" | "expo-run-ios" | "simctl-install"
    )));
    assert_no_simulator_power(mock);
    assert!(!repo
        .join(".locks")
        .join(qaren::lease::lock_name(
            qaren::scenario::Platform::Ios,
            BORROWED
        ))
        .exists());
    assert!(!std::fs::read_dir(repo)
        .unwrap()
        .filter_map(Result::ok)
        .any(|e| e
            .file_name()
            .to_string_lossy()
            .starts_with("ios-simulator-")));
}

#[test]
fn borrowed_booted_simulator_is_prepared_under_the_lease_without_creating_or_powering_it() {
    let repo = common::temp_repo();
    let scenario_path = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_borrowed_until_boot(&mut mock, &repo, "Booted");
    script_borrowed_after_boot(&mut mock, &borrowed_inventory("Booted"));
    observe_borrowed_custody(&mut mock, &repo);

    let receipt = prepare(&mut mock, &borrowed_args(&scenario_path, false));

    assert_eq!(
        receipt.result,
        ReceiptResult::Ready,
        "{:?}",
        receipt.failure
    );
    assert_eq!(mock.remaining(), 0);
    assert_no_simulator_power(&mock);
    let device = receipt.device.as_ref().unwrap();
    assert_eq!(device.ios_udid.as_deref(), Some(BORROWED));
    assert_eq!(device.ios_name.as_deref(), Some("qa-lane"));
    let record = RunRecord::load(&repo, &receipt.run_id).unwrap();
    assert_eq!(record.phase, Phase::Ready);
    assert!(record.resources.device_borrowed);
    assert_eq!(
        serde_json::to_value(&record).unwrap()["resources"]["borrowed_ios_stop"],
        serde_json::Value::Null,
        "prepare never arms a simulator stop"
    );
    let lease = record.resources.lease.as_ref().unwrap();
    assert_eq!(
        qaren::buildplan::read_holder(&lease.lock_dir)
            .unwrap()
            .run_id,
        receipt.run_id,
        "Ready retains the device lease for later cleanup"
    );
    for label in ["simctl-install", "simctl-launch"] {
        let call = mock.calls.iter().find(|c| c.label == label).unwrap();
        assert!(call.args.contains(&BORROWED.to_string()), "{label}");
    }
    let build = mock
        .calls
        .iter()
        .find(|c| c.label == "expo-run-ios")
        .unwrap();
    let device_pos = build.args.iter().position(|a| a == "--device").unwrap();
    assert_eq!(build.args[device_pos + 1], "generic");
    assert_eq!(
        labels(&mock)
            .iter()
            .filter(|l| *l == "fresh-install-admission")
            .count(),
        2
    );
    assert_borrowed_status_and_cleanup(&repo, &receipt.run_id);
}

#[test]
fn borrowed_shutdown_simulator_without_boot_permission_refuses_before_any_custody() {
    let repo = common::temp_repo();
    let scenario_path = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_validation(&mut mock, &repo, IOS_TOOLS);
    mock.expect_run(
        "simctl list devices -j",
        CmdOutput::success(&borrowed_inventory("Shutdown")),
    );

    let receipt = prepare(&mut mock, &borrowed_args(&scenario_path, false));

    assert_eq!(receipt.result, ReceiptResult::Refused);
    assert_eq!(
        receipt.failure.unwrap().code,
        FailureCode::DeviceUnavailable
    );
    assert_eq!(mock.remaining(), 0);
    assert_no_borrowed_effects(&mock, &repo);
}

#[test]
fn borrowed_shutdown_simulator_with_boot_permission_boots_it_once_under_the_lease() {
    let repo = common::temp_repo();
    let scenario_path = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_borrowed_until_boot(&mut mock, &repo, "Shutdown");
    mock.expect_run(
        "simctl list devices -j",
        CmdOutput::success(&borrowed_inventory("Shutdown")),
    );
    mock.expect_run(
        &format!("simctl bootstatus {BORROWED} -b"),
        CmdOutput::success("Boot status: finished\n"),
    );
    mock.expect_run(
        "simctl list devices -j",
        CmdOutput::success(&borrowed_inventory("Booted")),
    );
    script_borrowed_after_boot(&mut mock, &borrowed_inventory("Booted"));
    observe_borrowed_custody(&mut mock, &repo);

    let receipt = prepare(&mut mock, &borrowed_args(&scenario_path, true));

    assert_eq!(
        receipt.result,
        ReceiptResult::Ready,
        "{:?}",
        receipt.failure
    );
    assert_eq!(mock.remaining(), 0);
    let position = |label: &str| labels(&mock).iter().position(|l| l == label).unwrap();
    assert!(position("pnpm-install") < position("simctl-bootstatus"));
    assert!(position("simctl-bootstatus") < position("expo-run-ios"));
    assert_eq!(
        labels(&mock)
            .iter()
            .filter(|l| *l == "simctl-bootstatus")
            .count(),
        1
    );
    assert!(!labels(&mock).iter().any(|l| l == "simctl-create"));
    assert_borrowed_status_and_cleanup(&repo, &receipt.run_id);
}

#[test]
fn borrowed_booted_simulator_with_boot_permission_only_reproves_it_booted() {
    let repo = common::temp_repo();
    let scenario_path = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_borrowed_until_boot(&mut mock, &repo, "Booted");
    mock.expect_run(
        "simctl list devices -j",
        CmdOutput::success(&borrowed_inventory("Booted")),
    );
    mock.expect_run(
        "simctl list devices -j",
        CmdOutput::success(&borrowed_inventory("Booted")),
    );
    script_borrowed_after_boot(&mut mock, &borrowed_inventory("Booted"));

    let receipt = prepare(&mut mock, &borrowed_args(&scenario_path, true));

    assert_eq!(
        receipt.result,
        ReceiptResult::Ready,
        "{:?}",
        receipt.failure
    );
    assert_eq!(mock.remaining(), 0);
    assert_no_simulator_power(&mock);
}

#[test]
fn borrowed_selection_refuses_any_target_it_cannot_prove_exactly() {
    let booted = borrowed_inventory("Booted");
    let mut duplicate: serde_json::Value = serde_json::from_str(&booted).unwrap();
    let devices = duplicate["devices"]["com.apple.CoreSimulator.SimRuntime.iOS-26-4"]
        .as_array_mut()
        .unwrap();
    devices.push(devices[0].clone());
    for (index, output) in [
        CmdOutput::failed(1, "unavailable"),
        CmdOutput::success("not json"),
        CmdOutput::success("{}"),
        CmdOutput::success(&booted.replace(BORROWED, &BORROWED.to_lowercase())),
        CmdOutput::success(&booted.replace(BORROWED, "AAAABBBB-1111-2222-3333-444455556666")),
        CmdOutput::success(&booted.replace("Booted", "Booting")),
        CmdOutput::success(&booted.replace("iOS-26-4", "iOS-26-5")),
        CmdOutput::success(&booted.replace("iPhone-17-Pro", "iPhone-17")),
        CmdOutput::success(&booted.replace("\"isAvailable\":true", "\"isAvailable\":false")),
        CmdOutput::success(&duplicate.to_string()),
        CmdOutput {
            stderr: "incomplete".into(),
            ..CmdOutput::success(&booted)
        },
        CmdOutput::success(&format!("{booted}{}", " ".repeat(1024 * 1024))),
    ]
    .into_iter()
    .enumerate()
    {
        let repo = common::temp_repo();
        let scenario_path = write_scenario(&repo, &ios_scenario_yaml(8791));
        let mut mock = MockRunner::new();
        script_validation(&mut mock, &repo, IOS_TOOLS);
        let unavailable = index < 3 || index >= 10;
        for _ in 0..if unavailable { 3 } else { 1 } {
            mock.expect_run("simctl list devices -j", output.clone());
        }

        let receipt = prepare(&mut mock, &borrowed_args(&scenario_path, true));

        assert_eq!(
            receipt.result,
            ReceiptResult::Refused,
            "{:?}",
            output.stdout.get(..80)
        );
        assert_eq!(
            receipt.failure.unwrap().code,
            if unavailable {
                FailureCode::SimulatorInventoryUnavailable
            } else {
                FailureCode::DeviceUnavailable
            }
        );
        assert_eq!(mock.remaining(), 0);
        assert_no_borrowed_effects(&mock, &repo);
    }
}

#[test]
fn borrowed_selector_refuses_android_and_cooperative_scenarios_before_any_command() {
    let cooperative = ios_scenario_yaml(8791)
        .replace("metro:\n  port: 8791\n", "build:\n  owner: qaren\n")
        .replace("  dev_client_scheme: rndatest\n", "");
    common::scenario_from(&cooperative);
    for (yaml, code) in [
        (
            common::android_scenario_yaml(8792),
            FailureCode::PlatformUnsupported,
        ),
        (cooperative, FailureCode::ScenarioInvalid),
    ] {
        let repo = common::temp_repo();
        let scenario_path = write_scenario(&repo, &yaml);
        let mut mock = MockRunner::new();
        let receipt = prepare(&mut mock, &borrowed_args(&scenario_path, false));
        let failure = receipt.failure.expect("selector refused");
        assert_eq!(failure.code, code, "{failure:?}");
        assert!(mock.calls.is_empty(), "{:?}", labels(&mock));
        assert_no_borrowed_effects(&mock, &repo);
    }
    let repo = common::temp_repo();
    let scenario_path = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut args = prepare_args(&scenario_path, false, None);
    args.boot_device = true;
    let mut mock = MockRunner::new();
    let receipt = prepare(&mut mock, &args);
    assert_eq!(
        receipt.failure.unwrap().code,
        FailureCode::DeviceUnavailable
    );
    assert!(mock.calls.is_empty());
}

#[test]
fn borrowed_prepare_without_a_proven_process_birth_refuses_before_the_lease() {
    let repo = common::temp_repo();
    let scenario_path = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_validation(&mut mock, &repo, IOS_TOOLS);
    mock.expect_run(
        "simctl list devices -j",
        CmdOutput::success(&borrowed_inventory("Booted")),
    );
    mock.expect_run("ps", CmdOutput::failed(1, ""));
    mock.expect_run("ps", CmdOutput::failed(1, ""));

    let receipt = prepare(&mut mock, &borrowed_args(&scenario_path, false));

    assert_eq!(receipt.result, ReceiptResult::Refused);
    assert_eq!(
        receipt.failure.unwrap().code,
        FailureCode::OwnershipUnproven
    );
    assert_eq!(mock.remaining(), 0);
    assert_no_borrowed_effects(&mock, &repo);
}

fn plant_borrowed_holder(repo: &std::path::Path) -> qaren::lease::Lease {
    let identity = common::identity(4242, "Wed Aug 12 15:00:00 2026");
    let held = qaren::lease::acquire(
        &mut qaren::exec::MockRunner::new(),
        &repo.join(".locks"),
        qaren::scenario::Platform::Ios,
        BORROWED,
        "check-earlier",
        Some(identity.clone()),
    )
    .unwrap();
    let mut record = common::base_record(
        repo,
        &ios_scenario_yaml(8791),
        "check-earlier",
        Phase::Walking,
    );
    record.prepare = Some(identity);
    record.resources.lease = Some(held.clone());
    record.resources.device_borrowed = true;
    record.resources.ios_simulator = Some(qaren::runrecord::IosSimResource {
        udid: BORROWED.to_string(),
        name: "qa-lane".to_string(),
        device_type: "com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro".to_string(),
        runtime: "com.apple.CoreSimulator.SimRuntime.iOS-26-4".to_string(),
        ..Default::default()
    });
    record.save(repo).unwrap();
    held
}

#[test]
fn borrowed_prepare_never_takes_a_simulator_leased_by_a_live_run() {
    let repo = common::temp_repo();
    let held = plant_borrowed_holder(&repo);
    let scenario_path = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_borrowed_until_lease(&mut mock, &repo, "Booted");
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 15:00:00 2026\n")); // holder alive
    mock.expect_run("ps", CmdOutput::success("S\n"));

    let receipt = prepare(&mut mock, &borrowed_args(&scenario_path, false));

    assert_eq!(receipt.result, ReceiptResult::Refused);
    assert_eq!(receipt.failure.unwrap().code, FailureCode::DeviceBusy);
    assert_eq!(mock.remaining(), 0);
    assert_eq!(
        qaren::buildplan::read_holder(&held.lock_dir)
            .unwrap()
            .run_id,
        "check-earlier"
    );
    assert!(!labels(&mock).iter().any(|l| l == "pnpm-install"));
    assert_no_simulator_power(&mock);
    assert!(!std::fs::read_dir(&repo)
        .unwrap()
        .filter_map(Result::ok)
        .any(|e| e
            .file_name()
            .to_string_lossy()
            .starts_with("ios-simulator-")));
}

#[test]
fn borrowed_prepare_reclaims_a_dead_holder_through_its_own_cleanup_and_keeps_the_simulator() {
    let repo = common::temp_repo();
    let held = plant_borrowed_holder(&repo);
    let scenario_path = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_borrowed_until_lease(&mut mock, &repo, "Booted");
    mock.expect_run("ps", CmdOutput::success("")); // holder gone
    mock.expect_run("ps", CmdOutput::success("")); // its cleanup re-proves the owner gone
    mock.expect_run("lsof", free_port());
    mock.expect_run(
        "simctl list devices -j",
        CmdOutput::success(&borrowed_inventory("Shutdown")),
    );

    let receipt = prepare(&mut mock, &borrowed_args(&scenario_path, false));

    let failure = receipt
        .failure
        .as_ref()
        .expect("state changed under recovery");
    assert_eq!(failure.code, FailureCode::DeviceUnavailable, "{failure:?}");
    assert_eq!(mock.remaining(), 0);
    assert_no_simulator_power(&mock);
    let earlier = RunRecord::load(&repo, "check-earlier").unwrap();
    assert_eq!(earlier.phase, Phase::Cleaned);
    let record = RunRecord::load(&repo, &receipt.run_id).unwrap();
    assert_eq!(record.phase, Phase::Failed);
    assert_eq!(
        qaren::buildplan::read_holder(&held.lock_dir)
            .unwrap()
            .run_id,
        receipt.run_id,
        "the new run holds the lease and retains it for cleanup"
    );
    assert!(receipt.next_action.contains("qaren cleanup"));
    assert!(!labels(&mock).iter().any(|l| l == "pnpm-install"));
}

#[test]
fn borrowed_prepare_reaches_ready_after_dead_holder_recovery_and_cleanup_keeps_simulator() {
    let repo = common::temp_repo();
    plant_borrowed_holder(&repo);
    let scenario_path = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_borrowed_until_lease(&mut mock, &repo, "Booted");
    mock.expect_run("ps", CmdOutput::failed(1, ""));
    mock.expect_run("ps", CmdOutput::failed(1, ""));
    mock.expect_run("lsof", free_port());
    mock.expect_run(
        "simctl list devices -j",
        CmdOutput::success(&borrowed_inventory("Booted")),
    );
    mock.expect_run(
        "fresh-install-preflight.js --platform ios --device",
        clear_admission(),
    );
    common::script_ios_deps(&mut mock);
    mock.expect_run(
        "fresh-install-preflight.js --platform ios --device",
        clear_admission(),
    );
    script_borrowed_after_boot(&mut mock, &borrowed_inventory("Booted"));
    observe_borrowed_custody(&mut mock, &repo);

    let receipt = prepare(&mut mock, &borrowed_args(&scenario_path, false));

    assert_eq!(
        receipt.result,
        ReceiptResult::Ready,
        "{}",
        receipt.to_json()
    );
    assert_eq!(
        RunRecord::load(&repo, "check-earlier").unwrap().phase,
        Phase::Cleaned
    );
    assert_eq!(mock.remaining(), 0);
    assert_no_simulator_power(&mock);
    assert_borrowed_status_and_cleanup(&repo, &receipt.run_id);
}

#[test]
fn borrowed_target_or_lease_changed_during_build_blocks_install_and_ready() {
    for change in ["shutdown", "runtime", "lease"] {
        let repo = common::temp_repo();
        let scenario_path = write_scenario(&repo, &ios_scenario_yaml(8791));
        let mut mock = MockRunner::new();
        script_borrowed_until_boot(&mut mock, &repo, "Booted");
        mock.expect_run("ls-files", CmdOutput::success(""));
        common::script_xcode(&mut mock);
        script_borrowed_build(&mut mock);
        if change == "lease" {
            replace_borrowed_lease_on(&mut mock, &repo, "ps -A");
        } else {
            let inventory = if change == "shutdown" {
                borrowed_inventory("Shutdown")
            } else {
                borrowed_inventory("Booted").replace("iOS-26-4", "iOS-26-5")
            };
            mock.expect_run("simctl list devices -j", CmdOutput::success(&inventory));
        }
        common::script_ios_metro_cleanup(&mut mock);

        let receipt = prepare(&mut mock, &borrowed_args(&scenario_path, false));

        assert_eq!(receipt.result, ReceiptResult::Refused);
        assert_eq!(
            receipt.failure.unwrap().code,
            FailureCode::DeviceUnavailable
        );
        assert_eq!(mock.remaining(), 0);
        assert!(!labels(&mock).iter().any(|l| matches!(
            l.as_str(),
            "simctl-install" | "simctl-launch" | "simctl-bootstatus"
        )));
        let record = RunRecord::load(&repo, &receipt.run_id).unwrap();
        assert_eq!(record.phase, Phase::Failed);
        let lease = record.resources.lease.as_ref().unwrap();
        if change == "lease" {
            assert_eq!(
                qaren::buildplan::read_holder(&lease.lock_dir)
                    .unwrap()
                    .run_id,
                "replacement-run"
            );
        }
        let status = qaren::commands::status::status(&mut mock, &repo, &receipt.run_id);
        assert_eq!(status.result, ReceiptResult::Refused);
        assert_no_simulator_power(&mock);
    }
}

#[test]
fn borrowed_lease_replaced_between_install_attempts_blocks_retry_launch_and_ready() {
    let repo = common::temp_repo();
    let scenario_path = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_borrowed_until_boot(&mut mock, &repo, "Booted");
    mock.expect_run("ls-files", CmdOutput::success(""));
    common::script_xcode(&mut mock);
    script_borrowed_build(&mut mock);
    mock.expect_run(
        "simctl list devices -j",
        CmdOutput::success(&borrowed_inventory("Booted")),
    );
    mock.expect_run(
        "simctl install",
        CmdOutput::failed(
            1,
            "An error was encountered processing the command (domain=IXErrorDomain, code=2):\nFailed to create promise.",
        ),
    );
    replace_borrowed_lease_on(&mut mock, &repo, "simctl install");
    common::script_ios_metro_cleanup(&mut mock);

    let receipt = prepare(&mut mock, &borrowed_args(&scenario_path, false));

    assert_eq!(
        receipt.result,
        ReceiptResult::Refused,
        "{}",
        receipt.to_json()
    );
    assert_eq!(
        receipt.failure.unwrap().code,
        FailureCode::DeviceUnavailable
    );
    assert_eq!(mock.remaining(), 0);
    assert_eq!(
        labels(&mock)
            .iter()
            .filter(|l| *l == "simctl-install")
            .count(),
        1
    );
    assert!(!labels(&mock)
        .iter()
        .any(|l| matches!(l.as_str(), "simctl-devmenu-defaults" | "simctl-launch")));
    let record = RunRecord::load(&repo, &receipt.run_id).unwrap();
    assert_eq!(record.phase, Phase::Failed);
    assert_eq!(
        qaren::buildplan::read_holder(&record.resources.lease.as_ref().unwrap().lock_dir)
            .unwrap()
            .run_id,
        "replacement-run"
    );
    assert_no_simulator_power(&mock);
}

#[test]
fn borrowed_install_that_spends_the_budget_reports_the_install_timeout() {
    let repo = common::temp_repo();
    let scenario_path = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_borrowed_until_boot(&mut mock, &repo, "Booted");
    mock.expect_run("ls-files", CmdOutput::success(""));
    common::script_xcode(&mut mock);
    script_borrowed_build(&mut mock);
    mock.expect_run(
        "simctl list devices -j",
        CmdOutput::success(&borrowed_inventory("Booted")),
    );
    mock.expect_run(
        "simctl install",
        CmdOutput {
            timed_out: true,
            ..Default::default()
        },
    );
    mock.inner.advance_on = Some(("simctl install".into(), 10_000_000));
    mock.expect_run(
        "simctl get_app_container",
        CmdOutput::failed(2, "No such file or directory"),
    );
    common::script_ios_metro_cleanup(&mut mock);

    let receipt = prepare(&mut mock, &borrowed_args(&scenario_path, false));

    let failure = receipt.failure.as_ref().expect("budget spent must fail");
    assert_eq!(
        failure.code,
        FailureCode::ArtifactInstallFailed,
        "{failure:?}"
    );
    assert!(failure.detail.contains("(install-timeout):"), "{failure:?}");
    assert_eq!(mock.remaining(), 0);
    assert_no_simulator_power(&mock);
}

#[test]
fn borrowed_dry_run_plans_the_exact_target_without_creating_leasing_or_recording() {
    for (state, boot) in [("Booted", false), ("Shutdown", true)] {
        let repo = common::temp_repo();
        let scenario_path = write_scenario(&repo, &ios_scenario_yaml(8791));
        let mut mock = MockRunner::new();
        script_validation(&mut mock, &repo, IOS_TOOLS);
        mock.expect_run(
            "simctl list devices -j",
            CmdOutput::success(&borrowed_inventory(state)),
        );
        mock.expect_run(
            "expo run:ios --help",
            CmdOutput::success(common::IOS_BUILD_HELP),
        );
        mock.expect_run("lsof", free_port());
        mock.expect_run("ls-files", CmdOutput::success(""));
        common::script_xcode(&mut mock);
        let mut args = borrowed_args(&scenario_path, boot);
        args.dry_run = true;

        let receipt = prepare(&mut mock, &args);

        assert_eq!(
            receipt.result,
            ReceiptResult::Planned,
            "{:?}",
            receipt.failure
        );
        assert_eq!(mock.remaining(), 0);
        assert_no_borrowed_effects(&mock, &repo);
        assert_eq!(
            receipt.device.as_ref().unwrap().ios_udid.as_deref(),
            Some(BORROWED)
        );
        let planned = receipt.planned_commands.join("\n");
        assert!(!planned.contains("simctl create"), "{planned}");
        assert!(!planned.contains("<udid>"), "{planned}");
        assert!(
            planned.contains(&format!("simctl install {BORROWED}")),
            "{planned}"
        );
        assert_eq!(
            planned.contains(&format!("simctl bootstatus {BORROWED} -b")),
            boot,
            "{planned}"
        );
    }
}

#[test]
fn fresh_admission_prepare_preserves_cause_specific_recovery_and_retains_the_lease() {
    // AI-511: "timeout" is a scan that timed out on every wait the allowance fits.
    for case in ["foreign", "unknown", "timeout"] {
        let foreign = case == "foreign";
        let repo = common::temp_repo();
        let scenario_path = write_scenario(&repo, &ios_scenario_yaml(8791));
        let mut mock = MockRunner::new();
        script_borrowed_until_lease(&mut mock, &repo, "Booted");
        mock.expect_run("lsof", free_port());
        mock.expect_run(
            "simctl list devices -j",
            CmdOutput::success(&borrowed_inventory("Booted")),
        );
        // Scans that cost no time: 53 fit before the room for a 2 s wait is gone.
        for _ in 0..if case == "timeout" { 53 } else { 1 } {
            mock.expect_run(
                "fresh-install-preflight.js --platform ios --device",
                CmdOutput {
                    exit_code: Some(4),
                    ..CmdOutput::success(
                        &serde_json::json!({"v":1,"platform":"ios","deviceId":BORROWED,
                            "status":if foreign { "busy" } else { "unknown" },
                            "evidence": match case {
                                "foreign" => serde_json::json!({"reason":"driver_on_selected_device","pid":812}),
                                "unknown" => serde_json::json!({"reason":"scan_unavailable","pid":812}),
                                _ => serde_json::json!({"reason":"scan_timeout"}),
                            }})
                        .to_string(),
                    )
                },
            );
        }

        let receipt = prepare(&mut mock, &borrowed_args(&scenario_path, true));

        assert_eq!(receipt.result, ReceiptResult::Refused);
        assert_eq!(
            receipt.failure.as_ref().unwrap().code,
            if foreign {
                FailureCode::DeviceBusy
            } else {
                FailureCode::FreshInstallAdmissionUnknown
            }
        );
        assert_eq!(mock.remaining(), 0);
        assert!(!labels(&mock).iter().any(|l| l == "pnpm-install"));
        assert_no_simulator_power(&mock);
        let record = RunRecord::load(&repo, &receipt.run_id).unwrap();
        assert_eq!(record.phase, Phase::Failed);
        assert_eq!(
            qaren::buildplan::read_holder(&record.resources.lease.as_ref().unwrap().lock_dir)
                .unwrap()
                .run_id,
            receipt.run_id
        );
        assert!(receipt.next_action.contains(match case {
            "foreign" => "wait for the foreign process owner",
            // An out-of-time refusal keeps the advice of the other unknown refusals; it is not replaced by a
            // cleanup command.
            _ => "qaren doctor; restore process observation",
        }));
        let recovery = receipt.failure.as_ref().unwrap().build_recovery().unwrap();
        assert!(recovery.own_cleanup_required);
        assert_eq!(
            recovery.own_run_id.as_deref(),
            Some(receipt.run_id.as_str())
        );
        assert_eq!(
            recovery.action,
            match case {
                "foreign" => qaren::failure::RecoveryAction::WaitForOwner,
                // An out-of-time refusal keeps the recovery of the other unknown refusals.
                _ => qaren::failure::RecoveryAction::RestoreProcessObservation,
            }
        );
    }
}

#[test]
fn unsafe_native_root_fails_normal_prepare_and_read_only_dry_run() {
    use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
    for dry_run in [false, true] {
        let repo = common::temp_repo();
        let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
        let args = prepare_args(&scenario, dry_run, None);
        std::fs::DirBuilder::new()
            .mode(0o755)
            .create(&args.native_cache_root)
            .unwrap();
        let mut mock = MockRunner::new();
        script_validation(&mut mock, &repo, IOS_TOOLS);
        let receipt = prepare(&mut mock, &args);
        assert_eq!(receipt.result, ReceiptResult::Failed);
        let failure = receipt.failure.as_ref().unwrap();
        assert_eq!(failure.code, FailureCode::PrereqMissing);
        assert!(!failure.code.is_refusal());
        assert_eq!(
            failure.detail.to_string(),
            "native cache root: it has mode 0755 and needs mode 0700"
        );
        assert_eq!(
            receipt.next_action,
            "set QAREN_NATIVE_CACHE_ROOT to a supported private absolute directory with mode 0700; `qaren doctor` names the folder and its fix"
        );
        assert!(receipt.build.is_none());
        assert_eq!(mock.remaining(), 0);
        assert_eq!(
            std::fs::metadata(&args.native_cache_root)
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o755
        );
        assert!(!repo.join(".qaren").exists());
    }
}

const MEMBER_2: &str = "9F0E8C1A-0000-4000-8000-00000000000B";
const POOL_NAME: &str = "qaren-pool-earlier";
const IOS_TYPE: &str = "com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro";
const IOS_RUNTIME: &str = "com.apple.CoreSimulator.SimRuntime.iOS-26-4";

fn pool_args(scenario_path: &std::path::Path) -> PrepareArgs {
    let mut args = prepare_args(scenario_path, false, None);
    args.new_device = false;
    args
}

fn plant_member(repo: &std::path::Path, udid: &str) {
    qaren::pool::write(
        &repo.join(".pool"),
        &qaren::pool::PoolMember {
            schema: qaren::pool::POOL_SCHEMA.to_string(),
            udid: udid.to_string(),
            name: POOL_NAME.to_string(),
            device_type: IOS_TYPE.to_string(),
            runtime: IOS_RUNTIME.to_string(),
            created_by_run: "earlier".to_string(),
            created_at: "2026-10-22T00:00:00Z".to_string(),
        },
    )
    .unwrap();
}

// A real data directory for a test that does not look at the log store: its store is absent.
// One per test thread, removed when that thread ends.
fn sims_root() -> std::path::PathBuf {
    thread_local! {
        static ROOT: common::TempRepo = common::temp_dir("qaren-prepare-flow-sims");
    }
    ROOT.with(|root| root.to_path_buf())
}

fn sim_data(root: &std::path::Path, udid: &str) -> std::path::PathBuf {
    let data = root.join("CoreSimulator/Devices").join(udid).join("data");
    std::fs::create_dir_all(&data).unwrap();
    data
}

// A dummy log store under the simulator's data directory in `root`; returns the store path.
fn plant_log_store(root: &std::path::Path, udid: &str) -> std::path::PathBuf {
    let store = sim_data(root, udid).join("var/db/diagnostics");
    std::fs::create_dir_all(store.join("Persist")).unwrap();
    std::fs::write(store.join("Persist/0.tracev3"), "dummy").unwrap();
    store
}

fn pool_inventory(sims: &[(&str, &str, &str)]) -> String {
    pool_inventory_in(sims, Some(&sims_root()))
}

// `root` None leaves dataPath out, as an inventory that does not name it.
fn pool_inventory_in(sims: &[(&str, &str, &str)], root: Option<&std::path::Path>) -> String {
    let devices: Vec<_> = sims
        .iter()
        .map(|(udid, name, state)| {
            let mut device = serde_json::json!({
                "udid": udid, "name": name, "state": state, "isAvailable": true,
                "deviceTypeIdentifier": IOS_TYPE,
            });
            if let Some(root) = root {
                device["dataPath"] = sim_data(root, udid).to_str().unwrap().into();
            }
            device
        })
        .collect();
    serde_json::json!({"devices": {IOS_RUNTIME: devices}}).to_string()
}

fn member_inventory(state: &str) -> CmdOutput {
    CmdOutput::success(&pool_inventory(&[(BORROWED, POOL_NAME, state)]))
}

fn admission_for(udid: &str, status: &str) -> CmdOutput {
    CmdOutput {
        exit_code: Some(if status == "clear" { 0 } else { 4 }),
        ..CmdOutput::success(
            &serde_json::json!({"v":1,"platform":"ios","deviceId":udid,"status":status})
                .to_string(),
        )
    }
}

fn plant_pool_holder(repo: &std::path::Path, udid: &str, phase: Phase) -> qaren::lease::Lease {
    let identity = common::identity(4242, "Wed Aug 12 15:00:00 2026");
    let held = qaren::lease::acquire(
        &mut qaren::exec::MockRunner::new(),
        &repo.join(".locks"),
        qaren::scenario::Platform::Ios,
        udid,
        "check-earlier",
        Some(identity.clone()),
    )
    .unwrap();
    let mut record = common::base_record(repo, &ios_scenario_yaml(8791), "check-earlier", phase);
    record.prepare = Some(identity);
    record.resources.lease = Some(held.clone());
    record.resources.device_borrowed = true;
    record.resources.ios_simulator = Some(qaren::runrecord::IosSimResource {
        udid: udid.to_string(),
        name: POOL_NAME.to_string(),
        device_type: IOS_TYPE.to_string(),
        runtime: IOS_RUNTIME.to_string(),
        ..Default::default()
    });
    record.save(repo).unwrap();
    held
}

fn script_app_presence(mock: &mut MockRunner, installed: bool) {
    mock.expect_run(
        &format!("simctl listapps {BORROWED}"),
        CmdOutput::success(include_str!("fixtures/installed-apps.plist")),
    );
    mock.expect_run(
        "plutil -convert json -o -",
        CmdOutput::success(if installed {
            r#"{"com.rndevagent.testapp":{"CFBundleIdentifier":"com.rndevagent.testapp"}}"#
        } else {
            "{}"
        }),
    );
}

fn no_run_dir(repo: &std::path::Path) -> bool {
    !std::fs::read_dir(repo)
        .unwrap()
        .filter_map(Result::ok)
        .any(|e| {
            e.file_name()
                .to_string_lossy()
                .starts_with("ios-simulator-")
        })
}

fn pool_lease_dir(repo: &std::path::Path, udid: &str) -> std::path::PathBuf {
    repo.join(".locks").join(qaren::lease::lock_name(
        qaren::scenario::Platform::Ios,
        udid,
    ))
}

// Cleanup of a pool run: strict admission, shutdown with readback, the simulator kept and the lease released.
fn assert_pool_cleanup_keeps_member(repo: &std::path::Path, run_id: &str) {
    let lock = pool_lease_dir(repo, BORROWED);
    let mut mock = MockRunner::new();
    mock.expect_run("ps", CmdOutput::failed(1, "")); // prepare owner exited
    common::script_ios_metro_cleanup(&mut mock);
    mock.expect_run(
        &format!("fresh-install-preflight.js --platform ios --device {BORROWED}"),
        clear_admission(),
    );
    mock.expect_run("simctl list devices -j", member_inventory("Booted"));
    mock.expect_run(
        &format!("simctl shutdown {BORROWED}"),
        CmdOutput::success(""),
    );
    mock.expect_run("simctl list devices -j", member_inventory("Shutdown"));
    // The proven Shutdown and the data path the log store removal reads.
    mock.expect_run("simctl list devices -j", member_inventory("Shutdown"));
    let receipt = qaren::commands::cleanup::cleanup_with_runtime(
        &mut mock,
        repo,
        run_id,
        None,
        Some((
            std::path::Path::new("/usr/local/bin/node"),
            std::path::Path::new("/runtime"),
        )),
    );
    assert_eq!(
        receipt.result,
        ReceiptResult::Cleaned,
        "{}",
        receipt.to_json()
    );
    assert_eq!(receipt.cleanup["simulator"], "removed", "shut down");
    assert_eq!(receipt.cleanup["simulator_log"], "absent");
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    assert_eq!(mock.remaining(), 0);
    assert!(!mock
        .calls
        .iter()
        .any(|c| c.rendered().contains("simctl delete")));
    assert!(!lock.exists());
    assert!(qaren::pool::record_path(&repo.join(".pool"), BORROWED).exists());
}

// Everything after the claim of BORROWED until a reused member is ready; `member` is the inventory.
fn script_pool_reuse_tail(mock: &mut MockRunner, member: &dyn Fn(&str) -> CmdOutput) {
    mock.expect_run("lsof", free_port());
    mock.expect_run("simctl list devices -j", member("Shutdown"));
    mock.expect_run("fresh-install-preflight.js", clear_admission());
    common::script_ios_deps(mock);
    mock.expect_run("fresh-install-preflight.js", clear_admission());
    mock.expect_run("simctl list devices -j", member("Shutdown"));
    mock.expect_run(
        &format!("simctl bootstatus {BORROWED} -b"),
        CmdOutput::success("Boot status: finished\n"),
    );
    mock.expect_run("simctl list devices -j", member("Booted"));
    script_app_presence(mock, true);
    mock.expect_run(
        &format!("simctl uninstall {BORROWED} com.rndevagent.testapp"),
        CmdOutput::success(""),
    );
    script_app_presence(mock, false);
    mock.expect_run(
        &format!("simctl keychain {BORROWED} reset"),
        CmdOutput::success(""),
    );
    script_borrowed_after_boot(mock, &borrowed_inventory("Booted"));
}

// Records whether `store` exists when the first boot command for BORROWED runs.
fn store_at_boot(
    mock: &mut MockRunner,
    store: std::path::PathBuf,
) -> std::sync::Arc<std::sync::Mutex<Option<bool>>> {
    let seen = std::sync::Arc::new(std::sync::Mutex::new(None));
    let at_boot = seen.clone();
    mock.observe = Some(Box::new(move |spec| {
        let mut at_boot = at_boot.lock().unwrap();
        if at_boot.is_none() && spec.label == "simctl-bootstatus" {
            *at_boot = Some(store.exists());
        }
    }));
    seen
}

#[test]
fn pool_claim_removes_the_members_log_store_before_boot() {
    let repo = common::temp_repo();
    plant_member(&repo, BORROWED);
    let store = plant_log_store(&repo, BORROWED);
    let member = |state: &str| {
        CmdOutput::success(&pool_inventory_in(
            &[(BORROWED, POOL_NAME, state)],
            Some(&repo),
        ))
    };
    let scenario_path = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_validation(&mut mock, &repo, IOS_TOOLS);
    mock.expect_run("simctl list devices -j", member("Shutdown"));
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 15:59:00 2026\n"));
    mock.expect_run("ps", CmdOutput::success("qaren prepare\n"));
    mock.expect_run("simctl list devices -j", member("Shutdown")); // under the lease
    script_pool_reuse_tail(&mut mock, &member);
    let seen = store_at_boot(&mut mock, store.clone());

    let receipt = prepare(&mut mock, &pool_args(&scenario_path));

    assert_eq!(
        receipt.result,
        ReceiptResult::Ready,
        "{}",
        receipt.to_json()
    );
    assert_eq!(mock.remaining(), 0);
    assert_eq!(*seen.lock().unwrap(), Some(false), "store removed before boot");
    assert!(sim_data(&repo, BORROWED).join("var").is_dir());
    assert!(!receipt.outcomes.contains_key("device_pool_log_skipped"));
    assert!(RunRecord::load(&repo, &receipt.run_id)
        .unwrap()
        .resources
        .pool_member);
}

#[test]
fn pool_reuses_a_free_member_under_the_lease_and_resets_the_app() {
    let repo = common::temp_repo();
    plant_member(&repo, BORROWED);
    let scenario_path = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_validation(&mut mock, &repo, IOS_TOOLS);
    mock.expect_run("simctl list devices -j", member_inventory("Shutdown"));
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 15:59:00 2026\n"));
    mock.expect_run("ps", CmdOutput::success("qaren prepare\n"));
    mock.expect_run("simctl list devices -j", member_inventory("Shutdown")); // under the lease
    script_pool_reuse_tail(&mut mock, &member_inventory);

    let receipt = prepare(&mut mock, &pool_args(&scenario_path));

    assert_eq!(
        receipt.result,
        ReceiptResult::Ready,
        "{}",
        receipt.to_json()
    );
    assert_eq!(mock.remaining(), 0);
    assert!(!labels(&mock).iter().any(|l| l == "simctl-create"));
    let position = |label: &str| labels(&mock).iter().position(|l| l == label).unwrap();
    assert!(position("simctl-bootstatus") < position("simctl-uninstall"));
    assert!(position("simctl-uninstall") < position("simctl-keychain-reset"));
    assert!(position("simctl-keychain-reset") < position("simctl-install"));
    assert_eq!(
        receipt.outcomes["device_pool"],
        format!("reused {BORROWED}")
    );
    let record = RunRecord::load(&repo, &receipt.run_id).unwrap();
    assert!(record.resources.device_borrowed);
    assert_eq!(
        record.resources.borrowed_ios_stop(),
        qaren::runrecord::BorrowedIosStop::Pending
    );
    assert!(!record.resources.clear_log_on_stop);
    assert_eq!(
        record.resources.ios_simulator.as_ref().unwrap().udid,
        BORROWED
    );
    assert!(record.resources.fresh_install.is_some());
    assert_eq!(
        qaren::buildplan::read_holder(&pool_lease_dir(&repo, BORROWED))
            .unwrap()
            .run_id,
        receipt.run_id
    );
    assert_pool_cleanup_keeps_member(&repo, &receipt.run_id);
}

#[test]
fn pool_creates_a_member_under_the_creation_lock_below_cap() {
    let repo = common::temp_repo();
    let scenario_path = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_validation(&mut mock, &repo, IOS_TOOLS);
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 15:59:00 2026\n"));
    mock.expect_run("ps", CmdOutput::success("qaren prepare\n"));
    mock.expect_run("lsof", free_port());
    common::script_ios_deps(&mut mock);
    mock.expect_run("ls-files", CmdOutput::success(""));
    common::script_xcode(&mut mock);
    mock.expect_run(
        "simctl create",
        CmdOutput::success(&format!("{BORROWED}\n")),
    );
    mock.expect_run(
        &format!("simctl bootstatus {BORROWED} -b"),
        CmdOutput::success("Boot status: finished\n"),
    );
    script_borrowed_after_plan(&mut mock, &borrowed_inventory("Booted"));

    let receipt = prepare(&mut mock, &pool_args(&scenario_path));

    assert_eq!(
        receipt.result,
        ReceiptResult::Ready,
        "{}",
        receipt.to_json()
    );
    assert_eq!(mock.remaining(), 0);
    let create = mock
        .calls
        .iter()
        .find(|c| c.label == "simctl-create")
        .unwrap();
    let name = format!("qaren-pool-{}", receipt.run_id);
    assert!(create.args.contains(&name), "{:?}", create.args);
    assert_eq!(
        receipt.outcomes["device_pool"],
        format!("created {BORROWED}")
    );
    let members = qaren::pool::load_all(&repo.join(".pool")).unwrap();
    assert_eq!(members.len(), 1);
    assert_eq!(members[0].udid, BORROWED);
    assert_eq!(members[0].name, name);
    assert_eq!(members[0].created_by_run, receipt.run_id);
    assert!(
        !repo.join(".pool").join("create-ios").exists(),
        "creation lock released"
    );
    let record = RunRecord::load(&repo, &receipt.run_id).unwrap();
    assert!(record.resources.pool_create_lock.is_none());
    assert!(record.resources.device_borrowed);
    assert_eq!(
        record.resources.borrowed_ios_stop(),
        qaren::runrecord::BorrowedIosStop::Pending
    );
    assert!(
        record.resources.fresh_install.is_none(),
        "a new member is not reset"
    );
    assert!(record.resources.pool_member);
    // A pool member's store is QaReN's through pool_member; the user's removal request is never set.
    assert!(!record.resources.clear_log_on_stop);
    assert_eq!(
        qaren::buildplan::read_holder(&pool_lease_dir(&repo, BORROWED))
            .unwrap()
            .run_id,
        receipt.run_id
    );
    assert_pool_cleanup_keeps_member(&repo, &receipt.run_id);
}

#[test]
fn pool_never_claims_a_simulator_without_a_record_and_prunes_absent_records() {
    let repo = common::temp_repo();
    plant_member(&repo, MEMBER_2);
    let foreign = [
        (
            "AAAABBBB-1111-2222-3333-444455556666",
            "qaren-pool-x",
            "Shutdown",
        ),
        (
            "CCCCDDDD-1111-2222-3333-444455556666",
            "Company",
            "Shutdown",
        ),
    ];
    let scenario_path = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_validation(&mut mock, &repo, IOS_TOOLS);
    mock.expect_run(
        "simctl list devices -j",
        CmdOutput::success(&pool_inventory(&foreign)),
    );
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 15:59:00 2026\n"));
    mock.expect_run("ps", CmdOutput::success("qaren prepare\n"));
    mock.expect_run("lsof", free_port());
    common::script_ios_deps(&mut mock);
    mock.expect_run("ls-files", CmdOutput::success(""));
    common::script_xcode(&mut mock);
    // The pruned pool is empty, so the recount under the creation lock reads no inventory.
    mock.expect_run("simctl create", CmdOutput::failed(1, "boom"));

    let receipt = prepare(&mut mock, &pool_args(&scenario_path));

    assert_eq!(
        receipt.result,
        ReceiptResult::Failed,
        "{}",
        receipt.to_json()
    );
    assert_eq!(mock.remaining(), 0);
    assert!(
        !qaren::pool::record_path(&repo.join(".pool"), MEMBER_2).exists(),
        "a record whose simulator is proven absent is pruned"
    );
    for (udid, _, _) in foreign {
        for call in &mock.calls {
            assert!(!call.args.iter().any(|a| a == udid), "{}", call.rendered());
        }
        assert!(!pool_lease_dir(&repo, udid).exists());
    }
}

#[test]
fn pool_skips_a_member_whose_name_changed_and_counts_it_at_the_cap() {
    let repo = common::temp_repo();
    plant_member(&repo, BORROWED);
    let scenario_path = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_validation(&mut mock, &repo, IOS_TOOLS);
    mock.expect_run(
        "simctl list devices -j",
        CmdOutput::success(&pool_inventory(&[(BORROWED, "renamed", "Shutdown")])),
    );
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 15:59:00 2026\n"));
    mock.expect_run("ps", CmdOutput::success("qaren prepare\n"));
    script_cap_fallback_tail(&mut mock);

    let receipt = prepare(&mut mock, &pool_args(&scenario_path));

    assert_eq!(mock.remaining(), 0);
    assert_cap_fallback(
        &repo,
        &receipt,
        &format!("no member matches the scenario's device type and runtime: {BORROWED}"),
    );
    assert!(!pool_lease_dir(&repo, BORROWED).exists());
    assert!(qaren::pool::record_path(&repo.join(".pool"), BORROWED).exists());
}

#[test]
fn pool_at_cap_falls_back_to_a_temporary_simulator_past_a_live_held_member() {
    let repo = common::temp_repo();
    plant_member(&repo, BORROWED);
    let held = plant_pool_holder(&repo, BORROWED, Phase::Walking);
    let scenario_path = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_validation(&mut mock, &repo, IOS_TOOLS);
    mock.expect_run("simctl list devices -j", member_inventory("Shutdown"));
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 15:59:00 2026\n"));
    mock.expect_run("ps", CmdOutput::success("qaren prepare\n"));
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 15:00:00 2026\n")); // holder alive
    mock.expect_run("ps", CmdOutput::success("S\n"));
    script_cap_fallback_tail(&mut mock);

    let receipt = prepare(&mut mock, &pool_args(&scenario_path));

    assert_eq!(mock.remaining(), 0);
    assert_cap_fallback(&repo, &receipt, BORROWED);
    assert_eq!(
        qaren::buildplan::read_holder(&held.lock_dir)
            .unwrap()
            .run_id,
        "check-earlier"
    );
}

#[test]
fn pool_takes_the_next_member_when_the_first_is_leased_live() {
    let repo = common::temp_repo();
    plant_member(&repo, BORROWED);
    plant_member(&repo, MEMBER_2);
    let held = plant_pool_holder(&repo, BORROWED, Phase::Walking);
    let both = CmdOutput::success(&pool_inventory(&[
        (BORROWED, POOL_NAME, "Shutdown"),
        (MEMBER_2, POOL_NAME, "Shutdown"),
    ]));
    let scenario_path = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_validation(&mut mock, &repo, IOS_TOOLS);
    mock.expect_run("simctl list devices -j", both.clone());
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 15:59:00 2026\n"));
    mock.expect_run("ps", CmdOutput::success("qaren prepare\n"));
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 15:00:00 2026\n")); // holder alive
    mock.expect_run("ps", CmdOutput::success("S\n"));
    mock.expect_run("simctl list devices -j", both.clone()); // member 2 under the lease
    mock.expect_run("lsof", free_port());
    mock.expect_run("simctl list devices -j", both);
    mock.expect_run(
        "fresh-install-preflight.js",
        admission_for(MEMBER_2, "busy"),
    );

    let receipt = prepare(&mut mock, &pool_args(&scenario_path));

    assert_eq!(
        receipt.result,
        ReceiptResult::Refused,
        "{}",
        receipt.to_json()
    );
    assert_eq!(mock.remaining(), 0);
    let record = RunRecord::load(&repo, &receipt.run_id).unwrap();
    assert_eq!(
        record.resources.ios_simulator.as_ref().unwrap().udid,
        MEMBER_2
    );
    assert_eq!(
        qaren::buildplan::read_holder(&pool_lease_dir(&repo, MEMBER_2))
            .unwrap()
            .run_id,
        receipt.run_id
    );
    assert_eq!(
        qaren::buildplan::read_holder(&held.lock_dir)
            .unwrap()
            .run_id,
        "check-earlier"
    );
    assert!(!labels(&mock).iter().any(|l| l == "pnpm-install"));
}

#[test]
fn pool_treats_a_dead_ready_holder_as_occupied() {
    let repo = common::temp_repo();
    plant_member(&repo, BORROWED);
    let held = plant_pool_holder(&repo, BORROWED, Phase::Ready);
    let before = std::fs::read(RunRecord::path(&repo, "check-earlier")).unwrap();
    let scenario_path = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_validation(&mut mock, &repo, IOS_TOOLS);
    mock.expect_run("simctl list devices -j", member_inventory("Shutdown"));
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 15:59:00 2026\n"));
    mock.expect_run("ps", CmdOutput::success("qaren prepare\n"));
    mock.expect_run("ps", CmdOutput::success("")); // the ready run's prepare exited
    script_cap_fallback_tail(&mut mock);

    let receipt = prepare(&mut mock, &pool_args(&scenario_path));

    assert_eq!(mock.remaining(), 0);
    assert_cap_fallback(&repo, &receipt, "qaren cleanup check-earlier");
    assert_eq!(
        std::fs::read(RunRecord::path(&repo, "check-earlier")).unwrap(),
        before,
        "the ready run is untouched"
    );
    assert_eq!(
        qaren::buildplan::read_holder(&held.lock_dir)
            .unwrap()
            .run_id,
        "check-earlier"
    );
}

#[test]
fn pool_recount_under_the_creation_lock_falls_back_when_a_parallel_prepare_filled_the_cap() {
    let repo = common::temp_repo();
    let scenario_path = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_validation(&mut mock, &repo, IOS_TOOLS);
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 15:59:00 2026\n"));
    mock.expect_run("ps", CmdOutput::success("qaren prepare\n"));
    mock.expect_run("lsof", free_port());
    common::script_ios_deps(&mut mock);
    mock.expect_run("ls-files", CmdOutput::success(""));
    common::script_xcode(&mut mock);
    mock.expect_run("simctl list devices -j", member_inventory("Booted"));
    mock.expect_run("simctl create", CmdOutput::failed(1, "boom"));
    let parallel = repo.to_path_buf();
    let mut enrolled = false;
    mock.observe = Some(Box::new(move |spec| {
        if !enrolled && spec.label == "lsof-port" {
            enrolled = true;
            plant_member(&parallel, BORROWED);
        }
    }));

    let receipt = prepare(&mut mock, &pool_args(&scenario_path));

    assert_eq!(mock.remaining(), 0);
    assert_cap_fallback(&repo, &receipt, "no matching member is free");
    assert!(
        !repo.join(".pool").join("create-ios").exists(),
        "creation lock released"
    );
    assert!(!pool_lease_dir(&repo, BORROWED).exists());
    assert!(qaren::pool::record_path(&repo.join(".pool"), BORROWED).exists());
}

#[test]
fn pool_reclaims_a_dead_failed_holder_through_its_cleanup() {
    let repo = common::temp_repo();
    plant_member(&repo, BORROWED);
    plant_pool_holder(&repo, BORROWED, Phase::Failed);
    let scenario_path = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_validation(&mut mock, &repo, IOS_TOOLS);
    mock.expect_run("simctl list devices -j", member_inventory("Shutdown"));
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 15:59:00 2026\n"));
    mock.expect_run("ps", CmdOutput::success("qaren prepare\n"));
    mock.expect_run("ps", CmdOutput::success("")); // holder gone
    mock.expect_run("ps", CmdOutput::success("")); // its cleanup re-proves the owner gone
    mock.expect_run("simctl list devices -j", member_inventory("Shutdown"));
    mock.expect_run("lsof", free_port());
    mock.expect_run("simctl list devices -j", member_inventory("Shutdown"));
    mock.expect_run(
        "fresh-install-preflight.js",
        admission_for(BORROWED, "busy"),
    );

    let receipt = prepare(&mut mock, &pool_args(&scenario_path));

    assert_eq!(
        receipt.result,
        ReceiptResult::Refused,
        "{}",
        receipt.to_json()
    );
    assert_eq!(mock.remaining(), 0);
    assert_eq!(receipt.outcomes["recovered_run"], "check-earlier");
    assert_eq!(
        RunRecord::load(&repo, "check-earlier").unwrap().phase,
        Phase::Cleaned
    );
    assert_eq!(
        qaren::buildplan::read_holder(&pool_lease_dir(&repo, BORROWED))
            .unwrap()
            .run_id,
        receipt.run_id
    );
}

#[test]
fn pool_skips_a_booted_member_with_no_holder() {
    let repo = common::temp_repo();
    plant_member(&repo, BORROWED);
    let scenario_path = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_validation(&mut mock, &repo, IOS_TOOLS);
    mock.expect_run("simctl list devices -j", member_inventory("Booted"));
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 15:59:00 2026\n"));
    mock.expect_run("ps", CmdOutput::success("qaren prepare\n"));
    mock.expect_run("simctl list devices -j", member_inventory("Booted"));
    script_cap_fallback_tail(&mut mock);

    let receipt = prepare(&mut mock, &pool_args(&scenario_path));

    assert_eq!(mock.remaining(), 0);
    assert_cap_fallback(
        &repo,
        &receipt,
        &format!("xcrun simctl shutdown {BORROWED}"),
    );
    assert!(!pool_lease_dir(&repo, BORROWED).exists(), "lease released");
    assert!(!mock.calls.iter().any(|c| {
        let rendered = c.rendered();
        rendered.contains(BORROWED)
            && ["boot", "shutdown", "delete", "erase"]
                .iter()
                .any(|v| rendered.contains(v))
    }));
}

// Sorts before BORROWED, so the claim offers it first.
const SKIPPED: &str = "0A0E8C1A-0000-4000-8000-00000000000A";

// "file": SKIPPED's store path is a plain file; "no_data_path": the inventory does not name its data path.
fn skip_inventory(repo: &std::path::Path, case: &str, sims: &[(&str, &str, &str)]) -> CmdOutput {
    let mut inventory: serde_json::Value =
        serde_json::from_str(&pool_inventory_in(sims, Some(repo))).unwrap();
    if case == "no_data_path" {
        for device in inventory["devices"][IOS_RUNTIME].as_array_mut().unwrap() {
            if device["udid"] == SKIPPED {
                device.as_object_mut().unwrap().remove("dataPath");
            }
        }
    }
    CmdOutput::success(&inventory.to_string())
}

fn plant_unremovable_store(repo: &std::path::Path, case: &str) {
    if case == "file" {
        let store = sim_data(repo, SKIPPED).join("var/db/diagnostics");
        std::fs::create_dir_all(store.parent().unwrap()).unwrap();
        std::fs::write(store, "dummy").unwrap();
    }
}

fn assert_log_skip(repo: &std::path::Path, receipt: &qaren::receipt::Receipt, case: &str) {
    let note = &receipt.outcomes["device_pool_log_skipped"];
    assert!(
        note.starts_with(&format!(
            "{SKIPPED}: its log store could not be removed before reuse ("
        )),
        "{note}"
    );
    assert!(
        note.contains(if case == "file" {
            "simulator log store could not be removed"
        } else {
            "did not name its data path"
        }),
        "{note}"
    );
    assert!(!pool_lease_dir(repo, SKIPPED).exists(), "lease released");
    assert!(qaren::pool::record_path(&repo.join(".pool"), SKIPPED).exists());
    if case == "file" {
        assert!(sim_data(repo, SKIPPED).join("var/db/diagnostics").is_file());
    }
}

fn assert_never_booted(mock: &MockRunner, udid: &str) {
    assert!(!mock.calls.iter().any(|c| {
        let rendered = c.rendered();
        rendered.contains(udid) && rendered.contains("boot")
    }));
}

#[test]
fn pool_skips_a_member_whose_log_store_cannot_be_removed_and_reuses_the_next() {
    for case in ["file", "no_data_path"] {
        let repo = common::temp_repo();
        plant_member(&repo, SKIPPED);
        plant_member(&repo, BORROWED);
        plant_unremovable_store(&repo, case);
        let both = |state: &str| {
            skip_inventory(
                &repo,
                case,
                &[(SKIPPED, POOL_NAME, "Shutdown"), (BORROWED, POOL_NAME, state)],
            )
        };
        let scenario_path = write_scenario(&repo, &ios_scenario_yaml(8791));
        let mut mock = MockRunner::new();
        script_validation(&mut mock, &repo, IOS_TOOLS);
        mock.expect_run("simctl list devices -j", both("Shutdown"));
        mock.expect_run("ps", CmdOutput::success("Wed Aug 12 15:59:00 2026\n"));
        mock.expect_run("ps", CmdOutput::success("qaren prepare\n"));
        mock.expect_run("simctl list devices -j", both("Shutdown")); // SKIPPED under its lease
        mock.expect_run("simctl list devices -j", both("Shutdown")); // BORROWED under its lease
        script_pool_reuse_tail(&mut mock, &both);

        let receipt = prepare(&mut mock, &pool_args(&scenario_path));

        assert_eq!(
            receipt.result,
            ReceiptResult::Ready,
            "{case}: {}",
            receipt.to_json()
        );
        assert_eq!(mock.remaining(), 0, "{case}");
        assert_eq!(
            receipt.outcomes["device_pool"],
            format!("reused {BORROWED}")
        );
        assert_log_skip(&repo, &receipt, case);
        assert_never_booted(&mock, SKIPPED);
    }
}

#[test]
fn pool_skips_a_member_whose_log_store_cannot_be_removed_and_creates_one_below_cap() {
    let repo = common::temp_repo();
    plant_member(&repo, SKIPPED);
    plant_unremovable_store(&repo, "file");
    let skipped = skip_inventory(&repo, "file", &[(SKIPPED, POOL_NAME, "Shutdown")]);
    let scenario_path = write_scenario(
        &repo,
        &format!("{}  max_devices: 2\n", ios_scenario_yaml(8791)),
    );
    let mut mock = MockRunner::new();
    script_validation(&mut mock, &repo, IOS_TOOLS);
    mock.expect_run("simctl list devices -j", skipped.clone());
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 15:59:00 2026\n"));
    mock.expect_run("ps", CmdOutput::success("qaren prepare\n"));
    mock.expect_run("simctl list devices -j", skipped.clone()); // under the lease
    mock.expect_run("lsof", free_port());
    common::script_ios_deps(&mut mock);
    mock.expect_run("ls-files", CmdOutput::success(""));
    common::script_xcode(&mut mock);
    mock.expect_run("simctl list devices -j", skipped); // recount under the creation lock
    mock.expect_run(
        "simctl create",
        CmdOutput::success(&format!("{BORROWED}\n")),
    );
    mock.expect_run(
        &format!("simctl bootstatus {BORROWED} -b"),
        CmdOutput::success("Boot status: finished\n"),
    );
    script_borrowed_after_plan(&mut mock, &borrowed_inventory("Booted"));

    let receipt = prepare(&mut mock, &pool_args(&scenario_path));

    assert_eq!(
        receipt.result,
        ReceiptResult::Ready,
        "{}",
        receipt.to_json()
    );
    assert_eq!(mock.remaining(), 0);
    assert_eq!(
        receipt.outcomes["device_pool"],
        format!("created {BORROWED}")
    );
    assert_log_skip(&repo, &receipt, "file");
    assert_never_booted(&mock, SKIPPED);
    assert_eq!(qaren::pool::load_all(&repo.join(".pool")).unwrap().len(), 2);
}

#[test]
fn pool_at_cap_falls_back_past_a_member_whose_log_store_cannot_be_removed() {
    let repo = common::temp_repo();
    plant_member(&repo, SKIPPED);
    plant_unremovable_store(&repo, "file");
    let skipped = skip_inventory(&repo, "file", &[(SKIPPED, POOL_NAME, "Shutdown")]);
    let scenario_path = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_validation(&mut mock, &repo, IOS_TOOLS);
    mock.expect_run("simctl list devices -j", skipped.clone());
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 15:59:00 2026\n"));
    mock.expect_run("ps", CmdOutput::success("qaren prepare\n"));
    mock.expect_run("simctl list devices -j", skipped); // under the lease
    script_cap_fallback_tail(&mut mock);

    let receipt = prepare(&mut mock, &pool_args(&scenario_path));

    assert_eq!(mock.remaining(), 0);
    // The fixture's temporary simulator create fails by design; the skip itself refused nothing.
    assert_cap_fallback(
        &repo,
        &receipt,
        "its log store could not be removed before reuse",
    );
    assert_eq!(
        receipt.failure.as_ref().unwrap().code,
        FailureCode::SimulatorCreateFailed
    );
    assert_log_skip(&repo, &receipt, "file");
    assert_never_booted(&mock, SKIPPED);

    // The next claim tries the skipped member's store again; repaired, it is removed and the member claimed.
    let store = sim_data(&repo, SKIPPED).join("var/db/diagnostics");
    std::fs::remove_file(&store).unwrap();
    std::fs::create_dir_all(store.join("Persist")).unwrap();
    std::fs::write(store.join("Persist/0.tracev3"), "dummy").unwrap();
    std::fs::remove_dir_all(RunRecord::run_dir(&repo, &receipt.run_id)).unwrap();
    let skipped = skip_inventory(&repo, "file", &[(SKIPPED, POOL_NAME, "Shutdown")]);
    let mut retry = MockRunner::new();
    script_validation(&mut retry, &repo, IOS_TOOLS);
    retry.expect_run("simctl list devices -j", skipped.clone());
    retry.expect_run("ps", CmdOutput::success("Wed Aug 12 15:59:00 2026\n"));
    retry.expect_run("ps", CmdOutput::success("qaren prepare\n"));
    retry.expect_run("simctl list devices -j", skipped.clone()); // under the lease
    retry.expect_run("lsof", free_port());
    retry.expect_run("simctl list devices -j", skipped);
    retry.expect_run(
        "fresh-install-preflight.js",
        admission_for(SKIPPED, "busy"),
    );

    let again = prepare(&mut retry, &pool_args(&scenario_path));

    assert_eq!(again.result, ReceiptResult::Refused, "{}", again.to_json());
    assert_eq!(retry.remaining(), 0);
    assert!(!again.outcomes.contains_key("device_pool_log_skipped"));
    let record = RunRecord::load(&repo, &again.run_id).unwrap();
    assert_eq!(record.resources.ios_simulator.as_ref().unwrap().udid, SKIPPED);
    assert!(record.resources.pool_member);
    assert!(!store.exists());
}

#[test]
fn device_on_a_pool_member_records_no_pool_ownership_and_keeps_its_log_store() {
    let repo = common::temp_repo();
    plant_member(&repo, BORROWED);
    let store = plant_log_store(&repo, BORROWED);
    let mut inventory: serde_json::Value =
        serde_json::from_str(&borrowed_inventory("Booted")).unwrap();
    inventory["devices"][IOS_RUNTIME][0]["dataPath"] =
        sim_data(&repo, BORROWED).to_str().unwrap().into();
    let inventory = CmdOutput::success(&inventory.to_string());
    let scenario_path = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_validation(&mut mock, &repo, IOS_TOOLS);
    mock.expect_run("simctl list devices -j", inventory.clone());
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 15:59:00 2026\n"));
    mock.expect_run("ps", CmdOutput::success("qaren prepare\n"));
    mock.expect_run("lsof", free_port());
    mock.expect_run("simctl list devices -j", inventory);
    mock.expect_run(
        "fresh-install-preflight.js",
        admission_for(BORROWED, "busy"),
    );

    let receipt = prepare(&mut mock, &borrowed_args(&scenario_path, false));

    assert_eq!(
        receipt.result,
        ReceiptResult::Refused,
        "{}",
        receipt.to_json()
    );
    assert_eq!(mock.remaining(), 0);
    let record = RunRecord::load(&repo, &receipt.run_id).unwrap();
    assert!(record.resources.device_borrowed);
    assert!(!record.resources.pool_member);
    assert!(store.join("Persist/0.tracev3").is_file());
}

#[test]
fn pool_creation_lock_held_refuses() {
    let repo = common::temp_repo();
    let holder = qaren::buildplan::LockHolder {
        holder: "qaren-other-creator".to_string(),
        run_id: "other-creator".to_string(),
        identity: None,
        at: "2026-10-22T00:00:00Z".to_string(),
        home: None,
        qaren_home: None,
        group: None,
    };
    assert!(matches!(
        qaren::buildplan::claim_lock(
            &mut MockRunner::new(),
            &repo.join(".pool"),
            "create-ios",
            &holder,
            qaren::buildplan::LockPolicy::Strict,
        ),
        qaren::buildplan::LockOutcome::Claimed { .. }
    ));
    let scenario_path = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_validation(&mut mock, &repo, IOS_TOOLS);
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 15:59:00 2026\n"));
    mock.expect_run("ps", CmdOutput::success("qaren prepare\n"));
    mock.expect_run("lsof", free_port());
    common::script_ios_deps(&mut mock);
    mock.expect_run("ls-files", CmdOutput::success(""));
    common::script_xcode(&mut mock);

    let receipt = prepare(&mut mock, &pool_args(&scenario_path));

    assert_eq!(
        receipt.result,
        ReceiptResult::Refused,
        "{}",
        receipt.to_json()
    );
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.code, FailureCode::DeviceBusy);
    assert!(failure.detail.to_string().contains("other-creator"));
    assert!(
        failure.detail.contains("`qaren cleanup other-creator`"),
        "{:?}",
        failure.detail
    );
    assert_eq!(mock.remaining(), 0);
    assert!(!labels(&mock).iter().any(|l| l == "simctl-create"));
    let record = RunRecord::load(&repo, &receipt.run_id).unwrap();
    assert!(record.resources.pool_create_lock.is_none());
    assert_eq!(
        qaren::buildplan::read_holder(&repo.join(".pool").join("create-ios"))
            .unwrap()
            .run_id,
        "other-creator"
    );
}

#[test]
fn new_flag_keeps_the_temporary_path_and_never_reads_the_pool() {
    let repo = common::temp_repo();
    plant_member(&repo, BORROWED);
    let scenario_path = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_validation(&mut mock, &repo, IOS_TOOLS);
    mock.expect_run("lsof", free_port());
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 15:59:00 2026\n"));
    mock.expect_run("ps", CmdOutput::success("qaren prepare\n"));
    common::script_ios_deps(&mut mock);
    mock.expect_run("ls-files", CmdOutput::success(""));
    common::script_xcode(&mut mock);
    mock.expect_run("simctl create", CmdOutput::failed(1, "boom"));
    let mut args = pool_args(&scenario_path);
    args.new_device = true;

    let receipt = prepare(&mut mock, &args);

    assert_eq!(receipt.result, ReceiptResult::Failed);
    assert_eq!(mock.remaining(), 0);
    assert_eq!(receipt.outcomes["device_pool"], "fresh");
    assert!(!labels(&mock).iter().any(|l| l == "simctl-list"));
    let record = RunRecord::load(&repo, &receipt.run_id).unwrap();
    assert_eq!(
        record.resources.ios_simulator.as_ref().unwrap().name,
        format!("qaren-{}", receipt.run_id)
    );
    assert!(record.resources.lease.is_none());
    assert!(!record.resources.device_borrowed);
    assert!(!pool_lease_dir(&repo, BORROWED).exists());
}

#[test]
fn pool_falls_back_to_a_temporary_simulator_when_this_process_identity_is_unproven() {
    let repo = common::temp_repo();
    plant_member(&repo, BORROWED);
    let scenario_path = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_validation(&mut mock, &repo, IOS_TOOLS);
    mock.expect_run("simctl list devices -j", member_inventory("Shutdown"));
    mock.expect_run("ps", CmdOutput::failed(1, "operation not permitted"));
    mock.expect_run("ps", CmdOutput::failed(1, "operation not permitted"));
    mock.expect_run("lsof", free_port());

    let receipt = prepare(&mut mock, &pool_args(&scenario_path));

    // A run that cannot prove its own process later cannot hold the checkout's
    // install lock, so after the pool falls back it refuses before pnpm installs, and nothing is borrowed.
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!((failure.phase.as_str(), failure.code), ("deps", FailureCode::OwnershipUnproven), "{failure:?}");
    assert_eq!(mock.remaining(), 0);
    assert!(receipt.outcomes["device_pool"].starts_with("fresh: "));
    let record = RunRecord::load(&repo, &receipt.run_id).unwrap();
    assert!(record.resources.lease.is_none());
    assert!(!record.resources.device_borrowed);
    assert!(!pool_lease_dir(&repo, BORROWED).exists());
}

#[test]
fn new_flag_refuses_android_and_an_explicit_device() {
    let repo = common::temp_repo();
    let android = write_scenario(&repo, &common::android_scenario_yaml(8792));
    let mut mock = MockRunner::new();
    let mut args = prepare_args(&android, false, None);
    args.new_device = true;
    let receipt = prepare(&mut mock, &args);
    assert_eq!(
        receipt.failure.unwrap().code,
        FailureCode::PlatformUnsupported
    );
    let ios = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut args = borrowed_args(&ios, false);
    args.new_device = true;
    let receipt = prepare(&mut mock, &args);
    assert_eq!(receipt.result, ReceiptResult::Refused);
    assert!(mock.calls.is_empty());
}

fn ios_runtimes(entries: &[(&str, &str)]) -> CmdOutput {
    let runtimes: Vec<_> = entries
        .iter()
        .map(|(name, identifier)| {
            serde_json::json!({"name": name, "identifier": identifier, "platform": "iOS", "isAvailable": true})
        })
        .collect();
    CmdOutput::success(&serde_json::json!({ "runtimes": runtimes }).to_string())
}

fn script_pool_dry_run_tail(mock: &mut MockRunner) {
    mock.expect_run(
        "expo run:ios --help",
        CmdOutput::success(common::IOS_BUILD_HELP),
    );
    mock.expect_run("lsof", free_port());
    mock.expect_run("ls-files", CmdOutput::success(""));
    common::script_xcode(mock);
}

#[test]
fn pool_resolves_a_short_runtime_to_its_installed_identifier() {
    let repo = common::temp_repo();
    plant_member(&repo, BORROWED);
    let yaml = ios_scenario_yaml(8791).replace(IOS_RUNTIME, "iOS26.4");
    let scenario_path = write_scenario(&repo, &yaml);
    let mut mock = MockRunner::new();
    script_validation(&mut mock, &repo, IOS_TOOLS);
    mock.expect_run(
        "simctl list runtimes --json",
        ios_runtimes(&[
            ("iOS 26.4", IOS_RUNTIME),
            ("iOS 26.5", "com.apple.CoreSimulator.SimRuntime.iOS-26-5"),
        ]),
    );
    mock.expect_run("simctl list devices -j", member_inventory("Shutdown"));
    script_pool_dry_run_tail(&mut mock);
    let mut args = pool_args(&scenario_path);
    args.dry_run = true;

    let receipt = prepare(&mut mock, &args);

    assert_eq!(
        receipt.result,
        ReceiptResult::Planned,
        "{:?}",
        receipt.failure
    );
    assert_eq!(mock.remaining(), 0);
    assert_eq!(
        receipt.outcomes["device_pool"],
        format!("would reuse {BORROWED} if its log store can be cleared")
    );
}

#[test]
fn pool_falls_back_to_a_temporary_simulator_when_a_short_form_does_not_resolve() {
    for runtimes in [
        ios_runtimes(&[]),
        ios_runtimes(&[
            ("iOS 26.4", IOS_RUNTIME),
            ("iOS 26.4", "com.apple.CoreSimulator.SimRuntime.iOS-26-4-1"),
        ]),
    ] {
        let repo = common::temp_repo();
        plant_member(&repo, BORROWED);
        let yaml = ios_scenario_yaml(8791).replace(IOS_RUNTIME, "iOS26.4");
        let scenario_path = write_scenario(&repo, &yaml);
        let mut mock = MockRunner::new();
        script_validation(&mut mock, &repo, IOS_TOOLS);
        mock.expect_run("simctl list runtimes --json", runtimes);
        script_pool_dry_run_tail(&mut mock);
        let mut args = pool_args(&scenario_path);
        args.dry_run = true;

        let receipt = prepare(&mut mock, &args);

        assert_eq!(
            receipt.result,
            ReceiptResult::Planned,
            "{:?}",
            receipt.failure
        );
        assert_eq!(mock.remaining(), 0);
        assert!(receipt.outcomes["device_pool"].starts_with("fresh: "));
        let planned = receipt.planned_commands.join("\n");
        assert!(
            planned.contains(&format!("simctl create qaren-{} ", receipt.run_id)),
            "{planned}"
        );
        assert!(planned.contains("iOS26.4"), "{planned}");
    }
}

#[test]
fn pool_dry_run_reports_reclaiming_a_dead_holder_whose_run_never_reached_ready() {
    for (state, armed) in [("Shutdown", false), ("Booted", true), ("Booted", false)] {
        let repo = common::temp_repo();
        plant_member(&repo, BORROWED);
        plant_pool_holder(&repo, BORROWED, Phase::Failed);
        if armed {
            let mut record = RunRecord::load(&repo, "check-earlier").unwrap();
            record.resources.arm_borrowed_ios_stop().unwrap();
            record.save(&repo).unwrap();
        }
        let scenario_path = write_scenario(&repo, &ios_scenario_yaml(8791));
        let mut mock = MockRunner::new();
        script_validation(&mut mock, &repo, IOS_TOOLS);
        mock.expect_run("simctl list devices -j", member_inventory(state));
        mock.expect_run(
            "expo run:ios --help",
            CmdOutput::success(common::IOS_BUILD_HELP),
        );
        mock.expect_run("lsof", free_port());
        mock.expect_run("ps", CmdOutput::success("")); // holder gone
        mock.expect_run("ls-files", CmdOutput::success(""));
        common::script_xcode(&mut mock);
        let mut args = pool_args(&scenario_path);
        args.dry_run = true;

        let receipt = prepare(&mut mock, &args);

        if state == "Booted" && !armed {
            assert_eq!(receipt.result, ReceiptResult::Planned);
            assert!(receipt.outcomes["device_pool"].starts_with("fresh: "));
            let planned = receipt.planned_commands.join("\n");
            assert!(
                planned.contains(&format!("simctl create qaren-{} ", receipt.run_id)),
                "{planned}"
            );
            continue;
        }
        assert_eq!(mock.remaining(), 0);
        assert_eq!(
            receipt.result,
            ReceiptResult::Planned,
            "{state}: {:?}",
            receipt.failure
        );
        assert_eq!(
            receipt.outcomes["device_pool"],
            format!(
                "would reuse {BORROWED} after reclaiming run check-earlier through its cleanup, if its log store can be cleared"
            )
        );
        let planned = receipt.planned_commands.join("\n");
        assert!(
            planned.contains(&format!("simctl bootstatus {BORROWED} -b")),
            "{planned}"
        );
        assert_eq!(
            RunRecord::load(&repo, "check-earlier").unwrap().phase,
            Phase::Failed
        );
    }
}

#[test]
fn pool_dry_run_names_the_member_or_the_creation_and_writes_nothing() {
    for with_member in [true, false] {
        let repo = common::temp_repo();
        if with_member {
            plant_member(&repo, BORROWED);
        }
        let scenario_path = write_scenario(&repo, &ios_scenario_yaml(8791));
        let mut mock = MockRunner::new();
        script_validation(&mut mock, &repo, IOS_TOOLS);
        if with_member {
            mock.expect_run("simctl list devices -j", member_inventory("Shutdown"));
        }
        mock.expect_run(
            "expo run:ios --help",
            CmdOutput::success(common::IOS_BUILD_HELP),
        );
        mock.expect_run("lsof", free_port());
        mock.expect_run("ls-files", CmdOutput::success(""));
        common::script_xcode(&mut mock);
        let mut args = pool_args(&scenario_path);
        args.dry_run = true;

        let receipt = prepare(&mut mock, &args);

        assert_eq!(
            receipt.result,
            ReceiptResult::Planned,
            "{:?}",
            receipt.failure
        );
        assert_eq!(mock.remaining(), 0);
        assert!(no_run_dir(&repo));
        assert!(!pool_lease_dir(&repo, BORROWED).exists());
        let planned = receipt.planned_commands.join("\n");
        if with_member {
            assert_eq!(
                receipt.device.as_ref().unwrap().ios_udid.as_deref(),
                Some(BORROWED)
            );
            assert!(!planned.contains("simctl create"), "{planned}");
            for command in [
                format!("simctl bootstatus {BORROWED} -b"),
                format!("simctl uninstall {BORROWED} com.rndevagent.testapp"),
                format!("simctl keychain {BORROWED} reset"),
            ] {
                assert!(planned.contains(&command), "{planned}");
            }
            assert!(qaren::pool::record_path(&repo.join(".pool"), BORROWED).exists());
        } else {
            assert!(
                planned.contains(&format!("simctl create qaren-pool-{}", receipt.run_id)),
                "{planned}"
            );
        }
    }
}

#[test]
fn pool_dry_run_skips_a_booted_member_like_the_claim() {
    let repo = common::temp_repo();
    plant_member(&repo, BORROWED);
    let scenario_path = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_validation(&mut mock, &repo, IOS_TOOLS);
    mock.expect_run("simctl list devices -j", member_inventory("Booted"));
    mock.expect_run(
        "expo run:ios --help",
        CmdOutput::success(common::IOS_BUILD_HELP),
    );
    mock.expect_run("lsof", free_port());
    mock.expect_run("ls-files", CmdOutput::success(""));
    common::script_xcode(&mut mock);
    let mut args = pool_args(&scenario_path);
    args.dry_run = true;

    let receipt = prepare(&mut mock, &args);

    assert_eq!(
        receipt.result,
        ReceiptResult::Planned,
        "{:?}",
        receipt.failure
    );
    assert_eq!(mock.remaining(), 0);
    assert!(receipt.outcomes["device_pool"]
        .starts_with("fresh: the QaReN simulator pool is at ios.max_devices 1"));
    let planned = receipt.planned_commands.join("\n");
    assert!(
        planned.contains(&format!("simctl create qaren-{} ", receipt.run_id)),
        "{planned}"
    );
    assert!(no_run_dir(&repo));
}

#[test]
fn device_on_a_pool_member_keeps_borrowed_semantics() {
    let repo = common::temp_repo();
    plant_member(&repo, BORROWED);
    let scenario_path = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_validation(&mut mock, &repo, IOS_TOOLS);
    mock.expect_run(
        "simctl list devices -j",
        CmdOutput::success(&borrowed_inventory("Booted")),
    );
    mock.expect_run(
        "expo run:ios --help",
        CmdOutput::success(common::IOS_BUILD_HELP),
    );
    mock.expect_run("lsof", free_port());
    mock.expect_run("ls-files", CmdOutput::success(""));
    common::script_xcode(&mut mock);
    let mut args = borrowed_args(&scenario_path, false);
    args.dry_run = true;

    let receipt = prepare(&mut mock, &args);

    assert_eq!(
        receipt.result,
        ReceiptResult::Planned,
        "{:?}",
        receipt.failure
    );
    assert_eq!(mock.remaining(), 0);
    let planned = receipt.planned_commands.join("\n");
    assert!(!planned.contains("simctl uninstall"), "{planned}");
    assert!(!planned.contains("simctl keychain"), "{planned}");
    assert!(!receipt.outcomes.contains_key("device_pool"));
}

const HOLDER_BIRTH: &str = "Wed Aug 12 10:00:00 2026";

// Another home's live run holds the iOS build lock: its build group 777 has already exited.
fn seed_build_holder(repo: &std::path::Path) -> std::path::PathBuf {
    let holder = qaren::buildplan::LockHolder {
        holder: "qaren-holder-run".to_string(),
        run_id: "holder-run".to_string(),
        identity: Some(common::identity(4242, HOLDER_BIRTH)),
        at: qaren::timefmt::iso8601_utc(1_770_000_000_000 - 600_000),
        home: Some(repo.join("other-home")),
        qaren_home: None,
        group: Some(777),
    };
    let root = repo.join(".locks");
    assert!(matches!(
        qaren::buildplan::claim_lock(
            &mut qaren::exec::MockRunner::new(),
            &root,
            "native-build-ios",
            &holder,
            qaren::buildplan::LockPolicy::Strict,
        ),
        qaren::buildplan::LockOutcome::Claimed { .. }
    ));
    root.join("native-build-ios")
}

// Validation through allocation of a fresh simulator, up to the build-lock claim.
fn script_ios_prepare_to_claim(mock: &mut MockRunner, repo: &std::path::Path) {
    script_validation(mock, repo, IOS_TOOLS);
    mock.expect_run("lsof", free_port());
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 15:59:00 2026\n"));
    mock.expect_run("ps", CmdOutput::success("qaren prepare\n"));
    common::script_ios_deps(mock);
    mock.expect_run("ls-files", CmdOutput::success(""));
    common::script_xcode(mock);
    mock.expect_run("simctl create", CmdOutput::success(&format!("{UDID}\n")));
    mock.expect_run(
        "simctl bootstatus",
        CmdOutput::success("Boot status: finished\n"),
    );
}

// Each contended poll proves the holder alive and its recorded build group absent.
fn script_live_idle_holder_polls(mock: &mut MockRunner, polls: usize) {
    for _ in 0..polls {
        mock.expect_run("ps -p 4242 -o lstart=", CmdOutput::success(HOLDER_BIRTH));
        mock.expect_run("ps -p 4242 -o stat=", CmdOutput::success("S"));
        mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
    }
}

#[test]
fn a_contended_ios_build_waits_for_the_holder_then_builds_and_releases_before_install() {
    let repo = common::temp_repo();
    let scenario_path = write_scenario(&repo, &ios_scenario_yaml(8791));
    let lock = seed_build_holder(&repo);
    let empty = |m: &mut MockRunner| {
        m.expect_run("ls-files", CmdOutput::success(""));
        common::script_xcode(m);
    };
    let mut mock = MockRunner::new();
    script_ios_prepare_to_claim(&mut mock, &repo);
    script_live_idle_holder_polls(&mut mock, 3);
    common::script_finite_ios_build_only(&mut mock, "expo run:ios");
    script_ios_prepublish(&mut mock, "", empty);
    common::script_ios_after_publish(
        &mut mock,
        CmdOutput::success(""),
        |m| common::script_proven_install(m, CmdOutput::success("")),
        common::script_ios_launch,
    );
    script_ios_readiness(&mut mock);
    empty(&mut mock);
    // The holder finishes during the third poll.
    let released = lock.clone();
    let acquired_at = std::sync::Arc::new(std::sync::Mutex::new(None));
    let observed_acquisition = acquired_at.clone();
    let mut polls = 0;
    mock.observe = Some(Box::new(move |spec| {
        if spec.label == "ps-lstart" && spec.args.iter().any(|arg| arg == "5000") {
            *observed_acquisition.lock().unwrap() =
                Some(qaren::buildplan::read_holder(&released).unwrap().at);
        }
        if spec.label == "ps-groups" {
            polls += 1;
            if polls == 3 {
                std::fs::remove_dir_all(&released).unwrap();
            }
        }
    }));

    let receipt = prepare(&mut mock, &prepare_args(&scenario_path, false, None));

    assert_eq!(
        receipt.result,
        ReceiptResult::Ready,
        "{:?}",
        receipt.failure
    );
    assert_eq!(
        acquired_at.lock().unwrap().as_deref(),
        Some(qaren::timefmt::iso8601_utc(1_770_000_003_000).as_str())
    );
    assert_eq!(mock.remaining(), 0);
    let seen = receipt.build_lock.expect("the wait is recorded");
    assert_eq!(seen.holder.as_deref(), Some("holder-run"));
    assert_eq!(seen.waited_s, 3);
    assert_eq!(seen.holder_alive, Some(true));
    assert_eq!(seen.holder_build_process, Some(false));
    assert_eq!(seen.hold_s, Some(602));
    assert_eq!(
        seen.observation,
        qaren::runrecord::LockObservation::Observed
    );
    assert!(!lock.exists(), "this run released its own claim");
    let record = RunRecord::load(&repo, &receipt.run_id).unwrap();
    assert!(record.resources.build_lock.is_none());
    assert_eq!(
        record.build_lock.unwrap().holder.as_deref(),
        Some("holder-run")
    );
}

#[test]
fn ios_prepare_regenerates_when_provenance_is_withdrawn_during_the_build_lock_wait() {
    let repo = common::temp_repo();
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let app = repo.join("test-app");
    std::fs::create_dir(app.join("ios")).unwrap();
    let mut fingerprint_runner = qaren::exec::MockRunner::new();
    fingerprint_runner.expect_run("ls-files", CmdOutput::success(""));
    common::script_xcode(&mut fingerprint_runner);
    let fingerprint =
        qaren::fingerprint::compute(&mut fingerprint_runner, &repo, &app, "ios").unwrap();
    let state_path = common::seed_generated_native_state(&repo, "ios", &fingerprint.value);
    let lock = seed_build_holder(&repo);
    let mut mock = MockRunner::new();
    script_ios_prepare_to_claim(&mut mock, &repo);
    script_live_idle_holder_polls(&mut mock, 1);
    mock.expect_spawn_piped("expo prebuild --platform ios --clean", 5000, "", Some(1));
    mock.expect_run("ps", CmdOutput::success(LSTART));
    mock.expect_run("ps", CmdOutput::success("qaren-build"));
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
    let runs_root = repo.to_path_buf();
    let mut withdrew = false;
    mock.observe = Some(Box::new(move |spec| {
        if spec.label != "ps-groups" || withdrew {
            return;
        }
        let run_id = std::fs::read_dir(&runs_root)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .find(|name| name.starts_with("ios-simulator-"))
            .unwrap();
        let record = RunRecord::load(&runs_root, &run_id).unwrap();
        assert_eq!(
            record.build.unwrap().decision,
            qaren::buildplan::BuildDecision::Incremental
        );
        let mut state = common::native_cache_state(&state_path);
        state.generated_native_dirs.clear();
        qaren::buildplan::save_json(&state_path, &state).unwrap();
        std::fs::remove_dir_all(&lock).unwrap();
        withdrew = true;
    }));

    let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));

    assert_eq!(receipt.failure.unwrap().code, FailureCode::BuildFailed);
    assert_eq!(mock.remaining(), 0);
    assert_eq!(receipt.build_lock.unwrap().waited_s, 1);
    let plan = receipt.build.unwrap();
    assert_eq!(plan.decision, qaren::buildplan::BuildDecision::Clean);
    assert!(plan.regenerate_native_dir);
}

#[test]
fn holder_probes_stop_at_the_shared_build_deadline() {
    let repo = common::temp_repo();
    let scenario = write_scenario(
        &repo,
        &format!(
            "{}deadlines:\n  build_seconds: 32\n",
            ios_scenario_yaml(8791)
        ),
    );
    let lock = seed_build_holder(&repo);
    let mut mock = MockRunner::new();
    script_ios_prepare_to_claim(&mut mock, &repo);
    script_live_idle_holder_polls(&mut mock, 10);
    mock.expect_run("ps -p 4242 -o lstart=", CmdOutput::success(HOLDER_BIRTH));
    mock.expect_run("ps -p 4242 -o stat=", CmdOutput::success("S"));
    mock.advance_on = Some(("-p 4242".into(), 1000));

    let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));

    assert_eq!(
        receipt.failure.as_ref().unwrap().code,
        FailureCode::BuildContended
    );
    assert_eq!(receipt.build_lock.unwrap().waited_s, 32);
    let probes: Vec<_> = mock
        .calls
        .iter()
        .filter(|call| call.args.iter().any(|arg| arg == "4242"))
        .collect();
    assert_eq!(probes.len(), 22);
    assert_eq!(probes[20].timeout_seconds, 2);
    assert_eq!(probes[21].timeout_seconds, 1);
    assert_eq!(
        mock.calls
            .iter()
            .filter(|call| call.label == "ps-groups")
            .count(),
        10
    );
    assert_eq!(mock.remaining(), 0);
    assert_eq!(
        qaren::buildplan::read_holder(&lock).unwrap().run_id,
        "holder-run"
    );
}

#[test]
fn a_contended_ios_build_refuses_after_its_budget_naming_the_holder_and_next_step() {
    let repo = common::temp_repo();
    let scenario_path = write_scenario(
        &repo,
        &format!(
            "{}deadlines:\n  build_seconds: 150\n",
            ios_scenario_yaml(8791)
        ),
    );
    let timestamped_path = repo.join("scenario-1794242368865142289.yaml");
    std::fs::rename(&scenario_path, &timestamped_path).unwrap();
    let scenario_path = timestamped_path;
    let lock = seed_build_holder(&repo);
    let mut mock = MockRunner::new();
    script_ios_prepare_to_claim(&mut mock, &repo);
    script_live_idle_holder_polls(&mut mock, 150);

    let receipt = prepare(&mut mock, &prepare_args(&scenario_path, false, None));

    assert_eq!(mock.remaining(), 0);
    assert_eq!(receipt.result, ReceiptResult::Refused);
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.code, FailureCode::BuildContended);
    assert_eq!(failure.phase, "build_lock_wait");
    let next = "BUILD_CONTENDED: native-build-ios is held by run holder-run (alive: yes; no build process for 2 min); waited 150 s of the budget. Next: wait for that run or re-run once later; if the holder is dead, run its qaren cleanup from its home (its resources only).";
    // The owned simulator's cleanup never overwrites the holder advice.
    assert_eq!(failure.next_action.to_string(), next);
    assert_eq!(receipt.next_action, next);
    let recovery = receipt.recovery.as_ref().unwrap();
    assert_eq!(
        recovery.reason,
        qaren::failure::RecoveryReason::BudgetExhausted
    );
    assert_eq!(
        recovery.action,
        qaren::failure::RecoveryAction::WaitForHolder
    );
    assert_eq!(recovery.next_rung, Some(1));
    assert!(recovery.own_cleanup_required);
    assert_eq!(
        recovery.own_run_id.as_deref(),
        Some(receipt.run_id.as_str())
    );
    assert_eq!(recovery.ladder.len(), 5);
    let seen = receipt.build_lock.as_ref().unwrap();
    assert_eq!(seen.waited_s, 150);
    assert_eq!(seen.no_build_observed_s, 149);
    assert_eq!(seen.hold_s, Some(749));
    assert!(receipt.outcomes["build_lock"].starts_with("holder_idle_after_build"));
    assert!(!labels(&mock).iter().any(|l| l == "expo-run-ios"));
    // A live holder is never taken.
    assert_eq!(
        qaren::buildplan::read_holder(&lock).unwrap().run_id,
        "holder-run"
    );
    let json = receipt.to_json();
    for private in ["other-home", ".locks", "qaren-holder-run"] {
        assert!(!json.contains(private), "{private} leaked: {json}");
    }
    assert!(
        !json
            .split(|c: char| !c.is_ascii_digit())
            .any(|token| token == "4242"),
        "holder PID leaked: {json}"
    );
}

#[test]
fn a_cancel_while_waiting_for_the_build_lock_never_takes_it() {
    let repo = common::temp_repo();
    let scenario_path = write_scenario(&repo, &ios_scenario_yaml(8791));
    let lock = seed_build_holder(&repo);
    let mut mock = MockRunner::new();
    script_ios_prepare_to_claim(&mut mock, &repo);
    script_live_idle_holder_polls(&mut mock, 2);
    mock.cancel_at_ms = Some((1_770_000_002_000, "received SIGINT".into()));

    let receipt = prepare(&mut mock, &prepare_args(&scenario_path, false, None));

    assert_eq!(mock.remaining(), 0);
    assert_eq!(receipt.result, ReceiptResult::Refused);
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.code, FailureCode::RunCancelled);
    assert_eq!(failure.phase, "build_lock_wait");
    let recovery = failure.build_recovery().unwrap();
    assert_eq!(
        recovery.reason,
        qaren::failure::RecoveryReason::RunCancelled
    );
    // The run still owns its simulator, so its own cleanup is the next rung.
    assert!(recovery.own_cleanup_required);
    assert_eq!(receipt.build_lock.as_ref().unwrap().waited_s, 2);
    assert!(!labels(&mock).iter().any(|l| l == "expo-run-ios"));
    assert_eq!(
        qaren::buildplan::read_holder(&lock).unwrap().run_id,
        "holder-run"
    );
}

#[test]
fn a_new_holder_during_the_wait_restarts_the_no_build_observation() {
    let repo = common::temp_repo();
    let scenario_path = write_scenario(
        &repo,
        &format!(
            "{}deadlines:\n  build_seconds: 30\n",
            ios_scenario_yaml(8791)
        ),
    );
    let lock = seed_build_holder(&repo);
    let mut mock = MockRunner::new();
    script_ios_prepare_to_claim(&mut mock, &repo);
    script_live_idle_holder_polls(&mut mock, 30);
    // During the tenth poll the first holder finishes and a second run claims the lock.
    let swapped = lock.clone();
    let mut polls = 0;
    mock.observe = Some(Box::new(move |spec| {
        if spec.label == "ps-groups" {
            polls += 1;
            if polls == 10 {
                let mut next = qaren::buildplan::read_holder(&swapped).unwrap();
                next.holder = "qaren-second-run".into();
                next.run_id = "second-run".into();
                qaren::buildplan::save_json(&swapped.join("holder.json"), &next).unwrap();
            }
        }
    }));

    let receipt = prepare(&mut mock, &prepare_args(&scenario_path, false, None));

    assert_eq!(mock.remaining(), 0);
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.code, FailureCode::BuildContended);
    assert!(
        failure
            .next_action
            .contains("held by run second-run (alive: yes; no build process for 19 s)"),
        "{}",
        failure.next_action
    );
    let seen = receipt.build_lock.as_ref().unwrap();
    assert_eq!(seen.holder.as_deref(), Some("second-run"));
    assert_eq!(seen.no_build_observed_s, 19);
    assert_eq!(seen.waited_s, 30);
}

#[test]
fn an_ios_build_claim_without_its_own_process_identity_refuses_before_claiming() {
    let repo = common::temp_repo();
    let scenario_path = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_validation(&mut mock, &repo, IOS_TOOLS);
    mock.expect_run("lsof", free_port());
    mock.expect_run("ps", CmdOutput::failed(1, ""));
    mock.expect_run("ps", CmdOutput::failed(1, ""));

    let receipt = prepare(&mut mock, &prepare_args(&scenario_path, false, None));

    // The dependency install claims the checkout's install lock first, so a run
    // without its own identity now refuses there, before it claims the native build lock or creates a simulator.
    assert_eq!(mock.remaining(), 0);
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!((failure.phase.as_str(), failure.code), ("deps", FailureCode::OwnershipUnproven), "{failure:?}");
    assert!(!mock.calls.iter().any(|c| c.rendered().contains("simctl create")));
    assert!(!repo.join(".locks/native-build-ios").exists());
}

#[test]
fn an_unresolved_build_lock_release_stops_before_install_and_keeps_the_lock() {
    let repo = common::temp_repo();
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_prepare_to_prepublish(&mut mock, &repo, "", "");
    mock.expect_run("ls-files", CmdOutput::success(""));
    common::script_xcode(&mut mock);
    let lock = repo.join(".locks/native-build-ios");
    let unreadable = lock.clone();
    let mut probing = RecordProbeRunner {
        inner: mock,
        repo: repo.to_path_buf(),
        run_id: format!(
            "ios-simulator-{}",
            qaren::timefmt::compact_utc(1_770_000_000_000)
        ),
        probe_label: "git-head#2".into(),
        observed: None,
        cancel_copy: None,
        copied_bytes: std::cell::Cell::new(0),
        at_probe: Some(Box::new(move |_| {
            std::fs::write(unreadable.join("holder.json"), "{").unwrap();
        })),
    };

    let receipt = prepare(&mut probing, &prepare_args(&scenario, false, None));

    assert_eq!(probing.inner.remaining(), 0);
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(
        failure.code,
        FailureCode::RunRecordUpdateFailed,
        "{failure:?}"
    );
    assert_eq!(failure.phase, "build_lock");
    assert_eq!(
        failure.build_recovery().unwrap().reason,
        qaren::failure::RecoveryReason::OwnershipUnresolved
    );
    assert_eq!(
        receipt.outcomes["build_lock_release"],
        "retained: lock release was refused or unresolved"
    );
    assert!(lock.exists());
    let record = RunRecord::load(&repo, &receipt.run_id).unwrap();
    assert!(record.resources.build_lock.is_some(), "never reported free");
    assert!(!probing
        .inner
        .calls
        .iter()
        .any(|c| c.label == "simctl-install"));
}

#[test]
fn an_unreadable_candidate_at_the_post_build_recheck_refuses_as_unavailable() {
    let repo = common::temp_repo();
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_validation(&mut mock, &repo, IOS_TOOLS);
    mock.expect_run("lsof", free_port());
    mock.expect_run("ps", CmdOutput::success(LSTART));
    mock.expect_run("ps", CmdOutput::success("qaren prepare"));
    common::script_ios_deps(&mut mock);
    mock.expect_run("ls-files", CmdOutput::success(""));
    common::script_xcode(&mut mock);
    mock.expect_run("simctl create", CmdOutput::success(UDID));
    mock.expect_run("simctl bootstatus", CmdOutput::success("finished"));
    common::script_finite_ios_build_only(&mut mock, "expo run:ios");
    mock.expect_run(
        "git",
        CmdOutput::failed(
            128,
            "fatal: not a git repository (or any of the parent directories): .git",
        ),
    );

    let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));

    assert_eq!(receipt.result, ReceiptResult::Refused);
    let failure = receipt.failure.unwrap();
    assert_eq!(failure.code, FailureCode::CandidateUnavailable);
    assert_eq!(failure.phase, "verify");
    assert!(failure.recovery.is_none());
    assert_eq!(
        failure.next_action.as_str(),
        format!(
            "qaren cleanup {} --json; then check that the candidate's volume or path is available again, then re-run; QaReN does not recreate or move the candidate",
            receipt.run_id
        )
    );
    assert_eq!(mock.remaining(), 0);
    assert!(!mock.calls.iter().any(|spec| spec.label == "simctl-install"));
}

#[test]
fn build_probe_timeouts_prioritize_expiry_over_candidate_drift() {
    use qaren::failure::RecoveryReason;
    // The window is three times build_seconds from the lock claim: 90 s here.
    for elapsed_ms in [1000, 90_000] {
        let repo = common::temp_repo();
        let scenario = write_scenario(
            &repo,
            &format!(
                "{}deadlines:\n  build_seconds: 30\n",
                ios_scenario_yaml(8791)
            ),
        );
        let mut mock = MockRunner::new();
        script_validation(&mut mock, &repo, IOS_TOOLS);
        mock.expect_run("lsof", free_port());
        mock.expect_run("ps", CmdOutput::success(LSTART));
        mock.expect_run("ps", CmdOutput::success("qaren prepare"));
        common::script_ios_deps(&mut mock);
        mock.expect_run("ls-files", CmdOutput::success(""));
        common::script_xcode(&mut mock);
        mock.expect_run("simctl create", CmdOutput::success(UDID));
        mock.expect_run("simctl bootstatus", CmdOutput::success("finished"));
        common::script_finite_ios_build_only(&mut mock, "expo run:ios");
        mock.expect_run("git", CmdOutput::success(&"b".repeat(40)));
        mock.expect_run(
            "git",
            CmdOutput {
                timed_out: true,
                duration_ms: elapsed_ms,
                ..Default::default()
            },
        );
        mock.advance_on = Some(("status --porcelain".into(), elapsed_ms));
        let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));
        let failure = receipt.failure.unwrap();
        if elapsed_ms == 90_000 {
            assert_eq!(failure.code, FailureCode::BuildFailed);
            assert_eq!(failure.phase, "build");
            assert_eq!(
                failure.build_recovery().unwrap().reason,
                RecoveryReason::BuildBudgetExhausted
            );
        } else {
            // A timed-out git status proves no change: the candidate was unreadable, not drifted.
            assert_eq!(failure.code, FailureCode::CandidateUnavailable);
            assert_eq!(failure.phase, "verify");
            assert!(failure.recovery.is_none());
            assert_eq!(receipt.result, ReceiptResult::Refused);
        }
        assert_eq!(mock.remaining(), 0);
        assert!(!repo.join(".locks/native-build-ios").exists());
        assert!(!mock.calls.iter().any(|spec| spec.label == "simctl-install"));
    }
}

#[test]
fn borrowed_prepare_reprobes_identity_before_and_after_dependencies() {
    for retry_phase in 0..2 {
        let repo = common::temp_repo();
        let scenario_path = write_scenario(&repo, &ios_scenario_yaml(8791));
        let mut mock = MockRunner::new();
        script_borrowed_until_lease(&mut mock, &repo, "Booted");
        mock.expect_run("lsof", free_port());
        mock.expect_run(
            "simctl list devices -j",
            CmdOutput::success(&borrowed_inventory("Booted")),
        );
        for phase in 0..2 {
            if retry_phase == phase {
                let mut unknown = admission_for(BORROWED, "unknown");
                let mut value: serde_json::Value = serde_json::from_str(&unknown.stdout).unwrap();
                value["evidence"] =
                    serde_json::json!({"reason":"executable_identity_unproven","pid":812});
                unknown.stdout = value.to_string();
                mock.expect_run("fresh-install-preflight.js", unknown);
            }
            mock.expect_run("fresh-install-preflight.js", clear_admission());
            if phase == 0 {
                common::script_ios_deps(&mut mock);
            }
        }
        script_borrowed_after_boot(&mut mock, &borrowed_inventory("Booted"));
        observe_borrowed_custody(&mut mock, &repo);
        let receipt = prepare(&mut mock, &borrowed_args(&scenario_path, false));
        assert_eq!(
            receipt.result,
            ReceiptResult::Ready,
            "{}",
            receipt.to_json()
        );
        assert_eq!(mock.remaining(), 0);
        let key = if retry_phase == 0 {
            "admission_before_deps"
        } else {
            "admission_before_mutation"
        };
        let summary: serde_json::Value = serde_json::from_str(&receipt.outcomes[key]).unwrap();
        assert_eq!(summary["attempts"], 2);
        assert_eq!(summary["elapsedMs"], 500);
        assert_eq!(summary["terminalReason"], "clear");
        assert_eq!(
            labels(&mock)
                .iter()
                .filter(|s| *s == "fresh-install-admission")
                .count(),
            3
        );
        assert_no_simulator_power(&mock);
    }
}

#[test]
fn ios_metro_preserves_effective_pnpm_options_or_inherited_fallback() {
    // pnpm prints any warning on stdout before the value; the warning text must never become Node options.
    const WARNING: &str = "WARN  Unsupported setting \"force\" in the environment\n";
    for (output, base, fallback) in [
        (
            CmdOutput::success("\"--max-old-space-size=4096\"\n"),
            "--max-old-space-size=4096",
            false,
        ),
        (
            CmdOutput::success(&format!("{WARNING}\"--max-old-space-size=4096\"\n")),
            "--max-old-space-size=4096",
            false,
        ),
        (CmdOutput::success(""), "--trace-warnings", false),
        (CmdOutput::success("undefined\n"), "--trace-warnings", false),
        (
            CmdOutput::success(&format!("{WARNING}undefined\n")),
            "--trace-warnings",
            false,
        ),
        // pnpm 9+ with --json prints only the warning when unset.
        (CmdOutput::success(WARNING), "--trace-warnings", false),
        // pnpm 8 ignores --json and prints the raw value, with or without a warning first.
        (
            CmdOutput::success("--max-old-space-size=4096\n"),
            "--max-old-space-size=4096",
            false,
        ),
        (
            CmdOutput::success(&format!("{WARNING}--max-old-space-size=4096\n")),
            "--max-old-space-size=4096",
            false,
        ),
        // A coloured warning (FORCE_COLOR) is still a warning.
        (
            CmdOutput::success(
                "\u{1b}[33mWARN\u{1b}[39m  Unsupported setting\n--max-old-space-size=4096\n",
            ),
            "--max-old-space-size=4096",
            false,
        ),
        (
            CmdOutput::success("\u{1b}[33m WARN \u{1b}[39m Unsupported setting\n"),
            "--trace-warnings",
            false,
        ),
        // Anything but one Node-flag value left after pnpm's notices: no configured options, logged.
        (
            CmdOutput::success("unexpected output\n--max-old-space-size=4096\n"),
            "--trace-warnings",
            true,
        ),
        (
            CmdOutput::success("Some unrecognised message\n"),
            "--trace-warnings",
            true,
        ),
        (
            CmdOutput::success("\"--max-old-space-size=4096\n"),
            "--trace-warnings",
            true,
        ),
        (
            CmdOutput::failed(1, "private-config-error"),
            "--trace-warnings",
            true,
        ),
        (
            CmdOutput {
                timed_out: true,
                ..Default::default()
            },
            "--trace-warnings",
            true,
        ),
    ] {
        let repo = common::temp_repo();
        std::fs::write(
            repo.join("test-app/.npmrc"),
            "node-options=--max-old-space-size=${HEAP}\n",
        )
        .unwrap();
        let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
        let mut mock = MockRunner::new();
        mock.environment.insert("HEAP".into(), "4096".into());
        mock.environment
            .insert("NODE_OPTIONS".into(), "--trace-warnings".into());
        script_ios_prepare_reading_artifact_with_options(&mut mock, &repo, |_| {}, output);
        mock.expect_run(
            "simctl list devices -j",
            CmdOutput::success(&common::sim_inventory(common::CREATED_UDID, "Booted")),
        );
        mock.expect_run("simctl install", CmdOutput::success(""));
        common::script_ios_metro_wait_and_launch(&mut mock, CmdOutput::success(""));
        script_ios_readiness(&mut mock);
        mock.expect_run("ls-files", CmdOutput::success(""));
        common::script_xcode(&mut mock);
        let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));
        assert_eq!(
            receipt.result,
            ReceiptResult::Ready,
            "{}",
            receipt.to_json()
        );
        let query = mock
            .calls
            .iter()
            .find(|s| s.label == "pnpm-node-options")
            .unwrap();
        assert_eq!(query.cwd.as_deref(), Some(repo.join("test-app").as_path()));
        let metro = mock.calls.iter().find(|s| s.label == "expo-start").unwrap();
        let run_dir = RunRecord::run_dir(scenario.parent().unwrap(), &receipt.run_id);
        let preload = run_dir.join("runtime-version-pin.cjs");
        let pin = run_dir.join("metro-listen-pin.cjs");
        // Issue 1484: the listen pin follows the runtime-version pin.
        let expected = format!(
            "{base} --dns-result-order=ipv4first --require \"{}\" --require \"{}\"",
            preload.display(),
            pin.display()
        );
        for key in ["NODE_OPTIONS", "npm_config_node_options"] {
            assert!(metro.env.contains(&(key.into(), expected.clone())));
        }
        // The macOS smoke (tests/metro_bind_smoke.rs) builds its start from these inputs: this is the run's own call.
        let start = qaren::package_manager::app_cli_spec(
            qaren::adapters::metro::start_spec(
                &repo.join("test-app"),
                8791,
                qaren::adapters::metro::Listen::Loopback,
                false,
                &[&preload, &pin],
                Some(base),
            ),
            qaren::package_manager::Manager::Pnpm,
            &repo.join("test-app"),
        )
        .unwrap();
        assert_eq!(metro, &start.held());
        assert_eq!(receipt.outcomes.contains_key("pnpm_node_options"), fallback);
        assert!(!receipt.to_json().contains("private-config-error"));
        assert_eq!(mock.remaining(), 0);
    }
}

#[test]
fn fingerprint_policy_is_not_diagnosed_before_any_manifest_attempt() {
    let repo = common::temp_repo();
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    embed_fingerprint_policy(&mut mock, scenario.parent().unwrap().to_path_buf(), false);
    script_ios_prepare_before_request_probe_reading(&mut mock, &repo, |m| {
        m.expect_run(
            "plutil -convert json",
            CmdOutput::success(r#"{"EXUpdatesRuntimeVersion":"file:fingerprint"}"#),
        );
    });
    mock.advance_on = Some(("qaren-request-probe".into(), 2_400_000));
    mock.expect_run(
        "qaren-request-probe",
        CmdOutput {
            timed_out: true,
            duration_ms: 15_000,
            ..Default::default()
        },
    );
    common::script_ios_metro_cleanup(&mut mock);
    let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.code, FailureCode::ManifestNotWarm);
    assert_eq!(
        receipt.runtime_version.as_ref().unwrap().embedded_policy,
        qaren::expo_updates::EmbeddedPolicy::Fingerprint
    );
    assert!(!mock.calls.iter().any(|spec| spec.label == "metro-manifest"));
    assert!(!failure.detail.to_string().contains("fingerprint"));
    assert!(!failure.next_action.contains("runtime_version.pin"));
    assert!(!failure.next_action.contains("runtimeVersion"));
    assert!(failure.next_action.contains("Metro answered /status"));
    assert_eq!(mock.remaining(), 0);
}

// AI-471: the native build's own clock; past its limit, progress decides.

fn growing(reads: u64) -> std::collections::VecDeque<Option<u64>> {
    (0..=reads).map(Some).collect()
}

fn script_ios_ready_with_build(
    mock: &mut MockRunner,
    repo: &std::path::Path,
    build: impl FnOnce(&mut MockRunner),
) {
    let empty = |m: &mut MockRunner| {
        m.expect_run("ls-files", CmdOutput::success(""));
        common::script_xcode(m);
    };
    script_ios_prepare_to_claim(mock, repo);
    build(mock);
    script_ios_prepublish(mock, "", empty);
    common::script_ios_after_publish(
        mock,
        CmdOutput::success(""),
        |m| common::script_proven_install(m, CmdOutput::success("")),
        common::script_ios_launch,
    );
    script_ios_readiness(mock);
    empty(mock);
}

// A compile that never exits on its own, then its teardown: inventory, TERM, KILL, absence.
fn timed_out_ios_build(
    build_seconds: Option<u64>,
    counts: std::collections::VecDeque<Option<u64>>,
) -> qaren::receipt::Receipt {
    timed_out_ios_build_seeded(build_seconds, counts, |_| {})
}

// `seed` prepares the machine's runs root (the repo here) before the run.
fn timed_out_ios_build_seeded(
    build_seconds: Option<u64>,
    counts: std::collections::VecDeque<Option<u64>>,
    seed: impl FnOnce(&std::path::Path),
) -> qaren::receipt::Receipt {
    let repo = common::temp_repo();
    seed(&repo);
    let deadlines = build_seconds
        .map(|s| format!("deadlines:\n  build_seconds: {s}\n"))
        .unwrap_or_default();
    let scenario_path = write_scenario(&repo, &format!("{}{deadlines}", ios_scenario_yaml(8791)));
    let mut mock = MockRunner::new();
    script_ios_prepare_to_claim(&mut mock, &repo);
    mock.expect_spawn_piped("expo run:ios", 5000, "", None);
    mock.expect_run("ps", CmdOutput::success(LSTART));
    mock.expect_run("ps", CmdOutput::success("qaren-build"));
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n5000 5000 S\n"));
    mock.expect_run("ps -p 5000 -o lstart=", CmdOutput::success(LSTART));
    mock.expect_run("ps -p 5000 -o stat=", CmdOutput::success("S"));
    mock.expect_run("lstart=", CmdOutput::success(LSTART));
    mock.expect_run("stat=", CmdOutput::success("S"));
    mock.expect_run("/bin/kill -TERM -- -5000", CmdOutput::success(""));
    mock.expect_run("lstart=", CmdOutput::success(LSTART));
    mock.expect_run("stat=", CmdOutput::success("S"));
    mock.expect_run("/bin/kill -KILL -- -5000", CmdOutput::success(""));
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
    mock.scripted_log_lines = counts;
    let args = prepare_args(&scenario_path, false, None);
    let receipt = prepare(&mut mock, &args);
    assert_eq!(mock.remaining(), 0);
    assert_eq!(receipt.result, ReceiptResult::Failed);
    let record = RunRecord::load(&repo, &receipt.run_id).unwrap();
    assert!(record.resources.build_process().is_none(), "build stopped");
    assert!(record.resources.build_lock.is_none());
    assert!(!args.lock_root.join("native-build-ios").exists());
    receipt
}

fn limit_of(receipt: &qaren::receipt::Receipt) -> &qaren::failure::LimitFacts {
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.code, FailureCode::BuildFailed, "{failure:?}");
    failure
        .limit
        .as_deref()
        .expect("a cut for time carries its limit")
}

#[test]
fn b1_a_build_past_its_limit_that_keeps_writing_passes() {
    let repo = common::temp_repo();
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_ios_ready_with_build(&mut mock, &repo, |m| {
        common::script_finite_ios_build_exiting_after(m, "expo run:ios", 3_300_000)
    });
    mock.scripted_log_lines = growing(3400);
    let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));
    assert_eq!(
        receipt.result,
        ReceiptResult::Ready,
        "{:?}",
        receipt.failure
    );
    assert_eq!(mock.remaining(), 0);
    let took = receipt.timings_ms["native_build"];
    assert!((3_300_000..3_300_200).contains(&took), "{took}");
    assert_eq!(
        receipt.outcomes["build_limit"],
        "limit 2400 s; the build took 3300 s and went on because it kept producing output; window 7200 s"
    );
    // The forecast after this build's sample: 1.5 times 3300 s.
    assert_eq!(receipt.outcomes["build_next_limit"], "4950 s");
}

#[test]
fn b2_waiting_for_the_lock_is_not_build_time() {
    let repo = common::temp_repo();
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let lock = seed_build_holder(&repo);
    let mut mock = MockRunner::new();
    script_ios_ready_with_build(&mut mock, &repo, |m| {
        script_live_idle_holder_polls(m, 900);
        // A static log: no line count at all, and it still finishes inside its limit.
        common::script_finite_ios_build_exiting_after(m, "expo run:ios", 2_000_000);
    });
    let released = lock.clone();
    let mut polls = 0;
    mock.observe = Some(Box::new(move |spec| {
        if spec.label == "ps-groups" {
            polls += 1;
            if polls == 900 {
                std::fs::remove_dir_all(&released).unwrap();
            }
        }
    }));
    let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));
    assert_eq!(
        receipt.result,
        ReceiptResult::Ready,
        "{:?}",
        receipt.failure
    );
    assert_eq!(mock.remaining(), 0);
    assert_eq!(receipt.build_lock.unwrap().waited_s, 900);
    let took = receipt.timings_ms["native_build"];
    assert!((2_000_000..2_000_200).contains(&took), "{took}");
}

#[test]
fn b3_b6_b7_a_build_that_stands_still_is_cut_and_says_what_ran_out() {
    let receipt = timed_out_ios_build(None, growing(2000));
    let limit = limit_of(&receipt);
    assert_eq!(limit.phase, "native_build");
    assert_eq!(limit.setting, "deadlines.build_seconds");
    assert_eq!(limit.ended_by, qaren::failure::LimitEnd::NoProgress);
    assert_eq!((limit.elapsed_s, limit.limit_s), (2600, 2400));
    assert_eq!((limit.window_s, limit.idle_s), (7200, Some(600)));
    assert_eq!(limit.last_progress_age_s, Some(600));
    assert_eq!(limit.next_limit_s, Some(2400));
    // B6: the cut's own detail and log pointer reach the receipt; the window check does not replace it.
    let failure = receipt.failure.as_ref().unwrap();
    assert!(failure.detail.to_string().starts_with(
        "the native build was stopped after 2600 s: it had produced no output for 600 s, past its limit of 2400 s; see "
    ), "{failure:?}");
    common::canary::assert_pointer_not_evidence(serde_json::to_value(failure).unwrap());
    // B7: re-run after the run's own cleanup; the cleanup comes first.
    let recovery = failure.build_recovery().unwrap();
    assert_eq!(
        recovery.reason,
        qaren::failure::RecoveryReason::BuildTimeLimit
    );
    assert_eq!(recovery.next_rung, Some(1));
    assert_eq!(recovery.action, qaren::failure::RecoveryAction::Rerun);
    assert!(recovery.ladder[0].applicable);
    assert!(!recovery.requires_user_ok && !recovery.destroys_state);
    assert!(recovery.own_cleanup_required);
    assert_eq!(
        recovery.own_run_id.as_deref(),
        Some(receipt.run_id.as_str())
    );
    assert_eq!(
        failure.next_action.to_string(),
        format!(
            "qaren cleanup {} --json; only after cleanup completes: run again",
            receipt.run_id
        )
    );
    let json = receipt.to_json();
    assert!(json.contains("\"reason\": \"build_time_limit\""), "{json}");
    assert!(json.contains("\"action\": \"rerun\""));
    assert!(json.contains("\"ended_by\": \"no_progress\""));
}

#[test]
fn b3_the_idle_window_floor_at_small_limits() {
    // 400 s: the last line at 300 s is 100 s old at the limit; cut 300 s after it.
    let receipt = timed_out_ios_build(Some(400), growing(300));
    let limit = limit_of(&receipt);
    assert_eq!(limit.ended_by, qaren::failure::LimitEnd::NoProgress);
    assert_eq!((limit.elapsed_s, limit.idle_s), (600, Some(300)));
    // 100 s: the window (300 s) ends before the idle window can run out after the limit.
    let receipt = timed_out_ios_build(Some(100), growing(90));
    let limit = limit_of(&receipt);
    assert_eq!(limit.ended_by, qaren::failure::LimitEnd::Window);
    assert_eq!((limit.elapsed_s, limit.window_s), (300, 300));
    assert_eq!(limit.last_progress_age_s, Some(210));
    assert_eq!(limit.next_limit_s, Some(300));
}

#[test]
fn b4_a_build_with_no_progress_is_cut_at_its_limit_exactly() {
    for counts in [
        std::iter::repeat_n(Some(7), 2500).collect(),
        std::collections::VecDeque::new(),
    ] {
        let receipt = timed_out_ios_build(None, counts);
        let limit = limit_of(&receipt);
        assert_eq!(limit.ended_by, qaren::failure::LimitEnd::NoProgress);
        assert_eq!(
            (limit.elapsed_s, limit.last_progress_age_s),
            (2400, Some(2400))
        );
    }
}

#[test]
fn b5_a_build_that_always_writes_ends_with_its_window() {
    let receipt = timed_out_ios_build(None, growing(7300));
    let limit = limit_of(&receipt);
    assert_eq!(limit.ended_by, qaren::failure::LimitEnd::Window);
    assert_eq!((limit.elapsed_s, limit.window_s), (7200, 7200));
    assert_eq!(limit.next_limit_s, None);
    let failure = receipt.failure.as_ref().unwrap();
    assert!(failure
        .detail
        .to_string()
        .contains("it reached the end of its window of 7200 s"));
    assert!(failure
        .next_action
        .contains("build the app with the project's own tools"));
    let receipt = timed_out_ios_build(Some(600), growing(1900));
    let limit = limit_of(&receipt);
    assert_eq!(
        (limit.ended_by, limit.elapsed_s),
        (qaren::failure::LimitEnd::Window, 1800)
    );
    assert_eq!(limit.next_limit_s, Some(1800));
    assert!(receipt
        .failure
        .as_ref()
        .unwrap()
        .next_action
        .contains("set deadlines.build_seconds to 1800, then run again"));
}

// AI-471 slice 2: the build's duration is recorded per machine and raises the next limit.

fn timings_file(runs_root: &std::path::Path) -> std::path::PathBuf {
    qaren::build_timings::path(runs_root, "ios", "com.rndevagent.testapp").unwrap()
}

fn seed_timings(runs_root: &std::path::Path, work_s: &[u64]) {
    for &work_s in work_s {
        qaren::build_timings::append(
            &timings_file(runs_root),
            qaren::build_timings::Sample {
                work_s,
                at: "2026-11-15T00:00:00Z".into(),
            },
        )
        .unwrap();
    }
}

#[test]
fn l1_l3_a_passing_build_is_recorded_and_the_next_run_uses_the_learned_limit() {
    let first = common::temp_repo();
    let scenario = write_scenario(&first, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_ios_ready_with_build(&mut mock, &first, |m| {
        common::script_finite_ios_build_exiting_after(m, "expo run:ios", 3_000_000)
    });
    mock.scripted_log_lines = growing(3100);
    let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));
    assert_eq!(
        receipt.result,
        ReceiptResult::Ready,
        "{:?}",
        receipt.failure
    );
    let samples = qaren::build_timings::read(&timings_file(&first)).unwrap();
    assert_eq!(samples.iter().map(|s| s.work_s).collect::<Vec<_>>(), [3000]);
    assert_eq!(receipt.outcomes["build_next_limit"], "4500 s");
    // Second run on the same machine: a build that stands still is cut at the learned 4500 s.
    let recorded = std::fs::read(timings_file(&first)).unwrap();
    let receipt = timed_out_ios_build_seeded(None, Default::default(), |root| {
        std::fs::create_dir_all(timings_file(root).parent().unwrap()).unwrap();
        std::fs::write(timings_file(root), &recorded).unwrap();
    });
    let limit = limit_of(&receipt);
    assert_eq!(limit.ended_by, qaren::failure::LimitEnd::NoProgress);
    assert_eq!((limit.elapsed_s, limit.limit_s), (4500, 4500));
    assert!(limit.learned);
    assert_eq!(limit.next_limit_s, Some(4500));
    assert_eq!(
        receipt.outcomes["build_limit_learned"],
        "limit 4500 s, learned from 1 earlier builds on this machine (configured 2400 s)"
    );
}

#[test]
fn l4_a_cut_with_a_learned_limit_names_the_next_limit_by_its_end() {
    // Learned 6000 s: the window is the 7200 s maximum, so no setting helps.
    let receipt =
        timed_out_ios_build_seeded(None, growing(7300), |root| seed_timings(root, &[4000]));
    let limit = limit_of(&receipt);
    assert_eq!(
        (limit.ended_by, limit.elapsed_s),
        (qaren::failure::LimitEnd::Window, 7200)
    );
    assert!(limit.learned);
    assert_eq!(limit.next_limit_s, None);
    // Learned 1200 s over a configured 600 s: the window just used (3600 s) is the next limit.
    let receipt =
        timed_out_ios_build_seeded(Some(600), growing(3700), |root| seed_timings(root, &[800]));
    let limit = limit_of(&receipt);
    assert_eq!(
        (limit.ended_by, limit.elapsed_s),
        (qaren::failure::LimitEnd::Window, 3600)
    );
    assert_eq!((limit.limit_s, limit.next_limit_s), (1200, Some(3600)));
    assert!(limit.learned);
}

#[test]
fn l5_a_corrupt_record_leaves_the_configured_limit_and_a_note() {
    let receipt = timed_out_ios_build_seeded(None, Default::default(), |root| {
        std::fs::create_dir_all(timings_file(root).parent().unwrap()).unwrap();
        std::fs::write(timings_file(root), "{half").unwrap();
    });
    let limit = limit_of(&receipt);
    assert_eq!((limit.elapsed_s, limit.limit_s), (2400, 2400));
    assert!(!limit.learned);
    assert_eq!(
        receipt.outcomes["build_timings"],
        "earlier build times were not used (not a build timings record); the configured limit of 2400 s applies"
    );
}

#[test]
fn l6_a_learned_limit_leaves_the_lock_wait_on_the_configured_limit() {
    let repo = common::temp_repo();
    let scenario_path = write_scenario(
        &repo,
        &format!(
            "{}deadlines:\n  build_seconds: 150\n",
            ios_scenario_yaml(8791)
        ),
    );
    seed_timings(&repo, &[1000]);
    seed_build_holder(&repo);
    let mut mock = MockRunner::new();
    script_ios_prepare_to_claim(&mut mock, &repo);
    script_live_idle_holder_polls(&mut mock, 150);
    let receipt = prepare(&mut mock, &prepare_args(&scenario_path, false, None));
    assert_eq!(mock.remaining(), 0);
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.code, FailureCode::BuildContended);
    assert!(failure
        .next_action
        .to_string()
        .contains("waited 150 s of the budget"));
}

// Prepare does not tear down before failing, so only the receipt says how to release the emulator.
#[test]
fn android_prepare_names_cleanup_when_the_cached_apk_is_rejected_as_a_file() {
    let repo = common::temp_repo();
    let yaml = common::android_scenario_yaml(8792).replace(
        "  revision: HEAD\n",
        "  revision: HEAD\n  dev_client_scheme: rndatest\n",
    );
    let scenario = write_scenario(&repo, &yaml);
    let sdk = android_sdk(&repo);
    common::seed_cached_apk_for(&repo, &repo.join("test-app"), None);
    let mut mock = MockRunner::new();
    script_android_through_farm_allocation(&mut mock, &repo);
    mock.expect_run(
        "install -r -d",
        CmdOutput::failed(1, "Failure [INSTALL_PARSE_FAILED_NO_CERTIFICATES]"),
    );

    let receipt = prepare(
        &mut mock,
        &prepare_args(&scenario, false, Some(sdk.to_string_lossy().into_owned())),
    );

    assert_eq!(mock.remaining(), 0, "{}", receipt.to_json());
    let failure = receipt.failure.unwrap();
    assert_eq!(failure.code, FailureCode::ArtifactInstallFailed);
    assert!(
        failure
            .detail
            .contains("(INSTALL_PARSE_FAILED_NO_CERTIFICATES)"),
        "{failure:?}"
    );
    let next = format!(
        "qaren cleanup {} --json; QaReN removed this APK from its native cache, so the next run builds the app again; if that build is rejected too, check the app's signing and ABI settings",
        receipt.run_id
    );
    assert_eq!(failure.next_action.as_str(), next);
    assert_eq!(receipt.next_action, next);
    let record = RunRecord::load(&repo, &receipt.run_id).unwrap();
    assert!(record.resources.any_owned());
    assert!(!qaren::buildplan::state_path(&repo, "android", "com.rndevagent.testapp").exists());
}

#[test]
fn android_reuse_dry_run_plans_the_request_probe_before_the_manifest() {
    use qaren::adapters::metro;
    use qaren::buildplan::BuildDecision;

    let repo = common::temp_repo();
    let yaml = common::android_scenario_yaml(8792).replace(
        "  revision: HEAD\n",
        "  revision: HEAD\n  dev_client_scheme: rndatest\n",
    );
    let scenario_path = write_scenario(&repo, &yaml);
    let sdk = android_sdk(&repo);
    // A prepare scenario borrows no device, so its fingerprint carries no ABI.
    common::seed_cached_apk_for(&repo, &repo.join("test-app"), None);

    let mut mock = MockRunner::new();
    script_validation(&mut mock, &repo, ANDROID_TOOLS);
    mock.expect_run("lsof", free_port());
    mock.expect_run("lsof", free_port());
    mock.expect_run("ls-files", CmdOutput::success(""));
    let receipt = prepare(
        &mut mock,
        &prepare_args(
            &scenario_path,
            true,
            Some(sdk.to_string_lossy().into_owned()),
        ),
    );
    assert_eq!(
        receipt.result,
        ReceiptResult::Planned,
        "{:?}",
        receipt.failure
    );
    assert_eq!(
        receipt.build.as_ref().unwrap().decision,
        BuildDecision::Reuse
    );
    assert_eq!(mock.remaining(), 0);
    let manifest = metro::manifest_spec(8792, "android").rendered();
    let at = receipt
        .planned_commands
        .iter()
        .position(|command| *command == manifest)
        .unwrap_or_else(|| panic!("no manifest request in {:?}", receipt.planned_commands));
    assert!(at > 0);
    assert_eq!(
        receipt.planned_commands[at - 1],
        metro::request_probe_spec(8792).rendered()
    );
    let adb = "<android_home>/platform-tools/adb -s 127.0.0.1:<adb_port>";
    let read_cmd = format!(
        "{adb} shell run-as com.rndevagent.testapp sh -c 'if [ -e shared_prefs/expo.modules.devmenu.sharedpreferences.xml.bak ]; then exit 5; elif [ -f shared_prefs/expo.modules.devmenu.sharedpreferences.xml ] && [ -r shared_prefs/expo.modules.devmenu.sharedpreferences.xml ]; then cat shared_prefs/expo.modules.devmenu.sharedpreferences.xml; elif [ -e shared_prefs/expo.modules.devmenu.sharedpreferences.xml ]; then exit 4; else exit 3; fi'"
    );
    let write_cmd = format!(
        "{adb} shell run-as com.rndevagent.testapp sh -c 'umask 077; rm -f shared_prefs/expo.modules.devmenu.sharedpreferences.xml.qaren; mkdir -p shared_prefs && cat > shared_prefs/expo.modules.devmenu.sharedpreferences.xml.qaren && [ \"$(wc -c < shared_prefs/expo.modules.devmenu.sharedpreferences.xml.qaren)\" -eq 115 ] && mv -f shared_prefs/expo.modules.devmenu.sharedpreferences.xml.qaren shared_prefs/expo.modules.devmenu.sharedpreferences.xml; r=$?; rm -f shared_prefs/expo.modules.devmenu.sharedpreferences.xml.qaren; exit $r'"
    );
    let pidof_cmd = format!("{adb} shell pidof com.rndevagent.testapp");
    let am_start_cmd = format!(
        "{adb} shell am start -a android.intent.action.VIEW --ez EXDevMenuDisableAutoLaunch true -d 'rndatest://expo-development-client/?url=http%3A%2F%2F127.0.0.1%3A8792%2F%3FdisableOnboarding%3D1&disableFab=1&__expo_disable_fab=1&__expo_disable_auto_launch=1' com.rndevagent.testapp"
    );
    assert_eq!(
        &receipt.planned_commands[at + 1..],
        &[
            format!("{adb} shell am get-current-user"),
            pidof_cmd.clone(),
            read_cmd.clone(),
            pidof_cmd.clone(),
            write_cmd,
            read_cmd,
            pidof_cmd,
            am_start_cmd,
        ]
    );
}

// ---- npm apps ----

const NPM_IOS_TOOLS: &[&str] = &["git", "npm", "node", "lsof", "curl", "ps", "xcrun"];
const NPM_LOCK: &str = "{\n  \"name\": \"rn-dev-agent-test\",\n  \"lockfileVersion\": 3,\n  \"requires\": true,\n  \"packages\": {\n    \"\": { \"name\": \"rn-dev-agent-test\" }\n  }\n}\n";

// The shared temporary repository, switched from pnpm to npm the way an npm app carries it.
fn npm_repo() -> common::TempRepo {
    let repo = common::temp_repo();
    let app = repo.join("test-app");
    std::fs::remove_file(app.join("pnpm-lock.yaml")).unwrap();
    std::fs::write(app.join("package-lock.json"), NPM_LOCK).unwrap();
    std::fs::write(
        app.join("package.json"),
        "{\n  \"name\": \"rn-dev-agent-test\",\n  \"packageManager\": \"npm@11.6.0\",\n  \"dependencies\": { \"left-pad\": \"1.3.0\" }\n}\n",
    )
    .unwrap();
    repo
}

// The installer runs as its own process group: spawn, its identity, then the group read proving it gone.
fn script_npm_ci(mock: &mut MockRunner, log: &str, exit: i32) {
    script_npm_script_policy(mock, "false");
    mock.expect_spawn_piped_logging("npm ci", 5000, log, exit);
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 16:00:00 2026"));
    mock.expect_run("ps", CmdOutput::success("qaren-build"));
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
}

fn script_npm_until_install(mock: &mut MockRunner, repo: &std::path::Path) {
    script_validation(mock, repo, NPM_IOS_TOOLS);
    mock.expect_run("lsof", free_port());
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 15:59:00 2026\n"));
    mock.expect_run("ps", CmdOutput::success("qaren prepare\n"));
}

// npm's ignore-scripts, os, cpu, libc, dry-run and package-lock-only settings are read before the tree is judged, with
// the app's registry grants, as npm 11 prints them for an app that sets none but ignore-scripts; the unset platform
// is then Node.js's own.
fn script_npm_script_policy(mock: &mut MockRunner, answer: &str) {
    mock.expect_run(
        "npm config get ignore-scripts os cpu libc",
        CmdOutput::success(&format!("ignore-scripts={answer}\nos=null\ncpu=null\nlibc=null\ndry-run=false\npackage-lock-only=false\n")),
    );
    mock.expect_run("process.platform", CmdOutput::success("darwin arm64\n"));
}

// A run whose own process identity cannot be read could never be proven gone later, so it claims no install lock
// and starts no installer.
#[test]
fn an_npm_run_without_a_provable_process_identity_refuses_before_claiming_the_install_lock() {
    let repo = npm_repo();
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let args = prepare_args(&scenario, false, None);
    let mut mock = MockRunner::new();
    script_validation(&mut mock, &repo, NPM_IOS_TOOLS);
    mock.expect_run("lsof", free_port());
    mock.expect_run("ps", CmdOutput::success(""));
    mock.expect_run("ps", CmdOutput::success("qaren prepare\n"));
    let receipt = prepare(&mut mock, &args);
    let failure = receipt.failure.clone().unwrap();
    assert_eq!((failure.phase.as_str(), failure.code), ("deps", FailureCode::OwnershipUnproven), "{failure:?}");
    assert!(failure.code.is_refusal());
    assert_eq!(mock.remaining(), 0);
    assert!(!mock.calls.iter().any(|c| c.label == "npm-install"));
    let name = qaren::commands::prepare::install_lock_name(&repo.join("test-app")).unwrap();
    assert!(!args.lock_root.join(name).exists());
    let record = RunRecord::load(&repo, &receipt.run_id).unwrap();
    assert!(record.resources.build_lock.is_none());
}

// Intent: cleanup answers for a run without a recorded process as for an ended one, so while such a prepare still works
// its record must not be there. Here the run is cancelled as soon as its record exists, so an earlier one ends it as
// RUN_CANCELLED instead of with its own refusal.
#[test]
fn a_prepare_without_a_provable_process_identity_saves_its_refusal_as_its_first_record() {
    let repo = npm_repo();
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let run_id = format!("ios-simulator-{}", qaren::timefmt::compact_utc(1_770_000_000_000));
    let mut mock = MockRunner::new();
    mock.cancel_once_exists = Some(RunRecord::path(&repo, &run_id));
    script_validation(&mut mock, &repo, NPM_IOS_TOOLS);
    mock.expect_run("lsof", free_port());
    mock.expect_run("-o lstart=", CmdOutput::failed(1, "ps: cannot fork"));
    mock.expect_run("-o command=", CmdOutput::success("qaren prepare\n"));

    let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));

    assert_eq!(receipt.run_id, run_id);
    let failure = receipt.failure.unwrap();
    assert_eq!((failure.phase.as_str(), failure.code), ("deps", FailureCode::OwnershipUnproven), "{failure:?}");
    assert_eq!(mock.remaining(), 0);
    let saved = RunRecord::load(&repo, &run_id).unwrap();
    assert_eq!(saved.phase, Phase::Failed);
    assert_eq!(saved.failure.unwrap().code, FailureCode::OwnershipUnproven);
}

// A granted registry variable reaches the real installer, yet neither its value nor anything the installer prints
// on either stream reaches the receipt, run.json or any file in the run folder. The same install with nothing
// listed logs the markers, which shows the scan reads what the install route writes.
#[test]
fn a_granted_registry_value_and_installer_output_reach_no_receipt_record_or_log() {
    use std::os::unix::fs::PermissionsExt;
    const TEST: &str = "a_granted_registry_value_and_installer_output_reach_no_receipt_record_or_log";
    if let Some(bin) = std::env::var_os("QAREN_REGISTRY_EVIDENCE_WORKER") {
        assert!(std::env::var("PATH").unwrap().starts_with(bin.to_str().unwrap()));
        registry_evidence_worker();
        return;
    }
    let bin = common::temp_dir("qaren-registry-npm");
    std::fs::write(
        bin.join("npm"),
        "#!/bin/sh\necho synthetic-registry-reply\necho synthetic-registry-error >&2\necho \"value:$PRIVATE_REGISTRY_TOKEN\" >&2\necho 'npm error code EUSAGE' >&2\nexit 1\n",
    )
    .unwrap();
    std::fs::set_permissions(bin.join("npm"), std::fs::Permissions::from_mode(0o755)).unwrap();
    let output = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", TEST, "--nocapture"])
        .env("QAREN_REGISTRY_EVIDENCE_WORKER", &*bin)
        .env("PATH", format!("{}:/usr/bin:/bin", bin.display()))
        .env("PRIVATE_REGISTRY_TOKEN", "synthetic-registry-value")
        .output()
        .unwrap();
    assert!(output.status.success(), "{}{}", String::from_utf8_lossy(&output.stdout), String::from_utf8_lossy(&output.stderr));
    assert!(String::from_utf8_lossy(&output.stdout).contains("1 passed"));
}

fn registry_evidence_worker() {
    for listed in [true, false] {
        let repo = npm_repo();
        let deps = if listed { "deps:\n  registry_auth_env: [PRIVATE_REGISTRY_TOKEN]\n" } else { "" };
        let scenario = write_scenario(&repo, &format!("{}{deps}", ios_scenario_yaml(8791)));
        let mut mock = MockRunner::new();
        mock.real_piped = Some((
            "npm-install".into(),
            qaren::exec::RealRunner::with_log_executable(env!("CARGO_BIN_EXE_qaren").into()),
        ));
        script_npm_until_install(&mut mock, &repo);
        script_npm_script_policy(&mut mock, "false");
        mock.expect_run("ps", CmdOutput::success("Wed Aug 12 16:00:00 2026"));
        mock.expect_run("ps", CmdOutput::success("qaren-build"));
        mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
        let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));
        mock.real_piped.as_mut().unwrap().1.flush_logs().unwrap();
        let failure = receipt.failure.as_ref().unwrap();
        assert_eq!(failure.code, FailureCode::DepsInstallFailed, "{listed}");
        if listed {
            // npm's reason is not shown, so the next step may not pick one: it names the registry and the lockfile.
            for words in ["cannot tell what failed", "check the listed names and the app's registry setup", "run npm ci in the app folder", "a lockfile that does not match package.json"] {
                assert!(failure.next_action.contains(words), "{words}: {failure:?}");
            }
        } else {
            assert!(failure.next_action.contains("the lockfile must match package.json"), "{failure:?}");
        }
        assert_eq!(mock.remaining(), 0);
        let install = mock.calls.iter().find(|c| c.label == "npm-install").unwrap();
        assert_eq!(install.registry_auth_env, if listed { vec!["PRIVATE_REGISTRY_TOKEN".to_string()] } else { vec![] });
        // Reading whether npm would install needs no registry token, so that read, made before anything is recorded and
        // also by doctor, prewarm and prepare's dry run, receives no registry name; the install's own settings read
        // keeps the listed ones.
        let modes = mock.calls.iter().find(|c| c.rendered().contains("npm config get dry-run package-lock-only")).unwrap();
        assert!(modes.registry_auth_env.is_empty(), "{listed} {:?}", modes.registry_auth_env);
        let settings = mock.calls.iter().find(|c| c.rendered().contains("npm config get ignore-scripts")).unwrap();
        assert_eq!(settings.registry_auth_env, install.registry_auth_env, "{listed}");
        let run_dir = RunRecord::run_dir(&repo, &receipt.run_id);
        assert!(run_dir.join("run.json").is_file());
        let log = run_dir.join("logs/npm-install.log");
        assert!(log.is_file(), "{}", log.display());
        let mut written = serde_json::to_string(&receipt).unwrap();
        let mut folders = vec![run_dir];
        while let Some(folder) = folders.pop() {
            for entry in std::fs::read_dir(&folder).unwrap() {
                let path = entry.unwrap().path();
                if path.is_dir() {
                    folders.push(path);
                } else {
                    written.push_str(&String::from_utf8_lossy(&std::fs::read(&path).unwrap()));
                }
            }
        }
        assert!(!written.contains("synthetic-registry-value"), "{listed}: {written}");
        if listed {
            assert!(!written.contains("synthetic-registry-reply"), "{written}");
            assert!(!written.contains("synthetic-registry-error"), "{written}");
            assert!(written.contains("[private output withheld]"), "{written}");
        } else {
            assert!(written.contains("synthetic-registry-reply"), "{written}");
            assert!(written.contains("synthetic-registry-error"), "{written}");
        }
    }
}

// Intent: a listed registry variable reaches npm's install and the Expo prebuild, never Metro, which runs the app's own
// code. This app names two in its node-options setting, one whose name looks secret and one whose name does not, and
// Metro starts with whatever npm answers for that setting, so a real npm that could read either here would put its
// value into Metro's NODE_OPTIONS.
#[test]
fn a_listed_registry_value_named_in_npms_node_options_never_reaches_metro() {
    const TEST: &str = "a_listed_registry_value_named_in_npms_node_options_never_reaches_metro";
    if std::env::var_os("QAREN_REGISTRY_METRO_WORKER").is_some() {
        registry_metro_worker();
        return;
    }
    let output = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", TEST, "--nocapture"])
        .env("QAREN_REGISTRY_METRO_WORKER", "1")
        .env("PRIVATE_REGISTRY_TOKEN", "synthetic-registry-value")
        .env("REGISTRY_AUTH", "synthetic-registry-value")
        .output()
        .unwrap();
    assert!(output.status.success(), "{}{}", String::from_utf8_lossy(&output.stdout), String::from_utf8_lossy(&output.stderr));
    assert!(String::from_utf8_lossy(&output.stdout).contains("1 passed"));
}

fn registry_metro_worker() {
    let Some(repo) = local_npm_repo() else { return };
    let app = repo.join("test-app");
    std::fs::write(app.join(".npmrc"), "node-options=--title=${PRIVATE_REGISTRY_TOKEN}-${REGISTRY_AUTH}\n").unwrap();
    std::fs::create_dir_all(app.join("node_modules/expo/bin")).unwrap();
    std::fs::write(app.join("node_modules/expo/bin/cli"), "").unwrap();
    let scenario = write_scenario(
        &repo,
        &format!("{}deps:\n  registry_auth_env: [PRIVATE_REGISTRY_TOKEN, REGISTRY_AUTH]\n", ios_scenario_yaml(8791)),
    );
    let mut mock = MockRunner::new();
    mock.environment.insert("PRIVATE_REGISTRY_TOKEN".into(), "synthetic-registry-value".into());
    mock.environment.insert("REGISTRY_AUTH".into(), "synthetic-registry-value".into());
    mock.real_private = Some("npm-config".into());
    script_npm_until_install(&mut mock, &repo);
    mock.expect_run("process.platform", CmdOutput::success(&common::node_platform()));
    mock.expect_spawn_piped_logging("npm ci", 5000, "", 0);
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 16:00:00 2026"));
    mock.expect_run("ps", CmdOutput::success("qaren-build"));
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
    mock.expect_run("git ls-files", CmdOutput::success(""));
    mock.expect_run("run:ios --help", CmdOutput::success(common::IOS_BUILD_HELP));
    script_ios_build_until_metro(&mut mock, "run:ios", |_| {});
    mock.expect_spawn_failure("expo/bin/cli start", "scripted Metro spawn failure");

    let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));

    assert_eq!(receipt.failure.as_ref().map(|f| f.code), Some(FailureCode::BuildFailed), "{}", receipt.to_json());
    assert_eq!(mock.remaining(), 0);
    let install = mock.calls.iter().find(|c| c.label == "npm-install").unwrap();
    assert_eq!(install.registry_auth_env, ["PRIVATE_REGISTRY_TOKEN", "REGISTRY_AUTH"]);
    let metro = mock.calls.iter().find(|c| c.label == "expo-start").unwrap();
    let options = &metro.env.iter().find(|(key, _)| key == "NODE_OPTIONS").unwrap().1;
    assert!(
        options.starts_with("--title=${PRIVATE_REGISTRY_TOKEN}-${REGISTRY_AUTH} "),
        "npm's answer reached Metro: {options}"
    );
    assert!(!format!("{metro:?}").contains("synthetic-registry-value"), "{metro:?}");
}

// A real npm app whose one dependency is a packed local folder, locked by real npm, so `npm ci` needs no registry.
fn local_npm_repo() -> Option<common::TempRepo> {
    let home = common::temp_dir("qaren-manager-home");
    let npm = |cwd: &std::path::Path, args: &[&str]| {
        let spec = common::isolated_manager(&qaren::exec::CmdSpec::new("npm", "npm", args, 120).cwd(cwd), &home);
        let out = qaren::exec::Runner::run(&mut qaren::exec::RealRunner::new(), &spec);
        assert!(out.ok() || args == ["--version"], "npm {args:?}: {}", out.summary());
        out.ok()
    };
    let repo = npm_repo();
    if !npm(&repo, &["--version"]) {
        eprintln!("skipping: npm is not on PATH");
        return None;
    }
    let app = repo.join("test-app");
    let src = repo.join("pad-src");
    std::fs::create_dir_all(&src).unwrap();
    std::fs::write(src.join("package.json"), "{\"name\": \"pad-local\", \"version\": \"1.0.0\"}\n").unwrap();
    std::fs::write(src.join("index.js"), "module.exports = 1;\n").unwrap();
    std::fs::create_dir_all(app.join("vendor")).unwrap();
    npm(&src, &["pack", "--silent", "--pack-destination", &app.join("vendor").to_string_lossy()]);
    std::fs::write(
        app.join("package.json"),
        "{\n  \"name\": \"rn-dev-agent-test\",\n  \"packageManager\": \"npm@11.6.0\",\n  \"dependencies\": { \"pad-local\": \"file:vendor/pad-local-1.0.0.tgz\" }\n}\n",
    )
    .unwrap();
    npm(&app, &["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund"]);
    Some(repo)
}

// The reuse a later run relies on is written by the run's own successful `npm ci`: the next unchanged run starts
// no installer, and a changed patch brings exactly one more install. A tree Git tracks is never reused, because a
// pull request can commit one with matching records and changed code. QaReN writes no record into such a tree: that
// new file made every run of an app that commits exactly npm's own packages end as candidate drift.
#[test]
fn an_npm_tree_qarens_own_install_wrote_is_reused_until_a_patch_changes_or_git_tracks_it() {
    let Some(repo) = local_npm_repo() else { return };
    let app = repo.join("test-app");
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let git = |args: &[&str]| {
        let identity = ["-c", "user.name=qaren-test", "-c", "user.email=qaren-test@example.invalid"];
        let output = std::process::Command::new("git").args(identity).args(args).current_dir(&app).output().unwrap();
        assert!(output.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&output.stderr));
        String::from_utf8(output.stdout).unwrap()
    };
    git(&["init", "-q"]);
    // `matches`: the records agree, so QaReN asks Git about the tree before it decides. It asks after each install too.
    let check = |matches: bool, installs: bool| {
        let mut mock = MockRunner::new();
        mock.real_piped = Some((
            "npm-install".into(),
            qaren::exec::RealRunner::with_log_executable(env!("CARGO_BIN_EXE_qaren").into()),
        ));
        script_npm_until_install(&mut mock, &repo);
        script_npm_script_policy(&mut mock, "false");
        let listing = ["ls-files", "-z", "--", ":(top,icase)*node_module*"];
        let asks_git = |mock: &mut MockRunner| {
            mock.expect_run(&format!("git {}", listing.join(" ")), CmdOutput::success(&git(&listing)));
        };
        if matches {
            asks_git(&mut mock);
        }
        if installs {
            mock.expect_run("ps", CmdOutput::success("Wed Aug 12 16:00:00 2026"));
            mock.expect_run("ps", CmdOutput::success("qaren-build"));
            mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
            asks_git(&mut mock);
        }
        let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));
        // This app has no Expo CLI, so each run stops at the build check, after its dependencies.
        assert_eq!(receipt.failure.as_ref().map(|f| f.code), Some(FailureCode::IosBuildCapabilityUnavailable));
        assert_eq!(mock.remaining(), 0, "{receipt:?}");
        let ran = mock.calls.iter().filter(|c| c.label == "npm-install").count();
        // The fixed test clock gives every run the same id; each run's folder goes before the next.
        std::fs::remove_dir_all(RunRecord::run_dir(&repo, &receipt.run_id)).unwrap();
        (receipt, ran)
    };
    let (first, ran) = check(false, true);
    assert_eq!(ran, 1);
    assert_eq!(first.outcomes["npm_install_outcome"], "npm ci replaced node_modules", "{:?}", first.outcomes);
    assert!(app.join("node_modules/pad-local/package.json").is_file());
    let (second, ran) = check(true, false);
    assert_eq!(ran, 0, "{:?}", second.outcomes);
    assert!(second.outcomes["npm_install"].starts_with("skipped:"), "{:?}", second.outcomes);
    std::fs::create_dir_all(app.join("patches")).unwrap();
    std::fs::write(app.join("patches/pad-local+1.0.0.patch"), "--- a/index.js\n+++ b/index.js\n").unwrap();
    let (third, ran) = check(false, true);
    assert_eq!(ran, 1);
    assert!(third.outcomes["npm_install"].contains("patches or npm's ignore-scripts, os, cpu or libc setting changed after the last install"), "{:?}", third.outcomes);
    let (_, ran) = check(true, false);
    assert_eq!(ran, 0);

    let tracked = "Git tracks files in node_modules, so a commit can have changed what is installed";
    let commit = || {
        git(&["add", "-f", "node_modules"]);
        git(&["commit", "-q", "--no-gpg-sign", "-m", "packages"]);
    };
    let record = app.join("node_modules/.qaren-npm-inputs");
    let written = std::fs::read(&record).unwrap();
    std::fs::remove_file(&record).unwrap();
    commit();
    let (npms_own, ran) = check(false, true);
    assert_eq!(ran, 1);
    assert_eq!(git(&["status", "--porcelain", "--", "node_modules"]), "");
    assert_eq!(npms_own.outcomes["npm_install_record"], format!("not recorded, so the next run reinstalls: {tracked}"));

    std::fs::write(&record, written).unwrap();
    std::fs::write(app.join("node_modules/pad-local/index.js"), "module.exports = 'changed';\n").unwrap();
    commit();
    let (changed, ran) = check(true, true);
    assert_eq!(ran, 1);
    assert_eq!(changed.outcomes["npm_install"], format!("npm ci will replace node_modules: {tracked}"));
    assert_eq!(std::fs::read_to_string(app.join("node_modules/pad-local/index.js")).unwrap(), "module.exports = 1;\n");
}

// A dependency added to package.json but not to the lockfile makes the frozen install fail; QaReN reports
// it as a dependency failure and never rewrites the lockfile.
#[test]
fn npm_frozen_install_refuses_a_dependency_missing_from_the_lockfile_and_keeps_the_lockfile() {
    let repo = npm_repo();
    let lock = repo.join("test-app/package-lock.json");
    let before = std::fs::read(&lock).unwrap();
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let mut mock = MockRunner::new();
    script_npm_until_install(&mut mock, &repo);
    script_npm_ci(
        &mut mock,
        "npm error code EUSAGE\nnpm error\nnpm error `npm ci` can only install packages when your package.json and package-lock.json or npm-shrinkwrap.json are in sync. Please update your lock file with `npm install` before continuing.\nnpm error\nnpm error Missing: left-pad@1.3.0 from lock file\n",
        1,
    );
    let args = prepare_args(&scenario, false, None);
    let receipt = prepare(&mut mock, &args);
    let failure = receipt.failure.clone().unwrap();
    assert_eq!(receipt.result, ReceiptResult::Failed);
    assert_eq!(failure.code, FailureCode::DepsInstallFailed, "{failure:?}");
    assert_eq!(failure.phase, "deps");
    assert!(failure.next_action.contains("the lockfile must match package.json"), "{failure:?}");
    let log = failure.log.as_ref().expect("the installer log is kept").file.to_string();
    assert!(std::fs::read_to_string(log).unwrap().contains("Missing: left-pad@1.3.0 from lock file"));
    let name = qaren::commands::prepare::install_lock_name(&repo.join("test-app")).unwrap();
    assert!(!args.lock_root.join(name).exists(), "the install lock is released once the installer group is gone");
    assert_eq!(std::fs::read(&lock).unwrap(), before);
    let install = mock.calls.iter().find(|c| c.label == "npm-install").unwrap();
    // The gate shell execs the installer after its own name, so the group is the installer's.
    assert_eq!(install.args[4..], ["qaren", "npm", "ci"]);
    assert!(!mock.calls.iter().any(|c| c.rendered().contains("pnpm")));
    assert_eq!(mock.remaining(), 0);
}

// Plants another run's claim on this app's install lock under the host lock root.
fn hold_install_lock(repo: &std::path::Path, lock_root: &std::path::Path, group: Option<i32>) -> std::path::PathBuf {
    std::fs::create_dir_all(lock_root).unwrap();
    let holder = qaren::buildplan::LockHolder {
        holder: "deps-install-gone-run".into(),
        run_id: "gone-run".into(),
        identity: Some(common::identity(4100, LSTART)),
        at: "2026-08-12T16:01:00Z".into(),
        home: None,
        // A QaReN home with no run record left: nothing can clean the holder up any more.
        qaren_home: Some(repo.join("gone-home")),
        group,
    };
    let name = qaren::commands::prepare::install_lock_name(&repo.join("test-app")).unwrap();
    let mut setup = qaren::exec::MockRunner::new();
    assert!(matches!(
        qaren::buildplan::claim_lock(&mut setup, lock_root, &name, &holder, qaren::buildplan::LockPolicy::Strict),
        qaren::buildplan::LockOutcome::Claimed { .. }
    ));
    lock_root.join(name)
}

// A dead holder does not prove its installer stopped: while the recorded installer group still runs, the lock is
// unproven ownership, and no second install starts.
#[test]
fn a_dead_npm_install_holder_whose_installer_group_still_runs_refuses_without_a_second_install() {
    let repo = npm_repo();
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let args = prepare_args(&scenario, false, None);
    let lock = hold_install_lock(&repo, &args.lock_root, Some(4242));
    let mut mock = MockRunner::new();
    script_npm_until_install(&mut mock, &repo);
    mock.expect_run("ps", CmdOutput::success(""));
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n4300 4242 S\n"));
    let receipt = prepare(&mut mock, &args);
    let failure = receipt.failure.clone().unwrap();
    assert_eq!((failure.phase.as_str(), failure.code), ("deps", FailureCode::OwnershipUnproven), "{failure:?}");
    assert!(failure.code.is_refusal(), "exit 4");
    assert!(!mock.calls.iter().any(|c| c.label == "npm-install"));
    assert!(lock.is_dir(), "the dead run's lock stays while its installer group runs");
}

// The same dead holder with no recorded installer group may have died after starting one: also unproven.
#[test]
fn a_dead_npm_install_holder_with_no_recorded_installer_group_refuses_as_unproven() {
    let repo = npm_repo();
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let args = prepare_args(&scenario, false, None);
    let lock = hold_install_lock(&repo, &args.lock_root, None);
    let mut mock = MockRunner::new();
    script_npm_until_install(&mut mock, &repo);
    mock.expect_run("ps", CmdOutput::success(""));
    let receipt = prepare(&mut mock, &args);
    let failure = receipt.failure.clone().unwrap();
    assert_eq!((failure.phase.as_str(), failure.code), ("deps", FailureCode::OwnershipUnproven), "{failure:?}");
    assert!(!mock.calls.iter().any(|c| c.label == "npm-install"));
    assert!(lock.is_dir());
}

// Once the dead holder's installer group is proven gone, its lock is taken over and this run installs.
#[test]
fn a_dead_npm_install_holder_whose_installer_group_is_gone_is_taken_over() {
    let repo = npm_repo();
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let args = prepare_args(&scenario, false, None);
    let lock = hold_install_lock(&repo, &args.lock_root, Some(4242));
    let mut mock = MockRunner::new();
    script_npm_until_install(&mut mock, &repo);
    mock.expect_run("ps", CmdOutput::success(""));
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
    script_npm_ci(&mut mock, "npm error Missing: left-pad@1.3.0 from lock file\n", 1);
    let receipt = prepare(&mut mock, &args);
    let failure = receipt.failure.clone().unwrap();
    assert_eq!(failure.code, FailureCode::DepsInstallFailed, "{failure:?}");
    assert!(mock.calls.iter().any(|c| c.label == "npm-install"));
    assert!(receipt.outcomes["deps_install_lock"].contains("gone-run"), "{:?}", receipt.outcomes);
    assert!(!lock.exists(), "this run's own claim is released after its installer group is gone");
    assert_eq!(mock.remaining(), 0);
}

// An installer whose group cannot be proven gone keeps the lock and its record for qaren cleanup.
#[test]
fn an_npm_installer_whose_group_is_not_proven_gone_keeps_the_install_lock_for_cleanup() {
    let repo = npm_repo();
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let args = prepare_args(&scenario, false, None);
    let mut mock = MockRunner::new();
    script_npm_until_install(&mut mock, &repo);
    script_npm_script_policy(&mut mock, "false");
    mock.expect_spawn_piped_logging("npm ci", 5000, "", 1);
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 16:00:00 2026"));
    mock.expect_run("ps", CmdOutput::success("qaren-build"));
    mock.expect_run("ps -A", CmdOutput::failed(1, "inventory unavailable"));
    let receipt = prepare(&mut mock, &args);
    let failure = receipt.failure.clone().unwrap();
    assert_eq!((failure.phase.as_str(), failure.code), ("deps", FailureCode::DepsInstallFailed), "{failure:?}");
    assert!(failure.next_action.to_string().contains("qaren cleanup"), "{failure:?}");
    assert_eq!(receipt.outcomes["deps_install_lock"], "retained: the installer group is not proven gone");
    let record = RunRecord::load(&repo, &receipt.run_id).unwrap();
    assert!(record.resources.build_process().is_some());
    assert!(record.resources.build_lock.unwrap().lock_dir.is_dir());
}

// What a command that needs a private terminal reports on a computer that has none left.
const NO_TERMINAL: &str = "cannot give the command a private terminal (No space left on device (os error 28)); pnpm is not the cause: end unused terminal sessions or other runs on this computer, then re-run";

// Intent: a computer that has no private terminal left is not blamed on the app's dependencies, and no run record
// holds a code that QaReN 2.6.0 cannot read. So a run that cannot get one refuses before its record exists.
#[test]
fn an_npm_run_on_a_computer_without_a_private_terminal_refuses_before_its_run_record() {
    let repo = npm_repo();
    let args = prepare_args(&write_scenario(&repo, &ios_scenario_yaml(8791)), false, None);
    let mut mock = MockRunner::new();
    mock.no_terminal = Some(NO_TERMINAL.into());
    script_validation(&mut mock, &repo, NPM_IOS_TOOLS);
    let receipt = prepare(&mut mock, &args);
    let failure = receipt.failure.clone().unwrap();
    assert_eq!(receipt.result, ReceiptResult::Refused);
    assert_eq!((failure.phase.as_str(), failure.code), ("prereqs", FailureCode::PrivateTerminalUnavailable), "{failure:?}");
    assert!(failure.detail.contains("No space left on device"), "{failure:?}");
    assert!(receipt.next_action.contains("end unused terminal sessions"), "{}", receipt.next_action);
    assert!(!format!("{failure:?}").contains("pnpm"), "{failure:?}");
    assert!(!RunRecord::run_dir(&args.runs_root, &receipt.run_id).exists(), "nothing is recorded");
    assert!(!args.lock_root.exists());
    assert_eq!(mock.remaining(), 0);
}

// Intent: the same, for a terminal lost between that first look and the install. npm ci never starts, so the refusal
// names the spawn's own error, and node_modules and the lock are as they were. The saved record holds a code that
// QaReN 2.6.0 knows, so its cleanup can still settle the run.
#[test]
fn an_npm_install_that_loses_its_private_terminal_saves_a_refusal_released_versions_read() {
    let repo = npm_repo();
    let kept = repo.join("test-app/node_modules/kept/index.js");
    std::fs::create_dir_all(kept.parent().unwrap()).unwrap();
    std::fs::write(&kept, "installed by hand").unwrap();
    let args = prepare_args(&write_scenario(&repo, &ios_scenario_yaml(8791)), false, None);
    let mut mock = MockRunner::new();
    script_npm_until_install(&mut mock, &repo);
    script_npm_script_policy(&mut mock, "false");
    mock.expect_spawn_failure("npm ci", NO_TERMINAL);
    let receipt = prepare(&mut mock, &args);
    let failure = receipt.failure.clone().unwrap();
    assert_eq!(receipt.result, ReceiptResult::Refused);
    assert_eq!((failure.phase.as_str(), failure.code), ("deps", FailureCode::HostUnderPressure), "{failure:?}");
    assert_eq!(failure.subreason.as_deref(), Some("no-private-terminal"));
    assert!(failure.detail.contains("No space left on device"), "{failure:?}");
    assert!(receipt.next_action.contains("end unused terminal sessions"), "{}", receipt.next_action);
    assert!(!format!("{failure:?}").contains("pnpm"), "{failure:?}");
    assert_eq!(receipt.outcomes["npm_install_outcome"], "npm ci did not start; node_modules is as it was");
    assert_eq!(std::fs::read_to_string(&kept).unwrap(), "installed by hand");
    let name = qaren::commands::prepare::install_lock_name(&repo.join("test-app")).unwrap();
    assert!(!args.lock_root.join(name).exists(), "the claim is released");
    assert_eq!(mock.remaining(), 0);
    let saved: serde_json::Value =
        serde_json::from_slice(&std::fs::read(RunRecord::path(&repo, &receipt.run_id)).unwrap()).unwrap();
    assert_eq!(saved["failure"]["code"], "HOST_UNDER_PRESSURE");
}

// Intent: any other reason npm could not be started is not blamed on the terminal.
#[test]
fn an_npm_install_that_cannot_start_for_another_reason_keeps_that_reason() {
    let repo = npm_repo();
    let args = prepare_args(&write_scenario(&repo, &ios_scenario_yaml(8791)), false, None);
    let mut mock = MockRunner::new();
    script_npm_until_install(&mut mock, &repo);
    script_npm_script_policy(&mut mock, "false");
    mock.expect_spawn_failure("npm ci", "Resource temporarily unavailable (os error 35)");
    let receipt = prepare(&mut mock, &args);
    let failure = receipt.failure.clone().unwrap();
    assert_eq!((failure.phase.as_str(), failure.code), ("deps", FailureCode::DepsInstallFailed), "{failure:?}");
    assert!(failure.detail.contains("Resource temporarily unavailable"), "{failure:?}");
    assert!(failure.next_action.contains("npm ci did not start"), "{failure:?}");
    assert_eq!(mock.remaining(), 0);
}

// Intent: an installer that a signal ended, such as by the system when memory runs out, did not fail by itself, so
// the app's lockfile is not blamed. Exit -1 is how a command that a signal ended reads.
#[test]
fn an_npm_install_ended_by_a_signal_is_unfinished_and_one_that_exits_non_zero_failed() {
    for (exit, outcome, next) in [
        (-1, "npm ci did not finish; node_modules may be partly replaced", "the installer did not finish cleanly; run qaren cleanup"),
        (1, "npm ci failed; node_modules may be partly replaced", "read npm's own error in npm-install.log"),
    ] {
        let repo = npm_repo();
        let args = prepare_args(&write_scenario(&repo, &ios_scenario_yaml(8791)), false, None);
        let mut mock = MockRunner::new();
        script_npm_until_install(&mut mock, &repo);
        script_npm_ci(&mut mock, "", exit);
        let receipt = prepare(&mut mock, &args);
        let failure = receipt.failure.clone().unwrap();
        assert_eq!((failure.phase.as_str(), failure.code), ("deps", FailureCode::DepsInstallFailed), "{exit}: {failure:?}");
        assert_eq!(receipt.outcomes["npm_install_outcome"], outcome, "{exit}");
        assert!(failure.next_action.starts_with(next), "{exit}: {failure:?}");
        assert_eq!(mock.remaining(), 0, "{exit}");
    }
}

// Intent: a registry that cannot be reached, a wrong checksum and a failing package script are not blamed on the
// lockfile. The person is sent to npm's own error first. The outputs are npm 11's, a failing script's also with the
// output of an npm of its own, which must not pass for this install's code.
#[test]
fn a_failed_npm_install_blames_the_lockfile_only_when_npms_own_code_does() {
    let nested = "npm error code EUSAGE\nnpm error The `npm ci` command can only install with an existing package-lock.json\n";
    let script = "npm error code 1\nnpm error path /app/node_modules/native-addon\nnpm error command failed\nnpm error command sh -c npm ci --prefix tools\n";
    for (case, log, lockfile_named) in [
        ("unreachable registry", "npm error code ENOTFOUND\nnpm error syscall getaddrinfo\nnpm error errno ENOTFOUND\n".to_string(), false),
        ("wrong checksum", "npm warn tarball tarball data for left-pad@1.3.0 seems to be corrupted. Trying again.\nnpm error code EINTEGRITY\n".to_string(), false),
        ("failing script", format!("{script}npm error npm error code EUSAGE\n"), false),
        ("failing foreground script", format!("{nested}{script}"), false),
        ("lockfile, npm 11", nested.to_string(), true),
        ("lockfile, older npm", nested.replace("npm error", "npm ERR!"), true),
    ] {
        let repo = npm_repo();
        let args = prepare_args(&write_scenario(&repo, &ios_scenario_yaml(8791)), false, None);
        let mut mock = MockRunner::new();
        script_npm_until_install(&mut mock, &repo);
        script_npm_ci(&mut mock, &log, 1);
        let failure = prepare(&mut mock, &args).failure.unwrap();
        assert_eq!((failure.phase.as_str(), failure.code), ("deps", FailureCode::DepsInstallFailed), "{case}: {failure:?}");
        assert!(failure.detail.contains("npm-install.log"), "{case}: {failure:?}");
        let first = if lockfile_named { "fix the dependency install in the app (the lockfile must match" } else { "read npm's own error in npm-install.log" };
        assert!(failure.next_action.starts_with(first), "{case}: {failure:?}");
        assert_eq!(failure.next_action.contains("one possible cause"), !lockfile_named, "{case}: {failure:?}");
    }
}

// Two runs started in the same second get the same run id; in two QaReN homes they share one checkout's install
// lock. The first keeps the lock while its installer is not proven gone; the second refuses, and cleaning up the
// second run's record must leave the first run's claim in place.
#[test]
fn a_run_with_the_same_id_in_another_home_never_releases_the_install_lock_the_first_run_holds() {
    let repo = npm_repo();
    let homes = [repo.join("home-a"), repo.join("home-b")];
    for home in &homes {
        std::fs::create_dir_all(home).unwrap();
    }
    let first_args = prepare_args(&write_scenario(&homes[0], &ios_scenario_yaml(8791)), false, None);
    let mut second_args = prepare_args(&write_scenario(&homes[1], &ios_scenario_yaml(8791)), false, None);
    second_args.lock_root = first_args.lock_root.clone();

    let mut mock = MockRunner::new();
    script_npm_until_install(&mut mock, &repo);
    script_npm_script_policy(&mut mock, "false");
    mock.expect_spawn_piped_logging("npm ci", 5000, "", 1);
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 16:00:00 2026"));
    mock.expect_run("ps", CmdOutput::success("qaren-build"));
    mock.expect_run("ps -A", CmdOutput::failed(1, "inventory unavailable"));
    let first = prepare(&mut mock, &first_args);
    assert_eq!(first.outcomes["deps_install_lock"], "retained: the installer group is not proven gone");
    let lock_dir = RunRecord::load(&homes[0], &first.run_id).unwrap().resources.build_lock.unwrap().lock_dir;
    let held = qaren::buildplan::read_holder(&lock_dir).unwrap();

    let mut mock = MockRunner::new();
    script_npm_until_install(&mut mock, &repo);
    // The first run's qaren process is this one, alive with the start time it recorded.
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 15:59:00 2026\n"));
    mock.expect_run("ps", CmdOutput::success("qaren prepare\n"));
    let second = prepare(&mut mock, &second_args);
    assert_eq!(second.run_id, first.run_id);
    let failure = second.failure.clone().unwrap();
    assert_eq!(failure.code, FailureCode::BuildContended, "{failure:?}");
    assert!(!mock.calls.iter().any(|c| c.label == "npm-install"));
    assert_eq!(mock.remaining(), 0);

    let mut mock = MockRunner::new();
    mock.expect_run("ps", CmdOutput::success(""));
    let cleaned = qaren::commands::cleanup::cleanup(&mut mock, &homes[1], &second.run_id);
    assert!(lock_dir.is_dir(), "{:?}", cleaned.cleanup);
    assert_eq!(qaren::buildplan::read_holder(&lock_dir).unwrap().holder, held.holder);
}

// npm reads the settings an install would use from every configuration it finds, including a parent workspace's.
// When that read fails, or answers what npm never answers, npm cannot set up an install here: no npm ci starts and
// node_modules is left alone.
#[test]
fn an_npm_app_whose_settings_npm_cannot_read_starts_no_install() {
    for (config, platform) in [
        (CmdOutput::failed(1, "npm error code ENOWORKSPACES"), None),
        (CmdOutput::success("ignore-scripts=false\nos=null\ncpu=null\nlibc=null\ndry-run=false\npackage-lock-only=false\n"), Some(CmdOutput::failed(1, ""))),
        (CmdOutput::success("ignore-scripts=maybe\nos=linux\ncpu=arm64\nlibc=musl\ndry-run=false\npackage-lock-only=false\n"), None),
    ] {
        let repo = npm_repo();
        let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
        let args = prepare_args(&scenario, false, None);
        let mut mock = MockRunner::new();
        script_npm_until_install(&mut mock, &repo);
        mock.expect_run("npm config get ignore-scripts os cpu libc", config);
        if let Some(platform) = platform {
            mock.expect_run("process.platform", platform);
        }
        let receipt = prepare(&mut mock, &args);
        let failure = receipt.failure.clone().unwrap();
        assert_eq!((failure.phase.as_str(), failure.code), ("deps", FailureCode::DepsInstallFailed), "{failure:?}");
        assert!(failure.detail.to_string().contains("npm ci was not started"), "{failure:?}");
        assert!(!failure.detail.to_string().contains("ENOWORKSPACES"), "npm's own output is not shown");
        assert!(!mock.calls.iter().any(|c| c.label == "npm-install"));
        let name = qaren::commands::prepare::install_lock_name(&repo.join("test-app")).unwrap();
        assert!(!args.lock_root.join(name).exists(), "the claim is released");
        assert_eq!(mock.remaining(), 0);
    }
}

// Intent: an npm app whose npm would not install refuses before anything is recorded, so an earlier QaReN can still
// read and clean up every run record. With npm's dry-run or package-lock-only setting on, npm ci exits 0 having left
// the old tree in place or having cleared node_modules without filling it. Validation asks npm for both modes privately
// and refuses with a new code only there: no run record, install lock or tree change follows. A mode turned on after
// validation fails the install with DEPS_INSTALL_FAILED, a code every released QaReN reads from a run record.
#[test]
fn an_npm_app_whose_npm_would_not_install_refuses_and_leaves_its_tree_alone() {
    let runs = |repo: &std::path::Path| {
        std::fs::read_dir(repo)
            .unwrap()
            .filter_map(|e| e.ok().map(|e| e.path()))
            .filter(|p| p.join("run.json").is_file())
            .collect::<Vec<_>>()
    };
    for (key, variable, modes, config) in [
        ("dry-run", "npm_config_dry_run", "dry-run=true\npackage-lock-only=false\n", "ignore-scripts=false\nos=null\ncpu=null\nlibc=null\ndry-run=true\npackage-lock-only=false\n"),
        ("package-lock-only", "npm_config_package_lock_only", "dry-run=false\npackage-lock-only=true\n", "ignore-scripts=false\nos=null\ncpu=null\nlibc=null\ndry-run=false\npackage-lock-only=true\n"),
    ] {
        for later in [false, true] {
            let case = format!("{key} later={later}");
            let repo = npm_repo();
            let tree = repo.join("test-app/node_modules");
            std::fs::create_dir_all(tree.join("left-pad")).unwrap();
            std::fs::write(tree.join("left-pad/package.json"), "{\"name\":\"left-pad\",\"version\":\"1.3.0\"}").unwrap();
            let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
            let args = prepare_args(&scenario, false, None);
            let mut mock = MockRunner::new();
            if later {
                script_npm_until_install(&mut mock, &repo);
                mock.expect_run("npm config get ignore-scripts os cpu libc dry-run package-lock-only", CmdOutput::success(config));
                mock.expect_run("process.platform", CmdOutput::success("darwin arm64\n"));
            } else {
                mock.expect_run("git", CmdOutput::success(&format!("{}\n", repo.display())));
                mock.expect_run("git", CmdOutput::success(&format!("{}\n", "b".repeat(40))));
                mock.expect_run("git", CmdOutput::success(""));
                script_npm_modes(&mut mock, modes);
            }
            let receipt = prepare(&mut mock, &args);
            let failure = receipt.failure.clone().unwrap();
            assert!(failure.detail.to_string().contains(&format!("npm's {key} setting is on")), "{case}: {failure:?}");
            assert!(failure.next_action.to_string().contains(variable), "{case}: the next step hides the variable: {failure:?}");
            assert!(!mock.calls.iter().any(|c| c.label == "npm-install"), "{case}");
            assert!(!receipt.outcomes.contains_key("npm_install"), "{case}: {:?}", receipt.outcomes);
            if later {
                assert_eq!((failure.phase.as_str(), failure.code), ("deps", FailureCode::DepsInstallFailed), "{case}: {failure:?}");
                let record = RunRecord::load(&repo, &receipt.run_id).unwrap();
                assert_eq!(record.phase, Phase::Failed, "{case}");
            } else {
                assert_eq!((failure.phase.as_str(), failure.code), ("validate", FailureCode::PackageManagerUnsupported), "{case}: {failure:?}");
                assert_eq!(receipt.result, ReceiptResult::Refused, "{case}");
                assert_eq!(runs(&repo), Vec::<std::path::PathBuf>::new(), "{case}: no run is recorded");
                assert!(!args.lock_root.exists() || std::fs::read_dir(&args.lock_root).unwrap().next().is_none(), "{case}: no lock is taken");
                let modes_read = mock.calls.iter().find(|c| c.rendered().contains("npm config get dry-run package-lock-only")).unwrap();
                assert_eq!(modes_read.label, "npm-config", "{case}");
            }
            assert_eq!(
                std::fs::read_to_string(tree.join("left-pad/package.json")).unwrap(),
                "{\"name\":\"left-pad\",\"version\":\"1.3.0\"}",
                "{case}"
            );
            assert!(!tree.join(".qaren-npm-inputs").exists(), "{case}: no install is recorded");
            let name = qaren::commands::prepare::install_lock_name(&repo.join("test-app")).unwrap();
            assert!(!args.lock_root.join(name).exists(), "{case}: the claim is released");
            assert_eq!(mock.remaining(), 0, "{case}");
        }
    }
}

// A run stopped after its installer spawned but before the installer's group was saved leaves no pending build
// behind: the installer never received its start line, cleanup of the dead run releases the install lock, and the
// next run installs once.
#[test]
fn an_npm_run_stopped_before_its_installer_group_is_saved_is_cleaned_up_and_installs_once_on_retry() {
    use std::sync::{Arc, Mutex};
    let repo = npm_repo();
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let args = prepare_args(&scenario, false, None);
    let name = qaren::commands::prepare::install_lock_name(&repo.join("test-app")).unwrap();
    let lock_dir = args.lock_root.join(&name);
    // What a run stopped at the installer's first identity read leaves on disk: its record and the lock's holder.
    let stopped: Arc<Mutex<Option<(std::path::PathBuf, Vec<u8>, Vec<u8>)>>> = Arc::default();
    let mut mock = MockRunner::new();
    script_npm_until_install(&mut mock, &repo);
    script_npm_ci(&mut mock, "npm error Missing: left-pad@1.3.0 from lock file\n", 1);
    {
        let (stopped, root, holder) = (stopped.clone(), repo.to_path_buf(), lock_dir.join("holder.json"));
        mock.observe = Some(Box::new(move |spec| {
            let mut stopped = stopped.lock().unwrap();
            if stopped.is_some() || !spec.rendered().contains("-p 5000") {
                return;
            }
            let record = std::fs::read_dir(&root)
                .unwrap()
                .filter_map(|e| e.ok().map(|e| e.path().join("run.json")))
                .find(|p| p.is_file())
                .unwrap();
            *stopped = Some((record.clone(), std::fs::read(&record).unwrap(), std::fs::read(&holder).unwrap()));
        }));
    }
    let first = prepare(&mut mock, &args);
    assert_eq!(first.failure.unwrap().code, FailureCode::DepsInstallFailed);
    let (record_path, record, holder) = stopped.lock().unwrap().take().expect("the installer's identity was read");
    std::fs::write(&record_path, &record).unwrap();
    std::fs::create_dir_all(&lock_dir).unwrap();
    std::fs::write(lock_dir.join("holder.json"), &holder).unwrap();
    let saved = RunRecord::load(&repo, &first.run_id).unwrap();
    assert!(saved.resources.build_lock.is_some());
    assert!(saved.resources.build_process().is_none(), "{:?}", saved.resources.build_process());

    let mut dead = MockRunner::new();
    dead.expect_run("lstart=", CmdOutput::success(""));
    let cleaned = qaren::commands::cleanup::cleanup(&mut dead, &repo, &first.run_id);
    assert_eq!(cleaned.cleanup["build_lock"], "removed", "{:?}", cleaned.cleanup);
    assert!(!lock_dir.exists());
    assert_eq!(dead.remaining(), 0);

    let mut retry = MockRunner::new();
    // A later start is a new run.
    qaren::exec::Runner::sleep(&mut retry, std::time::Duration::from_secs(5));
    script_npm_until_install(&mut retry, &repo);
    script_npm_ci(&mut retry, "npm error Missing: left-pad@1.3.0 from lock file\n", 1);
    let second = prepare(&mut retry, &args);
    assert_eq!(second.failure.unwrap().code, FailureCode::DepsInstallFailed);
    assert_eq!(retry.calls.iter().filter(|c| c.label == "npm-install").count(), 1);
    assert!(!lock_dir.exists());
    assert_eq!(retry.remaining(), 0);
}

// Cancelled while the installer still waits for its start line: npm never ran, so node_modules is reported
// untouched, and the lock is released only because the waiting group is proven gone.
#[test]
fn an_npm_install_cancelled_before_it_may_start_reports_an_untouched_tree_and_releases_the_lock() {
    let repo = npm_repo();
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let args = prepare_args(&scenario, false, None);
    let mut mock = MockRunner::new();
    script_npm_until_install(&mut mock, &repo);
    script_npm_script_policy(&mut mock, "false");
    mock.expect_spawn_piped("npm ci", 5000, "", None);
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 16:00:00 2026"));
    mock.expect_run("ps", CmdOutput::success("qaren-build"));
    mock.cancel_after = Some(("-p 5000".into(), "received SIGTERM".into()));
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
    let receipt = prepare(&mut mock, &args);
    let failure = receipt.failure.clone().unwrap();
    assert_eq!((failure.phase.as_str(), failure.code), ("deps", FailureCode::RunCancelled), "{failure:?}");
    let name = qaren::commands::prepare::install_lock_name(&repo.join("test-app")).unwrap();
    assert!(!args.lock_root.join(name).exists());
    assert_eq!(*mock.piped_stdin[0].lock().unwrap(), b"");
    assert_eq!(receipt.outcomes["npm_install_outcome"], "npm ci did not start; node_modules is as it was");
}

// A run cancelled while its installer is running stops that installer: the start gate opened once, the group is
// stopped, and the lock is released only once the group is proven gone; otherwise it stays for qaren cleanup.
#[test]
fn a_run_cancelled_while_its_installer_runs_stops_the_group_and_releases_the_lock_only_once_it_is_gone() {
    for proven in [true, false] {
        let repo = npm_repo();
        let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
        let args = prepare_args(&scenario, false, None);
        let mut mock = MockRunner::new();
        script_npm_until_install(&mut mock, &repo);
        script_npm_script_policy(&mut mock, "false");
        mock.expect_spawn_piped("npm ci", 5000, "", None);
        mock.expect_run("ps", CmdOutput::success(LSTART));
        mock.expect_run("ps", CmdOutput::success("qaren-build"));
        // Teardown of the live installer: inventory, TERM, KILL, then the group's absence or an unknown inventory.
        mock.expect_run("ps -A", CmdOutput::success("1 1 S\n5000 5000 S\n"));
        mock.expect_run("ps -p 5000 -o lstart=", CmdOutput::success(LSTART));
        mock.expect_run("ps -p 5000 -o stat=", CmdOutput::success("S"));
        mock.expect_run("lstart=", CmdOutput::success(LSTART));
        mock.expect_run("stat=", CmdOutput::success("S"));
        mock.expect_run("/bin/kill -TERM -- -5000", CmdOutput::success(""));
        mock.expect_run("lstart=", CmdOutput::success(LSTART));
        mock.expect_run("stat=", CmdOutput::success("S"));
        mock.expect_run("/bin/kill -KILL -- -5000", CmdOutput::success(""));
        if proven {
            mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
        } else {
            mock.expect_run("ps -A", CmdOutput::failed(1, "inventory unavailable"));
        }
        let start = qaren::exec::Runner::now_epoch_ms(&mock);
        mock.cancel_at_ms = Some((start + 30_000, "received SIGTERM".into()));
        let receipt = prepare(&mut mock, &args);
        let failure = receipt.failure.clone().unwrap();
        assert_eq!((failure.phase.as_str(), failure.code), ("deps", FailureCode::RunCancelled), "proven={proven} {failure:?}");
        assert_eq!(*mock.piped_stdin[0].lock().unwrap(), b"start\n", "proven={proven}");
        let signals: Vec<String> = mock.calls.iter().map(|c| c.rendered()).filter(|c| c.contains("/bin/kill")).collect();
        assert_eq!(signals, ["/bin/kill -TERM -- -5000", "/bin/kill -KILL -- -5000"], "proven={proven}");
        assert_eq!(mock.remaining(), 0, "proven={proven}");
        assert_eq!(
            receipt.outcomes["npm_install_outcome"],
            "npm ci did not finish; node_modules may be partly replaced",
            "proven={proven}"
        );
        let name = qaren::commands::prepare::install_lock_name(&repo.join("test-app")).unwrap();
        let record = RunRecord::load(&repo, &receipt.run_id).unwrap();
        if proven {
            assert!(!args.lock_root.join(&name).exists());
            assert!(record.resources.build_lock.is_none());
        } else {
            assert!(args.lock_root.join(&name).is_dir());
            assert!(record.resources.build_process().is_some());
            // Each claim carries its own random part after the run id, so a run with the same id in another
            // QaReN home holds a different claim, and cleaning one never releases the other.
            let lock = record.resources.build_lock.clone().unwrap();
            let token = lock.holder.strip_prefix(&format!("deps-install-{}-", receipt.run_id)).unwrap();
            assert!(token.len() == 12 && token.bytes().all(|b| b.is_ascii_hexdigit()), "{}", lock.holder);
            assert_eq!(qaren::buildplan::read_holder(&lock.lock_dir).unwrap().holder, lock.holder);
        }
    }
}

fn script_pnpm_until_install(mock: &mut MockRunner, repo: &std::path::Path) {
    script_validation(mock, repo, IOS_TOOLS);
    mock.expect_run("lsof", free_port());
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 15:59:00 2026\n"));
    mock.expect_run("ps", CmdOutput::success("qaren prepare\n"));
}

// pnpm installs under the same checkout lock as npm, so an install another live run holds is never
// joined: it refuses before `pnpm install`, naming the holder, and leaves that run's lock alone.
#[test]
fn a_pnpm_install_refuses_while_another_live_run_holds_the_checkouts_install_lock() {
    let repo = common::temp_repo();
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let args = prepare_args(&scenario, false, None);
    let lock = hold_install_lock(&repo, &args.lock_root, None);
    let mut mock = MockRunner::new();
    script_pnpm_until_install(&mut mock, &repo);
    mock.expect_run("ps", CmdOutput::success(&format!("{LSTART}\n")));
    mock.expect_run("stat=", CmdOutput::success("S"));
    let receipt = prepare(&mut mock, &args);
    let failure = receipt.failure.clone().unwrap();
    assert_eq!((failure.phase.as_str(), failure.code), ("deps", FailureCode::BuildContended), "{failure:?}");
    assert!(failure.code.is_refusal());
    assert!(failure.detail.to_string().contains("gone-run"), "{}", failure.detail);
    assert!(!mock.calls.iter().any(|c| c.rendered().contains("pnpm install")));
    assert!(lock.is_dir(), "another run's lock is never touched");
    assert_eq!(qaren::buildplan::read_holder(&lock).unwrap().run_id, "gone-run");
    assert_eq!(mock.remaining(), 0);
}

// A dead holder that recorded no installer group may have left one writing, so pnpm refuses as unproven too.
#[test]
fn a_pnpm_install_refuses_as_unproven_while_a_dead_holder_may_still_be_installing() {
    let repo = common::temp_repo();
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let args = prepare_args(&scenario, false, None);
    let lock = hold_install_lock(&repo, &args.lock_root, None);
    let mut mock = MockRunner::new();
    script_pnpm_until_install(&mut mock, &repo);
    mock.expect_run("ps", CmdOutput::success(""));
    let receipt = prepare(&mut mock, &args);
    let failure = receipt.failure.clone().unwrap();
    assert_eq!((failure.phase.as_str(), failure.code), ("deps", FailureCode::OwnershipUnproven), "{failure:?}");
    assert!(!mock.calls.iter().any(|c| c.rendered().contains("pnpm install")));
    assert!(lock.is_dir());
    assert_eq!(mock.remaining(), 0);
}

// While `pnpm install` runs, the checkout's lock names this run, so an npm run that starts then refuses;
// afterwards the lock is gone and the record, command and phase are those of a pnpm run before the lock existed.
#[test]
fn a_pnpm_install_holds_the_checkouts_install_lock_only_while_it_runs() {
    let repo = common::temp_repo();
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let args = prepare_args(&scenario, false, None);
    let name = qaren::commands::prepare::install_lock_name(&repo.join("test-app")).unwrap();
    let lock_dir = args.lock_root.join(&name);
    let held = std::sync::Arc::new(std::sync::Mutex::new(None));
    let seen = held.clone();
    let mut mock = MockRunner::new();
    let watched = lock_dir.clone();
    let runs = repo.to_path_buf();
    mock.observe = Some(Box::new(move |spec| {
        if spec.label == "pnpm-install" {
            let holder = qaren::buildplan::read_holder(&watched).map(|h| (h.holder, h.run_id));
            let recorded = std::fs::read_dir(&runs)
                .unwrap()
                .filter_map(|e| RunRecord::load(&runs, &e.ok()?.file_name().to_string_lossy()).ok())
                .find_map(|r| r.resources.build_lock);
            *seen.lock().unwrap() = Some((holder, recorded));
        }
    }));
    script_pnpm_until_install(&mut mock, &repo);
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    mock.expect_run("expo run:ios --help", CmdOutput::success("--no-bundler\n--device [device]\n"));
    let receipt = prepare(&mut mock, &args);
    assert_eq!(mock.remaining(), 0);
    let (holder, recorded) = held.lock().unwrap().take().expect("pnpm install ran");
    let (holder, run_id) = holder.expect("the lock is held while pnpm installs");
    assert_eq!(run_id, receipt.run_id);
    let recorded = recorded.expect("the run records the lock before pnpm writes");
    assert_eq!((recorded.lock_dir, recorded.holder), (lock_dir.clone(), holder));
    assert!(!lock_dir.exists(), "released once pnpm finished");
    let record = RunRecord::load(&repo, &receipt.run_id).unwrap();
    assert!(record.resources.build_lock.is_none());
    let installs: Vec<String> = mock
        .calls
        .iter()
        .filter(|c| c.label == "pnpm-install")
        .map(|c| c.rendered())
        .collect();
    assert_eq!(installs, ["pnpm install --frozen-lockfile"]);
    assert!(!receipt.outcomes.contains_key("deps_install_lock"), "{:?}", receipt.outcomes);
}

// A run stopped while pnpm installs still releases the lock it holds, so the next run of the checkout starts.
#[test]
fn a_pnpm_run_cancelled_during_its_install_releases_the_checkouts_install_lock() {
    let repo = common::temp_repo();
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let args = prepare_args(&scenario, false, None);
    let mut mock = MockRunner::new();
    script_pnpm_until_install(&mut mock, &repo);
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    mock.cancel_after = Some(("pnpm install".into(), "received SIGTERM".into()));
    let receipt = prepare(&mut mock, &args);
    let failure = receipt.failure.clone().unwrap();
    assert_eq!((failure.phase.as_str(), failure.code), ("deps", FailureCode::RunCancelled), "{failure:?}");
    let name = qaren::commands::prepare::install_lock_name(&repo.join("test-app")).unwrap();
    assert!(!args.lock_root.join(name).exists());
    assert!(RunRecord::load(&repo, &receipt.run_id).unwrap().resources.build_lock.is_none());
}

// No pnpm install runs unheld. Without its own process identity no later run
// could prove a claim abandoned, so the run refuses as unproven ownership before pnpm fetches or installs, whether
// the lock is free, held by a live run or left by an unreadable one, and leaves any existing lock as it was.
#[test]
fn a_pnpm_run_without_its_process_identity_refuses_before_installing_and_leaves_the_lock_alone() {
    for existing in ["free", "live", "unreadable"] {
        let repo = common::temp_repo();
        let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
        let args = prepare_args(&scenario, false, None);
        let lock = match existing {
            "live" => Some(hold_install_lock(&repo, &args.lock_root, None)),
            "unreadable" => {
                let name = qaren::commands::prepare::install_lock_name(&repo.join("test-app")).unwrap();
                std::fs::create_dir_all(args.lock_root.join(&name)).unwrap();
                Some(args.lock_root.join(name))
            }
            _ => None,
        };
        let mut mock = MockRunner::new();
        script_pnpm_without_identity(&mut mock, &repo);
        let receipt = prepare(&mut mock, &args);
        let failure = receipt.failure.clone().unwrap();
        assert_eq!(
            (failure.phase.as_str(), failure.code),
            ("deps", FailureCode::OwnershipUnproven),
            "{existing} {failure:?}"
        );
        assert!(failure.detail.to_string().contains("process identity"), "{existing} {failure:?}");
        assert!(!mock.calls.iter().any(|c| c.label == "pnpm-install"), "{existing}");
        assert_eq!(mock.remaining(), 0, "{existing}");
        match lock {
            Some(lock) => assert!(lock.is_dir(), "{existing}"),
            None => assert!(!args.lock_root.exists() || std::fs::read_dir(&args.lock_root).unwrap().next().is_none()),
        }
        assert!(RunRecord::load(&repo, &receipt.run_id).unwrap().resources.build_lock.is_none(), "{existing}");
    }
}

fn script_pnpm_without_identity(mock: &mut MockRunner, repo: &std::path::Path) {
    script_validation(mock, repo, IOS_TOOLS);
    mock.expect_run("lsof", free_port());
    mock.expect_run("ps", CmdOutput::failed(1, "operation not permitted"));
    mock.expect_run("ps", CmdOutput::failed(1, "operation not permitted"));
}

// An installer past its limit is stopped and named by the install limit, not the build's.
#[test]
fn an_npm_install_past_its_limit_is_stopped_and_names_the_install_limit() {
    let repo = npm_repo();
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let args = prepare_args(&scenario, false, None);
    let mut mock = MockRunner::new();
    script_npm_until_install(&mut mock, &repo);
    script_npm_script_policy(&mut mock, "false");
    mock.expect_spawn_piped_exiting_after("npm ci", 5000, 0, 10_000_000);
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 16:00:00 2026"));
    mock.expect_run("ps", CmdOutput::success("qaren-build"));
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
    let receipt = prepare(&mut mock, &args);
    let failure = receipt.failure.clone().unwrap();
    assert_eq!((failure.phase.as_str(), failure.code), ("deps", FailureCode::DepsInstallFailed), "{failure:?}");
    assert!(failure.detail.to_string().contains("deadlines.install_deps_seconds"), "{failure:?}");
    let name = qaren::commands::prepare::install_lock_name(&repo.join("test-app")).unwrap();
    assert!(!args.lock_root.join(name).exists());
}

// Two QaReN runs never replace one app's node_modules at once, whatever QaReN home each uses: the lock lives
// under the host lock root, named by the checkout's canonical path, so a second spelling of the folder meets it.
#[test]
fn a_second_npm_install_of_the_same_app_refuses_while_another_live_run_holds_it() {
    let repo = npm_repo();
    let app = repo.join("test-app");
    let alias = repo.join("test-app-alias");
    std::os::unix::fs::symlink(&app, &alias).unwrap();
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let args = prepare_args(&scenario, false, None);
    let root = args.lock_root.clone();
    std::fs::create_dir_all(&root).unwrap();
    let holder = qaren::buildplan::LockHolder {
        holder: "deps-install-other-run".into(),
        run_id: "other-run".into(),
        identity: Some(common::identity(std::process::id() as i32, LSTART)),
        at: "2026-08-12T16:01:00Z".into(),
        home: None,
        qaren_home: None,
        group: None,
    };
    let name = qaren::commands::prepare::install_lock_name(&alias).unwrap();
    assert_eq!(name, qaren::commands::prepare::install_lock_name(&app).unwrap());
    let mut setup = qaren::exec::MockRunner::new();
    assert!(matches!(
        qaren::buildplan::claim_lock(
            &mut setup,
            &root,
            &name,
            &holder,
            qaren::buildplan::LockPolicy::Strict
        ),
        qaren::buildplan::LockOutcome::Claimed { .. }
    ));
    let mut mock = MockRunner::new();
    script_npm_until_install(&mut mock, &repo);
    mock.expect_run("ps", CmdOutput::success(&format!("{LSTART}\n")));
    mock.expect_run("stat=", CmdOutput::success("S"));
    let receipt = prepare(&mut mock, &args);
    let failure = receipt.failure.clone().unwrap();
    assert_eq!(failure.code, FailureCode::BuildContended, "{failure:?}");
    assert_eq!(failure.phase, "deps");
    assert!(failure.detail.to_string().contains("(other-run)"));
    assert!(!mock.calls.iter().any(|c| c.label == "npm-install"));
    assert!(root.join(&name).exists(), "the other run's lock stays");
}

// pnpm install as a stand-in shell that really starts through the production start gate. When it starts it copies
// the checkout's install lock holder and the run's record as they are at that moment; when asked, it leaves a
// detached child behind in its group, as a pnpm whose helper outlived it would.
fn gated_pnpm(mock: &mut MockRunner, repo: &std::path::Path, lock_dir: &std::path::Path, leave_child: bool) -> std::path::PathBuf {
    let seen = repo.join("seen-at-start");
    std::fs::create_dir_all(&seen).unwrap();
    let linger = if leave_child { "; (sleep 30 </dev/null >/dev/null 2>&1 &)" } else { "" };
    let script = format!("cat \"$1/holder.json\" > \"$3/holder.json\"; for f in \"$2\"/*/run.json; do cat \"$f\" > \"$3/run.json\"; done{linger}");
    mock.real_gated = Some((
        "pnpm-install".into(),
        ["/bin/sh", "-c", &script, "sh", &lock_dir.to_string_lossy(), &repo.to_string_lossy(), &seen.to_string_lossy()]
            .map(str::to_string)
            .to_vec(),
    ));
    seen
}

// pnpm's process group is in the run record and in the lock before pnpm starts,
// so any later cleanup or claim can prove the writer gone; once it is gone the lock is released, and pnpm's command
// line is unchanged.
#[test]
fn a_pnpm_install_records_its_group_before_pnpm_starts_and_releases_the_lock_once_it_is_gone() {
    let repo = common::temp_repo();
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let args = prepare_args(&scenario, false, None);
    let name = qaren::commands::prepare::install_lock_name(&repo.join("test-app")).unwrap();
    let lock_dir = args.lock_root.join(&name);
    let mut mock = MockRunner::new();
    let seen = gated_pnpm(&mut mock, &repo, &lock_dir, false);
    script_pnpm_until_install(&mut mock, &repo);
    mock.expect_run("expo run:ios --help", CmdOutput::success("--no-bundler\n--device [device]\n"));
    let receipt = prepare(&mut mock, &args);
    assert_eq!(mock.remaining(), 0, "{receipt:?}");
    let group = mock.gated_group.expect("pnpm install started through the gate");
    let holder: qaren::buildplan::LockHolder =
        serde_json::from_slice(&std::fs::read(seen.join("holder.json")).unwrap()).unwrap();
    assert_eq!((holder.run_id.as_str(), holder.group), (receipt.run_id.as_str(), Some(group)));
    let at_start: RunRecord = serde_json::from_slice(&std::fs::read(seen.join("run.json")).unwrap()).unwrap();
    assert!(
        matches!(at_start.resources.build_process(), Some(qaren::runrecord::BuildProcess::Running { pgid, .. }) if *pgid == group),
        "{:?}",
        at_start.resources.build_process()
    );
    let install = mock.calls.iter().find(|c| c.label == "pnpm-install").unwrap();
    assert_eq!((install.program.as_str(), install.args.as_slice()), ("pnpm", ["install", "--frozen-lockfile"].map(String::from).as_slice()));
    assert!(!lock_dir.exists(), "released once pnpm's group is gone");
    let record = RunRecord::load(&repo, &receipt.run_id).unwrap();
    assert!(record.resources.build_lock.is_none());
    assert!(record.resources.build_process().is_none());
}

// A pnpm group still present after pnpm returns, or one whose presence cannot be
// read, may still write node_modules. The run refuses as unproven ownership and keeps the lock and its record for
// qaren cleanup.
#[test]
fn a_pnpm_install_whose_group_is_not_proven_gone_keeps_the_install_lock_and_refuses() {
    for case in ["surviving", "unreadable"] {
        let repo = common::temp_repo();
        let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
        let args = prepare_args(&scenario, false, None);
        let name = qaren::commands::prepare::install_lock_name(&repo.join("test-app")).unwrap();
        let lock_dir = args.lock_root.join(&name);
        let mut mock = MockRunner::new();
        gated_pnpm(&mut mock, &repo, &lock_dir, case == "surviving");
        mock.gated_inventory_fails = case == "unreadable";
        script_pnpm_until_install(&mut mock, &repo);
        let receipt = prepare(&mut mock, &args);
        let group = mock.gated_group.expect(case);
        if case == "surviving" {
            unsafe { libc::kill(-group, libc::SIGKILL) };
        }
        let failure = receipt.failure.clone().expect(case);
        assert_eq!((failure.phase.as_str(), failure.code), ("deps", FailureCode::OwnershipUnproven), "{case} {failure:?}");
        assert!(failure.next_action.to_string().contains("qaren cleanup"), "{case} {failure:?}");
        let held = qaren::buildplan::read_holder(&lock_dir).expect("the lock is kept");
        assert_eq!((held.run_id.as_str(), held.group), (receipt.run_id.as_str(), Some(group)), "{case}");
        let record = RunRecord::load(&repo, &receipt.run_id).unwrap();
        assert!(record.resources.build_process().is_some(), "{case}");
        assert_eq!(record.resources.build_lock.map(|l| l.lock_dir), Some(lock_dir), "{case}");
        assert_eq!(mock.remaining(), 0, "{case}");
    }
}

// Intent: the tests' real npm children read none of the tester's own settings. Settings a tester's machine could
// hold, which would turn npm's install modes and scripts around, change its registry and cache and turn Corepack's
// network on, change no result of QaReN's real npm installs and settings reads.
#[test]
fn inherited_manager_settings_change_no_real_npm_install_result() {
    for test in [
        "an_npm_tree_qarens_own_install_wrote_is_reused_until_a_patch_changes_or_git_tracks_it",
        "an_npm_tree_installed_with_scripts_ignored_is_reinstalled_with_its_postinstall_once_scripts_are_allowed",
    ] {
        common::rerun_with_inherited_manager_settings(test);
    }
}

// A tree QaReN installed with the app's .npmrc ignoring scripts is reinstalled once that
// setting changes, so the app's own postinstall step really runs. Real npm reads the setting and installs.
#[test]
fn an_npm_tree_installed_with_scripts_ignored_is_reinstalled_with_its_postinstall_once_scripts_are_allowed() {
    let Some(repo) = local_npm_repo() else { return };
    let app = repo.join("test-app");
    let mut package: serde_json::Value = serde_json::from_slice(&std::fs::read(app.join("package.json")).unwrap()).unwrap();
    package["scripts"] = serde_json::json!({ "postinstall": "node -e \"require('fs').writeFileSync('postinstall-ran', 'yes')\"" });
    std::fs::write(app.join("package.json"), serde_json::to_vec_pretty(&package).unwrap()).unwrap();
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    let check = |installs: bool| {
        let mut mock = MockRunner::new();
        mock.real_piped = Some((
            "npm-install".into(),
            qaren::exec::RealRunner::with_log_executable(env!("CARGO_BIN_EXE_qaren").into()),
        ));
        mock.real_private = Some("npm-config".into());
        script_npm_until_install(&mut mock, &repo);
        mock.expect_run("process.platform", CmdOutput::success(&common::node_platform()));
        if installs {
            mock.expect_run("ps", CmdOutput::success("Wed Aug 12 16:00:00 2026"));
            mock.expect_run("ps", CmdOutput::success("qaren-build"));
            mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
        }
        // Asked before a matching tree is reused and before a new one is recorded.
        mock.expect_run("git ls-files", CmdOutput::success(""));
        let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));
        assert_eq!(receipt.failure.as_ref().map(|f| f.code), Some(FailureCode::IosBuildCapabilityUnavailable));
        assert_eq!(mock.remaining(), 0, "{receipt:?}");
        assert!(mock.calls.iter().any(|c| c.label == "npm-config"));
        let ran = mock.calls.iter().filter(|c| c.label == "npm-install").count();
        std::fs::remove_dir_all(RunRecord::run_dir(&repo, &receipt.run_id)).unwrap();
        (receipt, ran)
    };
    std::fs::write(app.join(".npmrc"), "ignore-scripts=true\n").unwrap();
    let (_, ran) = check(true);
    assert_eq!(ran, 1);
    assert!(!app.join("postinstall-ran").exists(), "npm ignored the app's scripts");
    let (_, ran) = check(false);
    assert_eq!(ran, 0, "the unchanged tree is reused");
    std::fs::write(app.join(".npmrc"), "ignore-scripts=false\n").unwrap();
    let (changed, ran) = check(true);
    assert_eq!(ran, 1, "{:?}", changed.outcomes);
    assert!(changed.outcomes["npm_install"].contains("npm's ignore-scripts, os, cpu or libc setting"), "{:?}", changed.outcomes);
    assert_eq!(std::fs::read_to_string(app.join("postinstall-ran")).unwrap(), "yes");
}

// ---- pnpm starts ----

const STOP_WORKER: &str = "QAREN_PNPM_STOP_WORKER";

// What a stopped start leaves: the exit code of the receipt's refusal and the next step QaReN writes for it.
const PNPM_STOPS: [(&str, &str, &str); 4] = [
    ("search_path_lost", "PNPM_LAUNCH_UNSUPPORTED", "pnpm 9 to 12"),
    ("start_file_missing", "PNPM_LAUNCH_UNSUPPORTED", "list expo as a dependency of the app or the workspace root, and remove the `modulesDir` setting"),
    ("start_file_unknown", "PNPM_LAUNCH_UNSUPPORTED", "pnpm 9 to 12"),
    ("node_pin_mixed", "PNPM_NODE_PIN_UNUSABLE", "official Node"),
];

// Output that must not stop a run as a refusal, each in the words a start prints and the way it then ends.
const NOT_STOPS: [(&str, &str); 7] = [
    ("the line with another exit code", "echo 'qaren-stop search_path_lost: made up' >&2; exit 1"),
    ("the exit code without a line", "exit 78"),
    ("the line, then a signal", "echo 'qaren-stop search_path_lost: made up' >&2; kill -9 $$"),
    ("a word QaReN does not print", "echo 'qaren-stop another_word: made up' >&2; exit 78"),
    ("a line that only holds the words", "echo 'note: qaren-stop search_path_lost: made up' >&2; exit 78"),
    ("a word without its cause", "echo 'qaren-stop search_path_lost:' >&2; exit 78"),
    ("a word inside a longer one", "echo 'qaren-stop search_path_lost_again: made up' >&2; exit 78"),
];

fn executable(path: &std::path::Path, text: &str) {
    use std::os::unix::fs::PermissionsExt;
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, text).unwrap();
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
}

// The folder first on the worker's PATH. Its `pnpm` runs `exec` the way pnpm does, with the app's bin folder first.
struct StandInPnpm {
    bin: std::path::PathBuf,
}

impl StandInPnpm {
    // Runs one test again in a process whose PATH holds the stand-in, with a listed registry variable set.
    fn worker(test: &str, run: fn(&StandInPnpm)) {
        if let Some(bin) = std::env::var_os(STOP_WORKER) {
            run(&StandInPnpm { bin: bin.into() });
            return;
        }
        let bin = common::temp_dir("qaren-stand-in-pnpm");
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", test, "--nocapture"])
            .env(STOP_WORKER, &*bin)
            .env("PATH", format!("{}:/usr/bin:/bin", bin.display()))
            .env("PRIVATE_REGISTRY_TOKEN", "synthetic-registry-value")
            .output()
            .unwrap();
        assert!(output.status.success(), "{}{}", String::from_utf8_lossy(&output.stdout), String::from_utf8_lossy(&output.stderr));
        assert!(String::from_utf8_lossy(&output.stdout).contains("1 passed"));
    }

    // `before` runs in pnpm itself after it built its own PATH, before it starts the command.
    fn write(&self, before: &str) {
        executable(
            &self.bin.join("pnpm"),
            &format!(
                "#!/bin/sh\necho \"value:$PRIVATE_REGISTRY_TOKEN\"; echo \"value:$PRIVATE_REGISTRY_TOKEN\" >&2\nwhile :; do case \"$1\" in --config.*) shift;; *) break;; esac; done\n[ \"$1\" = exec ] || exit 97\nshift\nPATH=\"$PWD/node_modules/.bin:$PATH\"; export PATH\n{before}\nexec \"$@\"\n"
            ),
        );
    }

    // An app and a pnpm that QaReN has to stop with `word`. Every program an app could start leaves `app-ran`.
    fn arrange(&self, word: &str, app: &std::path::Path) {
        let ran = format!("#!/bin/sh\necho ran >> '{}'\n", app.join("app-ran").display());
        executable(&app.join("node_modules/.bin/expo"), &ran);
        self.write(match word {
            "search_path_lost" => "unset QAREN_HOSTS",
            "node_pin_mixed" => {
                executable(&self.bin.join("pinned/node"), &ran);
                executable(&self.bin.join("pinned/git"), &ran);
                "PATH=\"${0%/*}/pinned:$PATH\"; export PATH"
            }
            _ => "",
        });
        if word == "start_file_unknown" {
            executable(&app.join("node_modules/.bin/node"), &ran);
        }
    }
}

// Every byte the run kept: its receipt and all files in its folder, without the app itself.
fn kept_by_run(runs_root: &std::path::Path, receipt: &qaren::receipt::Receipt) -> String {
    let mut written = serde_json::to_string(receipt).unwrap();
    let mut folders = vec![RunRecord::run_dir(runs_root, &receipt.run_id)];
    while let Some(folder) = folders.pop() {
        for entry in std::fs::read_dir(&folder).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                folders.push(path);
            } else {
                written.push_str(&String::from_utf8_lossy(&std::fs::read(&path).unwrap()));
            }
        }
    }
    written
}

// `expected` is the stop of the start, or None for a start that failed in its own way.
fn assert_start_ended(
    case: &str,
    receipt: &qaren::receipt::Receipt,
    runs_root: &std::path::Path,
    (log, withheld): (&str, bool),
    expected: Option<(&str, &str, &str)>,
) {
    let json: serde_json::Value = serde_json::from_str(&receipt.to_json()).unwrap();
    let failure = &json["failure"];
    let Some((word, code, next)) = expected else {
        assert_eq!(failure["code"], "BUILD_FAILED", "{case}: {json}");
        assert_eq!(json["result"], "failed", "{case}");
        assert!(failure["subreason"].is_null(), "{case}: {failure}");
        return;
    };
    assert_eq!(failure["code"], code, "{case}: {json}");
    assert_eq!(json["result"], "refused", "{case}");
    assert_eq!(failure["subreason"], word, "{case}");
    assert!(failure["next_action"].as_str().unwrap().contains(next), "{case}: {failure}");
    let kept = std::fs::read(RunRecord::run_dir(runs_root, &receipt.run_id).join("logs").join(log)).unwrap();
    let kept = String::from_utf8_lossy(&kept);
    let written = kept_by_run(runs_root, receipt);
    assert!(!written.contains("synthetic-registry-value"), "{case}: {written}");
    if withheld {
        assert_eq!(kept, "[private output withheld]\n", "{case}");
        assert!(!written.contains("qaren-stop"), "{case}: {written}");
    } else {
        assert!(kept.contains(&format!("qaren-stop {word}: ")), "{case}: {kept}");
    }
}

// Intent: an installed package's own command never runs in place of the computer's node or git, so a pnpm start that
// cannot promise it stops before the app runs. A prebuild that receives a listed registry variable keeps none of its
// output, and the run still names the reason: the word of that one start and its exit code, and never one alone.
#[test]
fn a_withheld_prebuild_that_stops_keeps_only_its_refusal() {
    StandInPnpm::worker("a_withheld_prebuild_that_stops_keeps_only_its_refusal", |pnpm| {
        for (word, code, next) in PNPM_STOPS {
            withheld_prebuild(pnpm, word, |app| pnpm.arrange(word, app), Some((word, code, next)));
        }
        for (case, ending) in NOT_STOPS {
            withheld_prebuild(pnpm, case, |_| pnpm.write(ending), None);
        }
    });
}

fn withheld_prebuild(
    pnpm: &StandInPnpm,
    case: &str,
    arrange: impl FnOnce(&std::path::Path),
    expected: Option<(&str, &str, &str)>,
) {
    assert!(std::env::var("PATH").unwrap().starts_with(pnpm.bin.to_str().unwrap()));
    let repo = common::temp_repo();
    let app = repo.join("test-app");
    std::fs::create_dir(app.join("ios")).unwrap();
    let scenario = write_scenario(
        &repo,
        &format!("{}deps:\n  registry_auth_env: [PRIVATE_REGISTRY_TOKEN]\n", ios_scenario_yaml(8791)),
    );
    arrange(&app);
    let mut mock = MockRunner::new();
    mock.real_piped = Some((
        "expo-prebuild".into(),
        qaren::exec::RealRunner::with_log_executable(env!("CARGO_BIN_EXE_qaren").into()),
    ));
    if case == "start_file_missing" {
        // QaReN reads the same start file for its question before the build, so it goes only after that.
        let expo = app.join("node_modules/.bin/expo");
        mock.observe = Some(Box::new(move |spec| {
            if spec.label == "expo-prebuild" {
                std::fs::remove_file(&expo).unwrap();
            }
        }));
    }
    script_ios_prepare_to_claim(&mut mock, &repo);
    mock.expect_run("ps", CmdOutput::success(LSTART));
    mock.expect_run("ps", CmdOutput::success("qaren-build"));
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));

    let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));

    assert_eq!(mock.remaining(), 0, "{case}: {}", receipt.to_json());
    assert_eq!(mock.calls.iter().filter(|c| c.label == "expo-prebuild").count(), 1, "{case}");
    assert!(!app.join("app-ran").exists(), "{case}: a program of the app ran");
    assert_start_ended(case, &receipt, &repo, ("expo-prebuild.log", true), expected);
}

// Intent: the same promise for Metro, whose first start and restart outlive the command that started them, in a run with
// a private input, which keeps nothing they print. The word also reaches the run when the helper has lost its own counts
// and reads no line for them, and after more output than one read of the helper takes.
#[test]
fn a_withheld_metro_start_that_stops_keeps_only_its_refusal() {
    StandInPnpm::worker("a_withheld_metro_start_that_stops_keeps_only_its_refusal", |pnpm| {
        for log in ["metro.log", "metro-restart.log"] {
            for (word, code, next) in PNPM_STOPS {
                withheld_metro(pnpm, word, log, false, |app| pnpm.arrange(word, app), Some((word, code, next)));
            }
            withheld_metro(
                pnpm,
                "search_path_lost",
                log,
                true,
                |app| {
                    pnpm.arrange("search_path_lost", app);
                    pnpm.write("unset QAREN_HOSTS; head -c 3000000 /dev/zero | tr '\\0' 'x' | fold -w 99");
                },
                Some(PNPM_STOPS[0]),
            );
            for (case, ending) in NOT_STOPS {
                withheld_metro(pnpm, case, log, false, |_| pnpm.write(ending), None);
            }
        }
    });
}

fn withheld_metro(
    pnpm: &StandInPnpm,
    case: &str,
    log: &str,
    counts_lost: bool,
    arrange: impl FnOnce(&std::path::Path),
    expected: Option<(&str, &str, &str)>,
) {
    assert!(std::env::var("PATH").unwrap().starts_with(pnpm.bin.to_str().unwrap()));
    let repo = common::temp_repo();
    let app = repo.join("test-app");
    let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
    arrange(&app);
    let mut mock = MockRunner::new();
    mock.real_group = Some((
        log.into(),
        qaren::exec::RealRunner::with_log_executable(env!("CARGO_BIN_EXE_qaren").into()),
    ));
    let (expo, runs, counts) = (app.join("node_modules/.bin/expo"), repo.to_path_buf(), log.replace(".log", ".bundle-registrations"));
    let missing = case == "start_file_missing";
    let mut starts = 0;
    mock.observe = Some(Box::new(move |spec| {
        if spec.label != "expo-start" {
            return;
        }
        starts += 1;
        assert_eq!(starts, 1, "only the start under test runs for real");
        if missing {
            std::fs::remove_file(&expo).unwrap();
        }
        if counts_lost {
            // A folder in place of the helper's count file, so it gives up counting before it reads a line.
            let run = std::fs::read_dir(&runs).unwrap().map(|entry| entry.unwrap().path());
            let run = run.into_iter().find(|path| path.join("run.json").exists()).unwrap();
            std::fs::create_dir(run.join("logs").join(&counts)).unwrap();
        }
    }));
    if log == "metro.log" {
        script_validation(&mut mock, &repo, IOS_TOOLS);
        mock.expect_run("lsof", free_port());
        mock.expect_run("ps", CmdOutput::success("Wed Aug 12 15:59:00 2026\n"));
        mock.expect_run("ps", CmdOutput::success("qaren prepare\n"));
        common::script_ios_deps(&mut mock);
        script_ios_build_until_metro(&mut mock, "expo run:ios", |_| {});
        mock.expect_run("pnpm config get node-options", CmdOutput::success("undefined\n"));
        mock.expect_run(
            "simctl list devices -j",
            CmdOutput::success(&common::sim_inventory(common::CREATED_UDID, "Booted")),
        );
        mock.expect_run("simctl install", CmdOutput::success(""));
    } else {
        script_ios_prepare_until_metro_owned(&mut mock, &repo, |_| {});
        common::script_metro_bind_ipv6_only(&mut mock, 8791);
        script_metro_group_stop(&mut mock, LSTART, "6001", "6000");
        mock.expect_run("pnpm config get node-options", CmdOutput::success("undefined\n"));
    }

    let entries = vec![("QAREN_INPUT_EMAIL".into(), "qa.tester@staging.example.test".into())];
    let values = std::sync::Arc::new(qaren::redact::InputValues::from_entries(entries));
    let receipt = qaren::redact::with_input_scope(values, || prepare(&mut mock, &prepare_args(&scenario, false, None)));

    assert_eq!(mock.remaining(), 0, "{case} {log}: {}", receipt.to_json());
    assert!(!app.join("app-ran").exists(), "{case} {log}: a program of the app ran");
    assert_start_ended(&format!("{case} {log}"), &receipt, &repo, (log, true), expected);
    // Reading the reason leaves the ended start for cleanup, which proves its group gone and forgets it.
    let pid = mock.gated_group.expect("the start ran");
    let record = RunRecord::load(&repo, &receipt.run_id).unwrap();
    assert!(record.resources.metro.is_none(), "{case} {log}: {:?}", record.resources.metro);
    assert_eq!(unsafe { libc::waitpid(pid, std::ptr::null_mut(), libc::WNOHANG) }, -1, "{case} {log}: {pid} was not collected");
}

// Intent: the same promise for the Android build that Expo runs, with its log kept. That start is also the run's Metro,
// so the run learns of its end while it waits, and must leave the ended process for cleanup to collect.
#[test]
fn an_android_build_through_expo_that_stops_names_its_refusal() {
    StandInPnpm::worker("an_android_build_through_expo_that_stops_names_its_refusal", |pnpm| {
        for (word, code, next) in PNPM_STOPS {
            expo_run_android(pnpm, word, |app| pnpm.arrange(word, app), Some((word, code, next)));
        }
        for (case, ending) in NOT_STOPS {
            expo_run_android(pnpm, case, |_| pnpm.write(ending), None);
        }
    });
}

fn expo_run_android(
    pnpm: &StandInPnpm,
    case: &str,
    arrange: impl FnOnce(&std::path::Path),
    expected: Option<(&str, &str, &str)>,
) {
    assert!(std::env::var("PATH").unwrap().starts_with(pnpm.bin.to_str().unwrap()));
    let repo = common::temp_repo();
    let app = repo.join("test-app");
    let scenario = write_scenario(&repo, &common::android_scenario_yaml(8792));
    let sdk = android_sdk(&repo);
    arrange(&app);
    if case == "start_file_missing" {
        std::fs::remove_file(app.join("node_modules/.bin/expo")).unwrap();
    }
    let mut mock = MockRunner::new();
    mock.real_group = Some((
        "build.log".into(),
        qaren::exec::RealRunner::with_log_executable(env!("CARGO_BIN_EXE_qaren").into()),
    ));
    script_android_through_farm_allocation(&mut mock, &repo);

    let receipt = prepare(
        &mut mock,
        &prepare_args(&scenario, false, Some(sdk.to_string_lossy().into_owned())),
    );

    assert_eq!(mock.remaining(), 0, "{case}: {}", receipt.to_json());
    assert_eq!(mock.calls.iter().filter(|c| c.label == "expo-run-android").count(), 1, "{case}");
    assert!(!app.join("app-ran").exists(), "{case}: a program of the app ran");
    assert_start_ended(case, &receipt, &repo, ("build.log", false), expected);
    let pid = mock.gated_group.expect("the start ran");
    let record = RunRecord::load(&repo, &receipt.run_id).unwrap();
    assert_eq!(record.resources.metro.map(|metro| metro.spawned.pid), Some(pid), "{case}");
    assert_eq!(unsafe { libc::waitpid(pid, std::ptr::null_mut(), libc::WNOHANG) }, pid, "{case}: {pid} was taken from cleanup");
}

// The start file pnpm 9 to 12 writes for an app's own tool, cut to the lines that choose the Node it runs on.
const PNPM_START_FILE: &str = r#"#!/bin/sh
basedir=$(dirname "$(echo "$0" | sed -e 's,\\,/,g')")

if [ -x "$basedir/node" ]; then
  exec "$basedir/node"  "$basedir/../expo/bin/cli" "$@"
else
  exec node  "$basedir/../expo/bin/cli" "$@"
fi
"#;

// A Node that only says whose it is, in `started`, and answers the question QaReN asks Expo before a build.
fn stand_in_node(whose: &str, answer: &str) -> String {
    format!("#!/bin/sh\necho {whose} >> started\ncat <<'ANSWER'\n{answer}ANSWER\n")
}

// An app that asks for its own Node, installed by a pnpm that did not install it. `locked`: its lockfile names that Node.
fn app_with_missing_node(app: &std::path::Path, locked: bool) {
    std::fs::write(
        app.join("package.json"),
        r#"{"dependencies":{"expo":"58.0.0"},"devEngines":{"runtime":{"name":"node","version":"22.12.0","onFail":"download"}}}"#,
    )
    .unwrap();
    std::fs::write(app.join("pnpm-lock.yaml"), pnpm_lockfile(locked)).unwrap();
    std::fs::create_dir_all(app.join("node_modules/.pnpm")).unwrap();
    std::fs::write(app.join("node_modules/.pnpm/lock.yaml"), pnpm_lockfile(false)).unwrap();
    executable(&app.join("node_modules/.bin/expo"), PNPM_START_FILE);
}

fn pnpm_lockfile(names_node: bool) -> String {
    let node = if names_node {
        "    devDependencies:\n      node:\n        specifier: runtime:22.12.0\n        version: runtime:22.12.0\n"
    } else {
        ""
    };
    format!("lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    dependencies:\n      expo:\n        specifier: 58.0.0\n        version: 58.0.0\n{node}")
}

// Intent: the computer's Node never runs in place of the Node an app pins once QaReN has installed that app. The same
// missing pin is tried on both sides of the install: before it, in a dry run, the computer's Node may answer and the
// receipt says so; after an install that succeeded without it, the run stops before any tool of the app starts.
#[test]
fn a_node_pin_still_missing_after_the_install_stops_the_run_before_any_tool_starts() {
    StandInPnpm::worker("a_node_pin_still_missing_after_the_install_stops_the_run_before_any_tool_starts", |pnpm| {
        executable(&pnpm.bin.join("node"), &stand_in_node("computer", common::IOS_BUILD_HELP));
        for (locked, why) in [
            // pnpm 9 does not know the request, so its frozen install succeeds and says nothing.
            (false, "package.json asks for runtime:22.12.0, and pnpm-lock.yaml does not name it"),
            // pnpm-workspace.yaml says `runtime: false`: the lockfile names the Node and the install leaves it out.
            (true, "runtime:22.12.0 is wanted and no runtime is installed"),
        ] {
            let repo = common::temp_repo();
            let app = repo.join("test-app");
            let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
            app_with_missing_node(&app, locked);
            let started = || std::fs::read_to_string(app.join("started")).unwrap_or_default();

            let mut mock = MockRunner::new();
            mock.real_private = Some("expo-ios-build-help".into());
            script_validation(&mut mock, &repo, IOS_TOOLS);
            mock.expect_run("lsof", free_port());
            mock.expect_run("ls-files", CmdOutput::success(""));
            mock.expect_run("pnpm exec node", CmdOutput::failed(1, ""));
            common::script_xcode(&mut mock);
            let planned = prepare(&mut mock, &prepare_args(&scenario, true, None));
            assert_eq!(planned.result, ReceiptResult::Planned, "{}", planned.to_json());
            assert_eq!(started(), "computer\n");
            let note = planned.outcomes.get("node_pin").expect("the dry run says whose Node answered");
            assert!(note.contains("the computer's Node") && note.contains(why), "{note}");

            let mut mock = MockRunner::new();
            mock.real_private = Some("expo-ios-build-help".into());
            script_pnpm_until_install(&mut mock, &repo);
            mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
            let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));
            let json: serde_json::Value = serde_json::from_str(&receipt.to_json()).unwrap();
            let failure = &json["failure"];
            assert_eq!(started(), "computer\n", "no Node ran after the install: {failure}");
            assert_eq!(failure["code"], "PNPM_NODE_PIN_UNUSABLE", "{json}");
            assert_eq!((&json["result"], &failure["phase"]), (&"refused".into(), &"deps".into()), "{failure}");
            assert_eq!(failure["subreason"], "node_pin_not_installed", "{failure}");
            assert!(failure["detail"].as_str().unwrap().contains(why), "{failure}");
            assert!(failure["next_action"].as_str().unwrap().contains("pnpm install"), "{failure}");
            assert_eq!(mock.remaining(), 0);
        }
    });
}

// The guard for the refusal above: the same app, whose install does bring the Node, goes on with that Node, not with the
// computer's. Its answer to the first question is one QaReN refuses, which ends the run there.
#[test]
fn a_node_pin_that_the_install_brings_runs_the_apps_tools() {
    StandInPnpm::worker("a_node_pin_that_the_install_brings_runs_the_apps_tools", |pnpm| {
        executable(&pnpm.bin.join("node"), &stand_in_node("computer", common::IOS_BUILD_HELP));
        let repo = common::temp_repo();
        let app = repo.join("test-app");
        let scenario = write_scenario(&repo, &ios_scenario_yaml(8791));
        app_with_missing_node(&app, true);
        let mut mock = MockRunner::new();
        mock.real_private = Some("expo-ios-build-help".into());
        let installed = app.clone();
        mock.observe = Some(Box::new(move |spec| {
            if spec.label == "pnpm-install" {
                let node = installed.join("node_modules/.pnpm/node@runtime+22.12.0/node_modules/node");
                executable(&node.join("bin/node"), &stand_in_node("pinned", "no option\n"));
                std::fs::write(node.join("package.json"), r#"{"name":"node","version":"22.12.0"}"#).unwrap();
                std::os::unix::fs::symlink(&node, installed.join("node_modules/node")).unwrap();
                std::fs::write(installed.join("node_modules/.pnpm/lock.yaml"), pnpm_lockfile(true)).unwrap();
            }
        }));
        script_pnpm_until_install(&mut mock, &repo);
        mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
        let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));
        assert_eq!(std::fs::read_to_string(app.join("started")).unwrap(), "pinned\n", "{}", receipt.to_json());
        assert_eq!(receipt.failure.unwrap().code, FailureCode::IosBuildCapabilityUnavailable);
        assert_eq!(mock.remaining(), 0);
    });
}

// Intent: a request for a Node that came after the last install makes pnpm's own frozen install fail. That stays the
// failure, and its detail also names the missing Node, which pnpm's words do not and a list of registry names hides.
#[test]
fn a_failed_frozen_install_keeps_its_failure_and_names_the_missing_node_pin() {
    const OUTDATED: &str = " ERR_PNPM_OUTDATED_LOCKFILE  Cannot install with \"frozen-lockfile\" because pnpm-lock.yaml is not up to date with <ROOT>/package.json\n";
    for (listed, said, kept) in [
        (false, OUTDATED, "ERR_PNPM_OUTDATED_LOCKFILE"),
        (true, "[private output withheld]", "[private output withheld]"),
    ] {
        for asks in [true, false] {
            let repo = common::temp_repo();
            let app = repo.join("test-app");
            let deps = if listed { "deps:\n  registry_auth_env: [PRIVATE_REGISTRY_TOKEN]\n" } else { "" };
            let scenario = write_scenario(&repo, &format!("{}{deps}", ios_scenario_yaml(8791)));
            app_with_missing_node(&app, false);
            if !asks {
                std::fs::write(app.join("package.json"), r#"{"dependencies":{"expo":"58.0.0"}}"#).unwrap();
            }
            let mut mock = MockRunner::new();
            script_pnpm_until_install(&mut mock, &repo);
            mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::failed(1, said));
            let receipt = prepare(&mut mock, &prepare_args(&scenario, false, None));
            let failure = receipt.failure.clone().unwrap();
            assert_eq!((failure.phase.as_str(), failure.code), ("deps", FailureCode::DepsInstallFailed), "{failure:?}");
            assert_eq!(receipt.result, ReceiptResult::Failed);
            assert!(failure.subreason.is_none(), "{failure:?}");
            let detail = failure.detail.to_string();
            assert!(detail.contains("exit=1") && detail.contains(kept), "{detail}");
            assert_eq!(
                detail.contains("package.json asks for runtime:22.12.0, and pnpm-lock.yaml does not name it"),
                asks,
                "{detail}"
            );
            assert_eq!(mock.remaining(), 0);
        }
    }
}
