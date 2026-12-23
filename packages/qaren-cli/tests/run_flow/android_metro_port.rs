// A check whose Metro port the device already uses. The port tables, the package lists and adb's words come
// from an API 36 Google APIs emulator, whose own Bluetooth process listens on 127.0.0.1:8872.
use super::*;

const TABLES: &str = include_str!("../fixtures/android-tcp-tables.txt");
const TABLES_COMMAND: &str = "shell cat /proc/net/tcp /proc/net/tcp6";
const BLUETOOTH: &str =
    "package:com.google.android.bluetooth uid:1002\npackage:com.android.bluetooth uid:1002\n";
const MAPPING: &str = "   0: 00000000000000000000000000000000:2265 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  2000        0 23545 1 0000000000000000 100 0 0 10 0\n";
const IN_USE: &str = "adb: error: cannot bind listener: Address already in use";

fn repo_with_metro_port(port: u16) -> (common::TempRepo, PathBuf) {
    let (repo, app) = app_repo();
    let config = app.join(".qaren").join("config.yaml");
    let text = std::fs::read_to_string(&config).unwrap();
    std::fs::write(&config, text.replace("8791", &port.to_string())).unwrap();
    (repo, app)
}

// The recorded tables with their 8872 listener moved to `port`.
fn tables_holding(port: u16) -> CmdOutput {
    CmdOutput::success(&TABLES.replace(":22A8 ", &format!(":{port:04X} ")))
}

fn assert_held(receipt: &Receipt, phase: &str) {
    assert_eq!(
        receipt.result,
        ReceiptResult::Refused,
        "{}",
        receipt.to_json()
    );
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.code, FailureCode::DeviceBusy);
    assert_eq!(failure.subreason.as_deref(), Some("metro-port"));
    assert_eq!(failure.phase, phase);
    // The run made no mapping, so it removes none.
    assert!(!receipt.cleanup.contains_key("adb_reverse"));
    assert_eq!(receipt.cleanup["device_lease"], "removed");
}

fn assert_nothing_installed_or_changed(mock: &MockRunner) {
    for call in &mock.calls {
        let command = call.rendered();
        for word in [
            "pnpm install",
            "expo prebuild",
            "gradlew",
            "install -r",
            "reverse --no-rebind",
        ] {
            assert!(!command.contains(word), "{command}");
        }
    }
}

// The recorded failure: 86 seconds of build, then DEVICE_UNAVAILABLE and advice to retry.
#[test]
fn a_metro_port_held_on_the_device_refuses_before_the_dependency_install() {
    let (repo, app) = repo_with_metro_port(8872);
    let req = android_request(&repo, &app);
    let mut mock = android_mock();
    script_android_preflight(&mut mock, &repo, ONE_EMULATOR, EMULATOR);
    mock.expect_run(TABLES_COMMAND, CmdOutput::success(TABLES));
    mock.expect_run("reverse --list", CmdOutput::success(""));
    mock.expect_run("pm list packages --uid 1002", CmdOutput::success(BLUETOOTH));
    mock.expect_run("lsof -nP -tiTCP:8873", free_port());

    let receipt = run(&mut mock, &req);

    assert_eq!(mock.remaining(), 0);
    assert_held(&receipt, "preflight");
    assert_nothing_installed_or_changed(&mock);
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(
        failure.detail.to_string(),
        "port 8872, the Metro port of this run, is already in use on emulator-5554 by a process with uid 1002 (com.android.bluetooth, com.google.android.bluetooth); the app reaches Metro through that port of the device, and QaReN does not stop what holds it"
    );
    assert_eq!(
        failure.next_action.to_string(),
        "set metroPort in the config file to 8873, which is free on the device and on this computer, then re-run"
    );
}

// 8873 is held on the device and 8874 on the computer, so neither is a next step that works.
#[test]
fn the_suggested_metro_port_is_free_on_the_device_and_on_the_computer() {
    let (repo, app) = repo_with_metro_port(8872);
    let req = android_request(&repo, &app);
    let mut mock = android_mock();
    let held = TABLES.lines().find(|line| line.contains(":22A8 ")).unwrap();
    let both = TABLES.replace(
        held,
        &format!("{held}\n{}", held.replace(":22A8 ", ":22A9 ")),
    );
    script_android_preflight(&mut mock, &repo, ONE_EMULATOR, EMULATOR);
    mock.expect_run(TABLES_COMMAND, CmdOutput::success(&both));
    mock.expect_run("reverse --list", CmdOutput::success(""));
    mock.expect_run("pm list packages --uid 1002", CmdOutput::success(BLUETOOTH));
    mock.expect_run("lsof -nP -tiTCP:8874", CmdOutput::success("4321\n"));
    mock.expect_run("lsof -nP -tiTCP:8875", free_port());

    let receipt = run(&mut mock, &req);

    assert_eq!(mock.remaining(), 0);
    assert_held(&receipt, "preflight");
    let next = receipt.failure.as_ref().unwrap().next_action.to_string();
    assert!(
        next.starts_with("set metroPort in the config file to 8875,"),
        "{next}"
    );
}

