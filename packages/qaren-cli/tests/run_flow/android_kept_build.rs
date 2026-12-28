use super::*;
use qaren::buildplan::{self, BuildDecision, NativeCacheState, StateStatus};
use qaren::receipt::Receipt;

const APP_ID: &str = "com.rndevagent.testapp";
const REUSED_NEXT: &str = "the build is stored and the next run reuses it";
const BUILT_AGAIN_NEXT: &str = "the next run builds the app again";
const PHONE_GONE: &str = "List of devices attached\nemulator-5556\toffline\n";

struct Check {
    repo: common::TempRepo,
    app: PathBuf,
    req: RunRequest,
}

impl Check {
    fn new() -> Check {
        let (repo, app) = app_repo();
        let req = android_request(&repo, &app);
        Check { repo, app, req }
    }

    // A first run on an emulator, up to the install.
    fn until_install(&self) -> MockRunner {
        let mut mock = android_mock();
        script_android_preflight(&mut mock, &self.repo, ONE_EMULATOR, EMULATOR);
        script_fresh_build(&mut mock, GRADLE);
        mock
    }

    fn state(&self) -> Option<NativeCacheState> {
        match buildplan::load_state(&self.repo, "android", APP_ID) {
            StateStatus::Loaded(state) => Some(*state),
            StateStatus::Missing => None,
            StateStatus::Invalid(reason) => panic!("{reason}"),
        }
    }

    fn fails(&self, mut mock: MockRunner) -> Receipt {
        let receipt = run(&mut mock, &self.req);
        assert!(receipt.failure.is_some(), "{}", receipt.to_json());
        assert_eq!(mock.remaining(), 0, "{}", receipt.to_json());
        assert_eq!(receipt.cleanup["device_lease"], "removed");
        receipt
    }

    fn assert_stored(&self, receipt: &Receipt) {
        let state = self.state().expect("the build must be stored");
        assert_eq!(
            state.fingerprint,
            receipt.build.as_ref().unwrap().fingerprint
        );
        let apk = state.artifact.unwrap();
        assert!(apk.path.starts_with(buildplan::cache_dir(&self.repo)));
        assert_eq!(std::fs::read(&apk.path).unwrap(), b"built apk");
    }

    fn assert_withdrawn(&self, receipt: &Receipt) {
        assert!(self.state().is_none());
        let fingerprint = &receipt.build.as_ref().unwrap().fingerprint;
        assert!(!buildplan::android_artifact_bucket(&self.repo, APP_ID, fingerprint).exists());
    }

    fn assert_next_run_reuses(&mut self) {
        self.req.runs_root = self.repo.join("runs-next");
        let mut mock = android_mock();
        script_android_preflight(&mut mock, &self.repo, ONE_EMULATOR, EMULATOR);
        mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
        mock.expect_run("ls-files", CmdOutput::success(""));
        script_android_reuse_walk_teardown(&mut mock);
        let receipt = run(&mut mock, &self.req);
        assert_eq!(receipt.result, ReceiptResult::Pass, "{}", receipt.to_json());
        assert_eq!(receipt.build.unwrap().decision, BuildDecision::Reuse);
        assert_eq!(mock.remaining(), 0);
        assert!(!labels(&mock)
            .iter()
            .any(|label| label == "expo-prebuild" || label == "gradle-assemble"));
    }

    fn assert_next_run_builds(&mut self) {
        self.req.runs_root = self.repo.join("runs-next");
        let mut mock = android_mock();
        script_android_preflight(&mut mock, &self.repo, ONE_EMULATOR, EMULATOR);
        mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
        mock.expect_run("ls-files", CmdOutput::success(""));
        script_android_finite_build(&mut mock, PREBUILD, 5000, 1);
        let receipt = run(&mut mock, &self.req);
        assert_eq!(receipt.build.unwrap().decision, BuildDecision::Clean);
        assert_eq!(mock.remaining(), 0);
    }
}

fn script_fresh_build(mock: &mut MockRunner, gradle: &str) {
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    mock.expect_run("ls-files", CmdOutput::success(""));
    mock.expect_run("check-ignore -q android/", CmdOutput::success(""));
    script_android_finite_build(mock, PREBUILD, 5000, 0);
    script_android_gradle_build(mock, gradle);
    script_lock_read(mock, POWER, WINDOW_POLICY);
}

