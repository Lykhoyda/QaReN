// AI-583 F1/F4: a direct Gradle build on a borrowed Android device carries the native compile cap, gets one
// retry only when the cap itself broke the build, and never leaves the cap's folder behind.
use super::*;

const POLICY: &str =
    "priority nice 10; jobs 4 (build.jobs), set as org.gradle.workers.max over any value in the user's GRADLE_OPTS";

fn native_cap_log(name: &str) -> String {
    std::fs::read_to_string(
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("tests/fixtures/native-cap")
            .join(name),
    )
    .unwrap()
}

fn capped_request(repo: &Path, app: &Path) -> RunRequest {
    let mut req = android_request(repo, app);
    let config = std::fs::read_to_string(&req.config_path).unwrap();
    req.config_path = repo.join("capped-config.yaml");
    std::fs::write(&req.config_path, format!("{config}build:\n  jobs: 4\n")).unwrap();
    req
}

// Up to the Gradle build of a cold check: android/ is absent and generated first.
fn script_until_gradle(mock: &mut MockRunner, repo: &Path) {
    script_android_preflight(mock, repo, ONE_EMULATOR, EMULATOR);
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    mock.expect_run("ls-files", CmdOutput::success(""));
    mock.expect_run("check-ignore -q android/", CmdOutput::success(""));
    script_android_finite_build(mock, PREBUILD, 5000, 0);
}

// Apart from the passing build's 5001, so a test can advance the clock during the failed attempt only.
const FAILED_PID: i32 = 5002;

// A Gradle attempt that writes `log` to its build log and exits 1, its process group gone.
fn script_failed_gradle(mock: &mut MockRunner, log: &str) {
    mock.expect_spawn_piped_logging(GRADLE, FAILED_PID, log, 1);
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 16:00:00 2026"));
    mock.expect_run("ps", CmdOutput::success("qaren-build"));
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
}

fn gradle_calls(mock: &MockRunner) -> Vec<CmdSpec> {
    mock.calls
        .iter()
        .filter(|c| c.label == "gradle-assemble")
        .cloned()
        .collect()
}

fn cap_dir(req: &RunRequest, receipt: &Receipt) -> PathBuf {
    RunRecord::run_dir(&req.runs_root, &receipt.run_id)
        .join(qaren::adapters::android::NATIVE_CAP_DIR)
}

// G1: without a machine size there is no job number, so no script and the receipt says why.
#[test]
fn an_unknown_machine_size_builds_without_the_cap() {
    let (repo, app) = app_repo();
    let req = android_request(&repo, &app);
    let mut mock = android_mock();
    script_until_gradle(&mut mock, &repo);
    script_android_gradle_build(&mut mock, GRADLE);
    script_android_launch_walk_teardown(&mut mock);

    let receipt = run(&mut mock, &req);

    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    assert_eq!(mock.remaining(), 0);
    let gradle = &gradle_calls(&mock)[0];
    assert!(!gradle.args.iter().any(|a| a == "--init-script"));
    assert_eq!(
        receipt.outcomes["build_policy:gradle-assemble"],
        "priority nice 10; jobs uncapped (machine size unknown); native compile uncapped (machine size unknown)"
    );
}

// G2 after a failure, and G5: an app's own compile error is not the cap's, so it gets no retry.
#[test]
fn an_app_compile_error_is_not_retried_and_leaves_no_cap_folder() {
    let (repo, app) = app_repo();
    let req = capped_request(&repo, &app);
    let mut mock = android_mock();
    script_until_gradle(&mut mock, &repo);
    script_failed_gradle(&mut mock, &native_cap_log("compile-error.txt"));

    let receipt = run(&mut mock, &req);

    assert_eq!(
        receipt.failure.as_ref().unwrap().code,
        FailureCode::BuildFailed
    );
    assert_eq!(mock.remaining(), 0);
    assert_eq!(gradle_calls(&mock).len(), 1);
    assert!(!receipt.outcomes.contains_key("gradle_native_cap_retry"));
    assert!(!cap_dir(&req, &receipt).exists());
    assert_eq!(
        receipt.outcomes["build_policy:gradle-assemble"],
        format!("{POLICY}; native compile uncapped (the Gradle cap script did not run)")
    );
}