// A phone keeps its USB claim in the record, so its advice starts with the cleanup and must keep the fix.
#[test]
fn a_phone_with_a_held_metro_port_keeps_the_port_advice_after_the_cleanup_command() {
    let (repo, app) = repo_with_metro_port(8872);
    let req = android_request(&repo, &app);
    let mut mock = android_mock();
    android_until_borrow(&repo, &mut mock);
    script_phone_borrow(&mut mock, PHONE_BESIDE_OFFLINE_EMULATOR);
    script_android_after_borrow(&mut mock, &repo);
    mock.expect_run(TABLES_COMMAND, CmdOutput::success(TABLES));
    mock.expect_run("reverse --list", CmdOutput::success(""));
    mock.expect_run("pm list packages --uid 1002", CmdOutput::success(BLUETOOTH));
    mock.expect_run("lsof -nP -tiTCP:8873", free_port());

    let receipt = run(&mut mock, &req);

    assert_eq!(mock.remaining(), 0);
    assert_held(&receipt, "preflight");
    assert_eq!(receipt.cleanup["usb_device_claim"], "removed");
    assert_eq!(
        receipt.failure.as_ref().unwrap().next_action.to_string(),
        format!(
            "qaren cleanup {} --json; then set metroPort in the config file to 8873, which is free on the device and on this computer, then re-run",
            receipt.run_id
        )
    );
}

#[test]
fn a_metro_port_mapped_by_another_tool_refuses_before_the_dependency_install() {
    let (repo, app) = repo_with_metro_port(8805);
    let req = android_request(&repo, &app);
    let mut mock = android_mock();
    script_android_preflight(&mut mock, &repo, ONE_EMULATOR, EMULATOR);
    mock.expect_run(
        TABLES_COMMAND,
        CmdOutput::success(&format!("{TABLES}{MAPPING}")),
    );
    mock.expect_run(
        "reverse --list",
        CmdOutput::success("host-16 tcp:8805 tcp:8805\n\n"),
    );

    let receipt = run(&mut mock, &req);

    assert_eq!(mock.remaining(), 0);
    assert_held(&receipt, "preflight");
    assert_nothing_installed_or_changed(&mock);
    assert!(!adb_calls(&mock).iter().any(|c| c.contains("--remove")));
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(
        failure.next_action.to_string(),
        "remove that mapping (adb -s emulator-5554 reverse --remove tcp:8805) or choose another Metro port, then re-run"
    );
}

// The port was free at the first look and taken when the app was installed.
#[test]
fn a_metro_port_taken_during_the_build_is_named_as_the_cause() {
    let (repo, app) = app_repo();
    seed_cached_apk(&repo, &app);
    let req = android_request(&repo, &app);
    let mut mock = android_mock();
    script_android_preflight(&mut mock, &repo, ONE_EMULATOR, EMULATOR);
    mock.expect_run(TABLES_COMMAND, CmdOutput::success(TABLES));
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    mock.expect_run("ls-files", CmdOutput::success(""));
    script_lock_read(&mut mock, POWER, WINDOW_POLICY);
    script_android_app_not_installed(&mut mock);
    mock.expect_run(
        "install -r -d",
        CmdOutput::success("Performing Streamed Install\nSuccess\n"),
    );
    mock.expect_run(
        "reverse --no-rebind tcp:8791 tcp:8791",
        CmdOutput::failed(1, IN_USE),
    );
    mock.expect_run(TABLES_COMMAND, tables_holding(8791));
    mock.expect_run("reverse --list", CmdOutput::success(""));
    mock.expect_run("pm list packages --uid 1002", CmdOutput::success(BLUETOOTH));
    mock.expect_run("lsof -nP -tiTCP:8792", free_port());

    let receipt = run(&mut mock, &req);

    assert_eq!(mock.remaining(), 0);
    assert_held(&receipt, "build");
    assert!(!receipt.outcomes.contains_key("device_metro_port"));
    let failure = receipt.failure.as_ref().unwrap();
    assert!(
        failure.detail.starts_with("port 8791, the Metro port of this run, is already in use on emulator-5554 by a process with uid 1002 (com.android.bluetooth, com.google.android.bluetooth);"),
        "{failure:?}"
    );
    assert!(failure
        .next_action
        .starts_with("set metroPort in the config file to 8792,"));
    let record = RunRecord::load(&req.runs_root, &receipt.run_id).unwrap();
    assert_eq!(record.resources.adb_reverse_port, None);
}

// Reading the tables can fail; that proves nothing about the port, so the run goes on and says so.
#[test]
fn an_unreadable_port_table_does_not_stop_the_check() {
    let (repo, app) = app_repo();
    seed_cached_apk(&repo, &app);
    let req = android_request(&repo, &app);
    let mut mock = android_mock();
    script_android_preflight(&mut mock, &repo, ONE_EMULATOR, EMULATOR);
    mock.expect_run(
        TABLES_COMMAND,
        CmdOutput::failed(1, "cat: /proc/net/tcp: Permission denied"),
    );
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    mock.expect_run("ls-files", CmdOutput::success(""));
    script_android_reuse_walk_teardown(&mut mock);

    let receipt = run(&mut mock, &req);

    assert_eq!(receipt.result, ReceiptResult::Pass, "{}", receipt.to_json());
    assert_eq!(mock.remaining(), 0);
    assert_eq!(
        receipt.outcomes["device_metro_port"],
        "unknown before the build; proceeding"
    );
}