fn installed() -> CmdOutput {
    CmdOutput::success("Performing Streamed Install\nSuccess\n")
}

fn broken_pipe() -> CmdOutput {
    CmdOutput::failed(
        1,
        "adb: failed to install app-debug.apk: Write failed: Broken pipe",
    )
}

fn not_found(serial: &str) -> CmdOutput {
    CmdOutput::failed(1, &format!("adb: device '{serial}' not found"))
}

// The release of a run that ends before its screen runner exists.
fn script_mapping_removal(mock: &mut MockRunner) {
    mock.expect_run("adb version", CmdOutput::success(ADB_CLIENT_41));
    common::script_reverse_removed(mock);
}

// One turn of the recovery wait on a device that does not answer.
fn script_silent_turn(mock: &mut MockRunner, devices: CmdOutput) {
    mock.expect_run("shell pm path android", not_found(EMULATOR));
    mock.expect_run("adb devices", devices);
}

fn refusal(receipt: &Receipt) -> &qaren::failure::Failure {
    assert_eq!(
        receipt.result,
        ReceiptResult::Refused,
        "{}",
        receipt.to_json()
    );
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.code, FailureCode::DeviceUnavailable);
    assert_eq!(failure.subreason.as_deref(), Some("device-gone"));
    failure
}

fn removed_next(run_id: &str) -> String {
    format!("qaren cleanup {run_id} --json; QaReN removed this APK from its native cache, so the next run builds the app again; if that build is rejected too, check the app's signing and ABI settings")
}

fn no_install_is_recorded(req: &RunRequest, receipt: &Receipt) {
    let record = RunRecord::load(&req.runs_root, &receipt.run_id).unwrap();
    assert!(record.resources.app_install.is_none());
    assert!(record.resources.build_lock.is_none());
}

#[test]
fn a_build_whose_install_fails_twice_is_reused_by_the_next_run() {
    let mut check = Check::new();
    let mut mock = check.until_install();
    mock.expect_run("install -r -d", broken_pipe());
    script_package_manager_recovery(&mut mock);
    script_lock_read(&mut mock, POWER, WINDOW_POLICY);
    mock.expect_run("install -r -d", broken_pipe());
    mock.expect_run("adb devices", CmdOutput::success(ONE_EMULATOR));

    let receipt = check.fails(mock);

    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.code, FailureCode::ArtifactInstallFailed);
    assert!(failure.next_action.contains(REUSED_NEXT), "{failure:?}");
    no_install_is_recorded(&check.req, &receipt);
    check.assert_stored(&receipt);
    check.assert_next_run_reuses();
}

#[test]
fn an_emulator_missing_from_adb_for_thirty_seconds_is_named_and_the_build_is_kept() {
    let mut check = Check::new();
    let mut mock = check.until_install();
    mock.expect_run("install -r -d", not_found(EMULATOR));
    for _ in 0..7 {
        script_silent_turn(&mut mock, CmdOutput::success(NO_DEVICES));
    }
    let before = mock.now_epoch_ms();

    let receipt = run(&mut mock, &check.req);

    assert_eq!(mock.now_epoch_ms() - before, 30_000);
    assert_eq!(mock.remaining(), 0);
    let failure = refusal(&receipt);
    assert_eq!(
        failure.detail.to_string(),
        "emulator-5554 is no longer connected to adb: the install failed and `adb devices` does not list it"
    );
    assert_eq!(
        failure.next_action.to_string(),
        format!("start emulator-5554 again, then re-run; {REUSED_NEXT}")
    );
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    no_install_is_recorded(&check.req, &receipt);
    check.assert_stored(&receipt);
    check.assert_next_run_reuses();
}