// R7: ninja refused QaReN's pool, so the one retry keeps the slot and drops the pool, from a new script.
#[test]
fn a_rejected_pool_is_retried_once_with_the_slot_only() {
    let (repo, app) = app_repo();
    let req = capped_request(&repo, &app);
    let mut mock = android_mock();
    script_until_gradle(&mut mock, &repo);
    script_failed_gradle(&mut mock, &native_cap_log("P3-pool-rejected.txt"));
    script_android_gradle_build(&mut mock, GRADLE);
    script_android_launch_walk_teardown(&mut mock);
    mock.advance_on = Some((format!("-p {FAILED_PID}"), 300_000));
    let reading = HostReading {
        load_1m: Some(2.0),
        cores: Some(8),
        pressure: Some(Pressure::Normal),
        swap_used_bytes: Some(0),
    };
    mock.scripted_host_readings = std::iter::repeat_n(Some(reading), 12).collect();

    let receipt = run(&mut mock, &req);

    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    assert_eq!(mock.remaining(), 0);
    let calls = gradle_calls(&mock);
    assert_eq!(calls.len(), 2);
    // The retry gets what the failed attempt left of one build limit, never a fresh one.
    let spent = mock
        .calls
        .iter()
        .filter(|c| c.rendered().contains(&format!("-p {FAILED_PID}")))
        .count() as u64
        * 300;
    assert!(spent > 0);
    assert_eq!(calls[1].timeout_seconds, calls[0].timeout_seconds - spent);
    // Both attempts' exit and host peak stay readable.
    assert!(receipt.outcomes["gradle-assemble (first attempt)"].starts_with("exit=Some(1)"));
    assert!(receipt.outcomes["gradle-assemble"].starts_with("exit=Some(0)"));
    assert!(receipt
        .outcomes
        .contains_key("build_host_peak:gradle-assemble (first attempt)"));
    assert!(receipt
        .outcomes
        .contains_key("build_host_peak:gradle-assemble"));
    let dir = cap_dir(&req, &receipt);
    for call in &calls {
        let at = call.args.iter().position(|a| a == "--init-script").unwrap();
        assert_eq!(
            Path::new(&call.args[at + 1]),
            dir.join("qaren-native-cap.gradle")
        );
    }
    assert!(!calls[0]
        .args
        .iter()
        .any(|a| a == "-Dqaren.nativeCap.pool=off"));
    assert_eq!(calls[1].args.last().unwrap(), "-Dqaren.nativeCap.pool=off");
    assert_eq!(
        receipt.outcomes["gradle_native_cap_retry"],
        "ninja did not accept QaReN's job pool"
    );
    // The folder is created exclusively, so the retry's script and marker are new ones.
    assert!(!dir.exists());
}

// R7b: Gradle blamed the script, so the one retry runs without it and the receipt says so.
#[test]
fn a_failing_script_is_retried_once_without_it() {
    let (repo, app) = app_repo();
    let req = capped_request(&repo, &app);
    let mut mock = android_mock();
    script_until_gradle(&mut mock, &repo);
    script_failed_gradle(&mut mock, &native_cap_log("P4-script-throws.txt"));
    script_android_gradle_build(&mut mock, GRADLE);
    script_android_launch_walk_teardown(&mut mock);

    let receipt = run(&mut mock, &req);

    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    assert_eq!(mock.remaining(), 0);
    let calls = gradle_calls(&mock);
    assert_eq!(calls.len(), 2);
    assert!(calls[0].args.iter().any(|a| a == "--init-script"));
    assert!(!calls[1]
        .args
        .iter()
        .any(|a| a == "--init-script" || a.starts_with("-Dqaren.nativeCap")));
    assert_eq!(
        receipt.outcomes["build_policy:gradle-assemble"],
        format!("{POLICY}; native compile uncapped (the cap script failed the build; retried once without it)")
    );
    assert!(!cap_dir(&req, &receipt).exists());
}

// A retry that fails too is the app's failure: still one retry, and the folder is gone.
#[test]
fn a_retry_that_fails_again_is_not_retried_again() {
    let (repo, app) = app_repo();
    let req = capped_request(&repo, &app);
    let mut mock = android_mock();
    script_until_gradle(&mut mock, &repo);
    script_failed_gradle(&mut mock, &native_cap_log("P3-pool-rejected.txt"));
    script_failed_gradle(&mut mock, &native_cap_log("P3-pool-rejected.txt"));

    let receipt = run(&mut mock, &req);

    assert_eq!(
        receipt.failure.as_ref().unwrap().code,
        FailureCode::BuildFailed
    );
    assert_eq!(mock.remaining(), 0);
    assert_eq!(gradle_calls(&mock).len(), 2);
    assert!(!cap_dir(&req, &receipt).exists());
}

// G2 after a cancel, and G6: a cancelled build is not retried.
#[test]
fn a_cancel_during_the_capped_build_is_not_retried_and_leaves_no_cap_folder() {
    let (repo, app) = app_repo();
    let req = capped_request(&repo, &app);
    let mut mock = android_mock();
    script_until_gradle(&mut mock, &repo);
    mock.expect_spawn_piped(GRADLE, 5001, "", None);
    mock.expect_run("ps", CmdOutput::success(LSTART));
    mock.expect_run("ps", CmdOutput::success("qaren-build"));
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n5001 5001 S\n"));
    mock.expect_run("ps -p 5001 -o lstart=", CmdOutput::success(LSTART));
    mock.expect_run("ps -p 5001 -o stat=", CmdOutput::success("S"));
    mock.expect_run("lstart=", CmdOutput::success(LSTART));
    mock.expect_run("stat=", CmdOutput::success("S"));
    mock.expect_run("/bin/kill -TERM -- -5001", CmdOutput::success(""));
    mock.expect_run("lstart=", CmdOutput::success(LSTART));
    mock.expect_run("stat=", CmdOutput::success("S"));
    mock.expect_run("/bin/kill -KILL -- -5001", CmdOutput::success(""));
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
    mock.cancel_after = Some(("-p 5001".into(), "received SIGINT".into()));

    let receipt = run(&mut mock, &req);

    assert_eq!(
        receipt.failure.as_ref().unwrap().code,
        FailureCode::RunCancelled
    );
    assert_eq!(mock.remaining(), 0);
    assert_eq!(gradle_calls(&mock).len(), 1);
    assert!(!receipt.outcomes.contains_key("gradle_native_cap_retry"));
    assert!(!cap_dir(&req, &receipt).exists());
}
