// `qaren check --no-build`: the run refuses instead of building (QARE-945 part B, rows B-R1, B-R2, B-G1, B-G2, B-G3).
use super::*;
use qaren::buildplan::{self, BuildDecision};

const NEXT: &str = "run the same check once without --no-build; QaReN then builds and stores the app, and later runs with --no-build reuse it";

fn rendered(mock: &MockRunner) -> Vec<String> {
    mock.calls.iter().map(|c| c.rendered()).collect()
}

fn refusal(receipt: &Receipt) -> &qaren::failure::Failure {
    assert_eq!(
        receipt.result,
        ReceiptResult::Refused,
        "{}",
        receipt.to_json()
    );
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.code, FailureCode::NativeBuildRequired);
    assert_eq!(failure.phase, "build_decision");
    failure
}

// B-R1 and B-G3: with no stored build, an Android check refuses before any build, install or app stop, and releases the lease.
#[test]
fn an_android_check_with_no_stored_build_refuses_before_building() {
    let (repo, app) = app_repo();
    let mut req = android_request(&repo, &app);
    req.no_build = true;
    let mut mock = android_mock();
    script_android_preflight(&mut mock, &repo, ONE_EMULATOR, EMULATOR);
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    mock.expect_run("ls-files", CmdOutput::success(""));

    let receipt = run(&mut mock, &req);

    let failure = refusal(&receipt);
    assert_eq!(
        failure.detail.to_string(),
        "--no-build: this run needs a clean native build: no native cache state recorded for this worktree/app; compatibility is unprovable"
    );
    assert_eq!(failure.next_action.to_string(), NEXT);
    assert_eq!(
        receipt.build.as_ref().unwrap().decision,
        BuildDecision::Clean
    );
    assert_eq!(mock.remaining(), 0);
    assert!(!labels(&mock)
        .iter()
        .any(|l| l == "expo-prebuild" || l == "gradle-assemble"));
    assert!(!rendered(&mock)
        .iter()
        .any(|c| c.contains(" install -r") || c.contains("force-stop")));
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    let record = RunRecord::load(&req.runs_root, &receipt.run_id).unwrap();
    assert!(record.resources.build_lock.is_none());
    assert!(!req.lock_root.join("native-build-android").exists());
}

// B-R2: the same on iOS, with no `expo run:ios`, and the next step still names running without the flag.
#[test]
fn an_ios_check_with_no_stored_build_refuses_and_says_to_run_once_without_the_flag() {
    let (repo, app) = app_repo();
    let mut req = request(&repo, &app, 30);
    req.no_build = true;
    let mut mock = MockRunner::new();
    script_preflight(&mut mock, &repo);
    common::script_ios_deps(&mut mock);
    script_non_dev_probe(&mut mock);
    mock.expect_run("ls-files", CmdOutput::success(""));
    common::script_xcode(&mut mock);

    let receipt = run(&mut mock, &req);

    let failure = refusal(&receipt);
    assert_eq!(
        failure.next_action.to_string(),
        format!("qaren cleanup {} --json; then {NEXT}", receipt.run_id)
    );
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    assert_eq!(mock.remaining(), 0);
    let calls = rendered(&mock);
    assert!(
        !calls
            .iter()
            .any(|c| c.contains("expo run:ios") && !c.ends_with("expo run:ios --help")),
        "{calls:#?}"
    );
    assert!(!req.lock_root.join("native-build-ios").exists());
}

// B-G1: a matching stored build runs as it would without the flag.
#[test]
fn an_android_check_with_a_matching_stored_build_passes_with_the_flag() {
    let (repo, app) = app_repo();
    let mut req = android_request(&repo, &app);
    let mut mock = android_mock();
    script_android_preflight(&mut mock, &repo, ONE_EMULATOR, EMULATOR);
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    mock.expect_run("ls-files", CmdOutput::success(""));
    mock.expect_run("check-ignore -q android/", CmdOutput::success(""));
    script_android_finite_build(&mut mock, PREBUILD, 5000, 0);
    script_android_gradle_build(&mut mock, GRADLE);
    script_android_launch_walk_teardown(&mut mock);
    let first = run(&mut mock, &req);
    assert_eq!(first.result, ReceiptResult::Pass, "{:?}", first.failure);

    req.runs_root = repo.join("runs-2");
    req.no_build = true;
    let mut mock = android_mock();
    script_android_preflight(&mut mock, &repo, ONE_EMULATOR, EMULATOR);
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    mock.expect_run("ls-files", CmdOutput::success(""));
    script_android_reuse_walk_teardown(&mut mock);

    let second = run(&mut mock, &req);

    assert_eq!(second.result, ReceiptResult::Pass, "{:?}", second.failure);
    assert_eq!(second.build.unwrap().decision, BuildDecision::Reuse);
    assert_eq!(mock.remaining(), 0);
}

// B-G2: a stored build this run may not use is refused with the decision's own reason and evidence.
// `build.strategy: clean` is a `prepare` scenario setting that `check` cannot set, so the plan's row
// uses a build stored for another worktree, the case of a copied checkout.
#[test]
fn a_build_stored_for_another_worktree_is_refused_with_its_reason_and_evidence() {
    let (repo, app) = app_repo();
    let mut req = android_request(&repo, &app);
    let mut mock = android_mock();
    script_android_preflight(&mut mock, &repo, ONE_EMULATOR, EMULATOR);
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    mock.expect_run("ls-files", CmdOutput::success(""));
    mock.expect_run("check-ignore -q android/", CmdOutput::success(""));
    script_android_finite_build(&mut mock, PREBUILD, 5000, 0);
    script_android_gradle_build(&mut mock, GRADLE);
    script_android_launch_walk_teardown(&mut mock);
    let first = run(&mut mock, &req);
    assert_eq!(first.result, ReceiptResult::Pass, "{:?}", first.failure);
    let state_path = buildplan::state_path(&repo, "android", "com.rndevagent.testapp");
    let mut state: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&state_path).unwrap()).unwrap();
    state["worktree_root"] = serde_json::json!("/work/other-checkout");
    std::fs::write(&state_path, state.to_string()).unwrap();

    req.runs_root = repo.join("runs-2");
    req.no_build = true;
    let mut mock = android_mock();
    script_android_preflight(&mut mock, &repo, ONE_EMULATOR, EMULATOR);
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    mock.expect_run("ls-files", CmdOutput::success(""));

    let receipt = run(&mut mock, &req);

    let failure = refusal(&receipt);
    assert_eq!(
        failure.detail.to_string(),
        "--no-build: this run needs a clean native build: native cache state is bound to a different worktree; refusing cross-worktree reuse"
    );
    let evidence: Vec<String> = failure.evidence.iter().map(|e| e.to_string()).collect();
    assert_eq!(
        evidence,
        vec![format!(
            "recorded worktree /work/other-checkout, current {}",
            repo.display()
        )]
    );
    assert_eq!(mock.remaining(), 0);
    assert!(!labels(&mock)
        .iter()
        .any(|l| l == "expo-prebuild" || l == "gradle-assemble"));
}