#[test]
fn an_unplugged_phone_is_named_and_the_build_is_kept() {
    let check = Check::new();
    let mut mock = android_mock();
    android_until_borrow(&check.repo, &mut mock);
    script_phone_borrow(&mut mock, PHONE_BESIDE_OFFLINE_EMULATOR);
    script_android_after_borrow(&mut mock, &check.repo);
    script_fresh_build(&mut mock, GRADLE_ARM64);
    mock.expect_run("install -r -d", not_found(PHONE));
    for _ in 0..7 {
        mock.expect_run("shell pm path android", not_found(PHONE));
        mock.expect_run("adb devices", CmdOutput::success(PHONE_GONE));
    }

    let receipt = check.fails(mock);

    let failure = refusal(&receipt);
    assert!(failure
        .detail
        .starts_with("0A1B2C3D is no longer connected"));
    assert_eq!(
        failure.next_action.to_string(),
        format!(
            "qaren cleanup {} --json; then reconnect 0A1B2C3D over USB and wake it, then re-run; {REUSED_NEXT}",
            receipt.run_id
        )
    );
    assert_eq!(receipt.cleanup["usb_device_claim"], "removed");
    check.assert_stored(&receipt);
}

#[test]
fn an_emulator_that_leaves_adb_during_the_second_install_is_named() {
    let check = Check::new();
    let mut mock = check.until_install();
    mock.expect_run("install -r -d", broken_pipe());
    script_package_manager_recovery(&mut mock);
    script_lock_read(&mut mock, POWER, WINDOW_POLICY);
    mock.expect_run("install -r -d", broken_pipe());
    mock.expect_run("adb devices", CmdOutput::success(NO_DEVICES));

    let receipt = check.fails(mock);

    refusal(&receipt);
    check.assert_stored(&receipt);
}

// A restarting device is missing, offline and silent in turn, and adb itself can fail to answer:
// only an unbroken 30 s of absence ends the wait.
#[test]
fn an_emulator_that_comes_back_within_thirty_seconds_gets_its_second_install() {
    for interruption in [
        CmdOutput::success(EMULATOR_OFFLINE),
        CmdOutput::failed(1, "cannot connect to daemon"),
    ] {
        let check = Check::new();
        let mut mock = check.until_install();
        mock.expect_run("install -r -d", not_found(EMULATOR));
        for _ in 0..6 {
            script_silent_turn(&mut mock, CmdOutput::success(NO_DEVICES));
        }
        script_silent_turn(&mut mock, interruption);
        for _ in 0..6 {
            script_silent_turn(&mut mock, CmdOutput::success(NO_DEVICES));
        }
        script_package_manager_recovery(&mut mock);
        script_lock_read(&mut mock, POWER, WINDOW_POLICY);
        script_android_install_launch(&mut mock, 0);
        script_android_app_tick(&mut mock, CmdOutput::success("4242\n"));
        script_android_walk_release(&mut mock, false);

        let receipt = run(&mut mock, &check.req);

        assert_eq!(receipt.result, ReceiptResult::Pass, "{}", receipt.to_json());
        assert_eq!(mock.remaining(), 0);
        assert_eq!(receipt.outcomes["install_attempts"], "2");
        assert_eq!(receipt.outcomes["install_recovery_wait_ms"], "75000");
    }
}

#[test]
fn a_failure_after_the_install_keeps_the_build() {
    for case in ["reverse", "mapped-port", "metro", "launch", "cancelled"] {
        let mut check = Check::new();
        let mut mock = check.until_install();
        let expected = match case {
            "cancelled" => {
                mock.expect_run("install -r -d", installed());
                mock.cancel_after = Some(("install -r -d".into(), "received SIGTERM".into()));
                FailureCode::RunCancelled
            }
            "reverse" => {
                mock.expect_run("install -r -d", installed());
                mock.expect_run(
                    "reverse --no-rebind tcp:8791 tcp:8791",
                    CmdOutput::failed(1, "adb: error: device offline"),
                );
                script_mapping_removal(&mut mock);
                FailureCode::DeviceUnavailable
            }
            "mapped-port" => {
                mock.expect_run("install -r -d", installed());
                mock.expect_run(
                    "reverse --no-rebind tcp:8791 tcp:8791",
                    CmdOutput::failed(1, "adb: error: cannot rebind existing socket"),
                );
                FailureCode::DeviceBusy
            }
            "launch" => {
                script_android_install_launch(&mut mock, 13);
                script_metro_teardown(&mut mock, EMULATOR, None);
                script_mapping_removal(&mut mock);
                FailureCode::AppExitedAtLaunch
            }
            _ => {
                mock.expect_run("install -r -d", installed());
                mock.expect_run(
                    "reverse --no-rebind tcp:8791 tcp:8791",
                    CmdOutput::success("8791\n"),
                );
                mock.expect_run(
                    "pnpm config get node-options",
                    CmdOutput::success("undefined\n"),
                );
                mock.expect_spawn_failure("expo start", "no such file");
                script_mapping_removal(&mut mock);
                FailureCode::BuildFailed
            }
        };

        let receipt = check.fails(mock);

        assert_eq!(receipt.failure.as_ref().unwrap().code, expected, "{case}");
        check.assert_stored(&receipt);
        check.assert_next_run_reuses();
    }
}

// The package manager's answer is about the file, so reusing it would fail every later run.
#[test]
fn an_apk_rejected_as_a_file_is_withdrawn_and_built_again() {
    for (code, second_attempt) in [
        ("INSTALL_PARSE_FAILED_NO_CERTIFICATES", false),
        ("INSTALL_FAILED_INVALID_APK", true),
        ("INSTALL_FAILED_NO_MATCHING_ABIS", true),
    ] {
        let mut check = Check::new();
        let mut mock = check.until_install();
        if second_attempt {
            mock.expect_run("install -r -d", broken_pipe());
            script_package_manager_recovery(&mut mock);
            script_lock_read(&mut mock, POWER, WINDOW_POLICY);
        }
        mock.expect_run(
            "install -r -d",
            CmdOutput::failed(1, &format!("Failure [{code}: private sentinel]")),
        );

        let receipt = check.fails(mock);

        let failure = receipt.failure.as_ref().unwrap();
        assert_eq!(failure.code, FailureCode::ArtifactInstallFailed, "{code}");
        assert!(failure.detail.contains(&format!("({code})")), "{failure:?}");
        assert!(!receipt.to_json().contains("sentinel"), "{code}");
        assert_eq!(
            failure.next_action.to_string(),
            removed_next(&receipt.run_id)
        );
        check.assert_withdrawn(&receipt);
        check.assert_next_run_builds();
    }
}

#[test]
fn a_reused_apk_rejected_as_a_file_is_withdrawn_and_built_again() {
    let rejected = || CmdOutput::failed(1, "Failure [INSTALL_PARSE_FAILED_NOT_APK]");
    for writable in [true, false] {
        if !writable && unsafe { libc::geteuid() } == 0 {
            continue;
        }
        let mut check = Check::new();
        let mut mock = check.until_install();
        mock.expect_run("install -r -d", broken_pipe());
        mock.cancel_after = Some(("install -r -d".into(), "received SIGTERM".into()));
        let first = check.fails(mock);
        check.assert_stored(&first);

        check.req.runs_root = check.repo.join("runs-rejected");
        common::set_native_cache_writable(&check.repo, writable);
        let mut mock = android_mock();
        script_android_preflight(&mut mock, &check.repo, ONE_EMULATOR, EMULATOR);
        mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
        mock.expect_run("ls-files", CmdOutput::success(""));
        script_lock_read(&mut mock, POWER, WINDOW_POLICY);
        script_android_app_not_installed(&mut mock);
        mock.expect_run("install -r -d", rejected());

        let second = check.fails(mock);

        assert_eq!(
            second.build.as_ref().unwrap().decision,
            BuildDecision::Reuse
        );
        let next_action = &second.failure.as_ref().unwrap().next_action;
        common::set_native_cache_writable(&check.repo, true);
        if writable {
            assert_eq!(next_action.to_string(), removed_next(&second.run_id));
            check.assert_withdrawn(&second);
            check.assert_next_run_builds();
        } else {
            assert!(
                next_action
                    .contains("could not remove this APK from its native cache (PermissionDenied)")
                    && next_action
                        .contains(buildplan::cache_dir(&check.repo).to_string_lossy().as_ref()),
                "{next_action}"
            );
        }
    }
}

// Answers about the device say nothing about the file.
#[test]
fn an_install_the_device_refuses_keeps_the_build() {
    for (answer, advice) in [
        (
            "Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE: signatures do not match]",
            "re-run with --fresh-install",
        ),
        ("Failure [INSTALL_FAILED_INSUFFICIENT_STORAGE]", REUSED_NEXT),
        ("Failure [INSTALL_FAILED_VERSION_DOWNGRADE]", REUSED_NEXT),
    ] {
        let check = Check::new();
        let mut mock = check.until_install();
        mock.expect_run("install -r -d", CmdOutput::failed(1, answer));

        let receipt = check.fails(mock);

        let failure = receipt.failure.as_ref().unwrap();
        assert_eq!(failure.code, FailureCode::ArtifactInstallFailed);
        assert!(failure.next_action.contains(advice), "{failure:?}");
        no_install_is_recorded(&check.req, &receipt);
        check.assert_stored(&receipt);
    }
}

#[test]
fn native_inputs_edited_during_the_build_refuse_before_any_device_step() {
    let check = Check::new();
    let path = check.app.join("app.json");
    std::fs::write(&path, "{}").unwrap();
    let mut mock = android_mock();
    script_android_preflight(&mut mock, &check.repo, ONE_EMULATOR, EMULATOR);
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    mock.expect_run("ls-files", CmdOutput::success("test-app/app.json\0"));
    mock.expect_run("check-ignore -q android/", CmdOutput::success(""));
    script_android_finite_build(&mut mock, PREBUILD, 5000, 0);
    script_android_finite_build(&mut mock, GRADLE, 5001, 0);
    mock.expect_run("ls-files", CmdOutput::success("test-app/app.json\0"));
    mock.observe = Some(Box::new(move |spec| {
        if spec.label == "gradle-assemble" {
            std::fs::write(&path, r#"{"expo":{"name":"changed"}}"#).unwrap();
        }
    }));
    script_changed_candidate_recheck(&mut mock, " M test-app/app.json\0");

    let receipt = run(&mut mock, &check.req);

    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.code, FailureCode::CandidateDrifted);
    assert!(
        failure.detail.contains(r#""test-app/app.json""#),
        "{failure:?}"
    );
    assert_eq!(mock.remaining(), 0);
    let labels = labels(&mock);
    let built = labels.iter().position(|l| l == "gradle-assemble").unwrap();
    assert!(
        mock.calls[built..]
            .iter()
            .all(|call| !call.program.ends_with("/adb")),
        "{labels:?}"
    );
    assert!(check.state().is_none());
}

// The run's worktree, and the cache in it, are removed with the run.
#[test]
fn a_pull_request_run_names_the_missing_emulator_without_promising_a_reuse() {
    let (repo, app) = app_repo();
    let mut req = android_request(&repo, &app);
    req.pr = pr_request(&repo, &app).pr;
    let wt = req.runs_root.join(run_id()).join("wt");
    let mut runner = PrRunner {
        inner: android_mock(),
        app: app.clone(),
        recorder_persisted_before_spawn: None,
        fail_core_spawn: false,
        planted_worktree_config: None,
        worktree_config_planted: false,
        fail_host_checkpoint: false,
    };
    let mock = &mut runner.inner;
    script_android_pr_preflight(mock, &repo, &wt, 37, false);
    script_fresh_build(mock, GRADLE);
    mock.expect_run("install -r -d", not_found(EMULATOR));
    for _ in 0..7 {
        script_silent_turn(mock, CmdOutput::success(NO_DEVICES));
    }
    mock.expect_run("du -sk", CmdOutput::success("4\n"));
    mock.expect_run("worktree remove --force", CmdOutput::success(""));

    let receipt = run(&mut runner, &req);

    assert_eq!(runner.inner.remaining(), 0, "{}", receipt.to_json());
    let next_action = refusal(&receipt).next_action.to_string();
    assert!(next_action.contains(BUILT_AGAIN_NEXT), "{next_action}");
    assert!(!receipt.to_json().contains(REUSED_NEXT));
}

// Writes Expo's edit during prebuild and keeps what package.json holds when Gradle starts.
fn expo_setup_seen_by_gradle(
    mock: &mut MockRunner,
    package: PathBuf,
) -> std::sync::Arc<std::sync::Mutex<String>> {
    let seen = std::sync::Arc::new(std::sync::Mutex::new(String::new()));
    let at_gradle = seen.clone();
    mock.observe = Some(Box::new(move |spec| match spec.label.as_str() {
        "expo-prebuild" => std::fs::write(&package, EXPO_SETUP_AFTER).unwrap(),
        "gradle-assemble" => {
            *at_gradle.lock().unwrap() = std::fs::read_to_string(&package).unwrap()
        }
        _ => {}
    }));
    seen
}

// Source: the first check of a fresh, committed Expo app must not fail on Expo's own edit of package.json,
// nor on pnpm writing pnpm-lock.yaml again because that file was put back.
#[test]
fn expo_setup_on_android_is_put_back_before_gradle_starts() {
    let check = Check::new();
    let package = check.app.join("package.json");
    std::fs::write(&package, EXPO_SETUP_BEFORE).unwrap();
    let mut mock = android_mock();
    let at_gradle = expo_setup_seen_by_gradle(&mut mock, package.clone());
    script_android_preflight(&mut mock, &check.repo, ONE_EMULATOR, EMULATOR);
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    mock.expect_run("ls-files", CmdOutput::success(""));
    mock.expect_run("check-ignore -q android/", CmdOutput::success(""));
    script_android_finite_build(&mut mock, PREBUILD, 5000, 0);
    script_android_gradle_build(&mut mock, GRADLE);
    script_android_launch_walk_teardown(&mut mock);

    let receipt = run(&mut mock, &check.req);

    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    assert_eq!(mock.remaining(), 0);
    assert_eq!(*at_gradle.lock().unwrap(), EXPO_SETUP_BEFORE);
    assert_eq!(receipt.outcomes["expo_setup"], EXPO_SETUP_PUT_BACK);
    assert_no_pnpm_exec_installs(&mock, &["expo-prebuild", "expo-start"]);
    assert_eq!(
        std::fs::read_to_string(&package).unwrap(),
        EXPO_SETUP_BEFORE
    );
}

// Source: only Expo's own setup is put back; the same bytes written by another command are that command's change.
#[test]
fn expo_setup_bytes_written_by_gradle_are_left_alone() {
    let check = Check::new();
    let package = check.app.join("package.json");
    std::fs::write(&package, EXPO_SETUP_BEFORE).unwrap();
    let mut mock = check.until_install();
    expo_setup_at(&mut mock, "gradle-assemble", &package);
    mock.expect_run(
        "install -r -d",
        CmdOutput::failed(1, "Failure [INSTALL_FAILED_INSUFFICIENT_STORAGE]"),
    );

    let receipt = check.fails(mock);

    assert!(!receipt.outcomes.contains_key("expo_setup"));
    assert_eq!(std::fs::read_to_string(&package).unwrap(), EXPO_SETUP_AFTER);
}

// Source: a pull request run starts from a fresh checkout every time, so Expo's setup runs in its worktree.
#[test]
fn expo_setup_in_a_pull_request_worktree_is_put_back_before_gradle_starts() {
    let (repo, app) = app_repo();
    std::fs::write(app.join("package.json"), EXPO_SETUP_BEFORE).unwrap();
    let mut req = android_request(&repo, &app);
    req.pr = pr_request(&repo, &app).pr;
    let wt = req.runs_root.join(run_id()).join("wt");
    let mut runner = PrRunner {
        inner: android_mock(),
        app: app.clone(),
        recorder_persisted_before_spawn: None,
        fail_core_spawn: false,
        planted_worktree_config: None,
        worktree_config_planted: false,
        fail_host_checkpoint: false,
    };
    let mock = &mut runner.inner;
    // The run removes its worktree at the end, so the file is read when Gradle starts.
    let at_gradle = expo_setup_seen_by_gradle(mock, wt.join("test-app/package.json"));
    script_android_pr_preflight(mock, &repo, &wt, 37, false);
    script_fresh_build(mock, GRADLE);
    mock.expect_run("install -r -d", not_found(EMULATOR));
    for _ in 0..7 {
        script_silent_turn(mock, CmdOutput::success(NO_DEVICES));
    }
    mock.expect_run("du -sk", CmdOutput::success("4\n"));
    mock.expect_run("worktree remove --force", CmdOutput::success(""));

    let receipt = run(&mut runner, &req);

    assert_eq!(runner.inner.remaining(), 0, "{}", receipt.to_json());
    assert_eq!(*at_gradle.lock().unwrap(), EXPO_SETUP_BEFORE);
    assert_eq!(receipt.outcomes["expo_setup"], EXPO_SETUP_PUT_BACK);
}
