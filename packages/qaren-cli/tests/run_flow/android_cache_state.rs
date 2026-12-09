use super::*;
use qaren::buildplan::{self, BuildDecision};
use qaren::receipt::Receipt;
use std::{fs, process::Command};

const APP_ID: &str = "com.rndevagent.testapp";

fn android_cache_check(req: &RunRequest) -> MockRunner {
    android_cache_check_with_inputs(req, "")
}

fn android_cache_check_with_inputs(req: &RunRequest, tracked_files: &str) -> MockRunner {
    let mut mock = android_mock();
    let repo = req.project_root.parent().unwrap();
    script_android_preflight(&mut mock, repo, ONE_EMULATOR, EMULATOR);
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    mock.expect_run("ls-files", CmdOutput::success(tracked_files));
    mock
}

fn script_clean_android_build(mock: &mut MockRunner, native_dir_missing: bool) {
    if native_dir_missing {
        mock.expect_run("check-ignore -q android/", CmdOutput::success(""));
    }
    script_android_finite_build(mock, PREBUILD, 5000, 0);
    script_android_finite_build(mock, GRADLE, 5001, 0);
    script_android_launch_walk_teardown(mock);
}

fn build_cached_android_apk(req: &RunRequest) -> Receipt {
    let mut mock = android_cache_check(req);
    script_clean_android_build(&mut mock, true);
    let receipt = run(&mut mock, req);
    assert_completed(&mock, &receipt);
    receipt
}

fn assert_completed(mock: &MockRunner, receipt: &Receipt) {
    assert_eq!(receipt.result, ReceiptResult::Pass, "{}", receipt.to_json());
    assert_eq!(mock.remaining(), 0);
}

fn assert_no_native_build(mock: &MockRunner) {
    assert!(!mock.calls.iter().any(|call| matches!(
        call.label.as_str(),
        "expo-prebuild" | "gradle-assemble" | "expo-run-android"
    )));
}

fn git(repo: &Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .current_dir(repo)
        .args(args)
        .output()
        .unwrap();
    assert!(output.status.success(), "git {args:?}: {output:?}");
    String::from_utf8(output.stdout).unwrap()
}

// A real git clean must not separate the Android state from the APK it describes.
#[test]
fn android_check_reuses_after_git_clean_of_untracked_files() {
    let (repo, app) = app_repo();
    let mut req = android_request(&repo, &app);
    git(&repo, &["init", "-q"]);
    fs::write(repo.join(".git/info/exclude"), "artifacts/\n/.locks/\n").unwrap();
    git(&repo, &["add", "-A"]);
    git(
        &repo,
        &[
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@example.invalid",
            "-c",
            "commit.gpgsign=false",
            "commit",
            "-qm",
            "fixture",
        ],
    );
    build_cached_android_apk(&req);
    let state_path = buildplan::state_path(&repo, "android", APP_ID);
    let apk = common::native_cache_state(&state_path)
        .artifact
        .unwrap()
        .path;

    let removed = git(&repo, &["clean", "-fd"]);
    assert!(
        apk.is_file(),
        "the app's exclusion keeps the APK: {removed}"
    );
    assert!(req.config_path.is_file() && req.plan_file.is_file());
    assert!(
        state_path.is_file(),
        "git clean discarded the cache state: {removed}"
    );
    assert!(
        !git(&repo, &["status", "--porcelain", "--untracked-files=all"])
            .contains(".qaren/native-cache/")
    );

    req.runs_root = repo.join("runs-after-clean");
    let mut mock = android_cache_check(&req);
    script_android_reuse_walk_teardown(&mut mock);
    let second = run(&mut mock, &req);
    assert_completed(&mock, &second);
    assert_eq!(second.build.unwrap().decision, BuildDecision::Reuse);
    assert_eq!(second.outcomes["native_cache_state_source"], "recorded");
    assert_no_native_build(&mock);
}

const RECORD: &str = "native-cache-state.json";
const MISSING_REASON: &str =
    "no native cache state recorded for this worktree/app; compatibility is unprovable";

fn build_then_remove_state(repo: &Path, req: &mut RunRequest) -> (PathBuf, PathBuf) {
    build_cached_android_apk(req);
    let state_path = buildplan::state_path(repo, "android", APP_ID);
    let apk = common::native_cache_state(&state_path)
        .artifact
        .unwrap()
        .path;
    fs::remove_file(&state_path).unwrap();
    req.runs_root = repo.join("runs-after-state-loss");
    (state_path, apk)
}

// A missing state must not discard a compatible, content-verified APK.
#[test]
fn android_check_rebuilds_a_lost_cache_state_from_the_artifact_record() {
    let (repo, app) = app_repo();
    let mut req = android_request(&repo, &app);
    let (state_path, apk) = build_then_remove_state(&repo, &mut req);
    let record = apk.with_file_name(RECORD);
    let mut mock = android_cache_check(&req);
    if record.is_file() {
        script_android_reuse_walk_teardown(&mut mock);
    } else {
        script_clean_android_build(&mut mock, false);
    }

    let receipt = run(&mut mock, &req);

    assert_completed(&mock, &receipt);
    let build = receipt.build.unwrap();
    assert_eq!(build.decision, BuildDecision::Reuse, "{}", build.reason);
    assert_eq!(
        receipt.outcomes["native_cache_state_source"],
        "reconstructed"
    );
    assert!(build.evidence[0].starts_with("native cache state was missing; rebuilt in memory"));
    assert!(build.evidence[0].contains(record.to_string_lossy().as_ref()));
    assert!(adb_calls(&mock).contains(&format!("-s {EMULATOR} install -r -d {}", apk.display())));
    assert!(!state_path.exists());
    assert_no_native_build(&mock);
}

// Fresh install must reset app data but keep a native cache hit after state loss.
#[test]
fn android_fresh_install_after_state_loss_reinstalls_the_cached_apk_without_a_build() {
    let (repo, app) = app_repo();
    let mut req = android_request(&repo, &app);
    let (_, apk) = build_then_remove_state(&repo, &mut req);
    req.fresh_install = true;
    let mut mock = android_mock();
    script_android_preflight(&mut mock, &repo, ONE_EMULATOR, EMULATOR);
    script_android_admission(&mut mock, "clear");
    android_package_list(&mut mock, APP_PACKAGE_LISTED);
    let uninstall = format!("-s {EMULATOR} uninstall {APP_ID}");
    mock.expect_run(&uninstall, CmdOutput::success("Success\n"));
    android_package_list(&mut mock, "");
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    mock.expect_run("ls-files", CmdOutput::success(""));
    if apk.with_file_name(RECORD).is_file() {
        script_android_launch_walk_teardown(&mut mock);
    } else {
        script_clean_android_build(&mut mock, false);
    }

    let receipt = run(&mut mock, &req);

    assert_completed(&mock, &receipt);
    assert_eq!(receipt.build.unwrap().decision, BuildDecision::Reuse);
    assert_eq!(receipt.outcomes["fresh_install"], "proven_absent");
    let install = format!("-s {EMULATOR} install -r -d {}", apk.display());
    let calls = adb_calls(&mock);
    assert!(
        calls.iter().position(|c| c == &uninstall).unwrap()
            < calls.iter().position(|c| c == &install).unwrap()
    );
    assert_no_native_build(&mock);
}

// A cold cache keeps the decision's reason and explains why no recovery applied.
#[test]
fn android_missing_state_without_a_record_names_why_it_builds_clean() {
    let (repo, app) = app_repo();
    let receipt = build_cached_android_apk(&android_request(&repo, &app));
    let build = receipt.build.unwrap();
    assert_eq!(build.decision, BuildDecision::Clean);
    assert_eq!(build.reason.to_string(), MISSING_REASON);
    assert!(
        build
            .evidence
            .first()
            .is_some_and(|e| e.ends_with("no-retained-artifact")),
        "{:?}",
        build.evidence
    );
    assert_eq!(
        receipt.outcomes["native_cache_state_source"],
        "missing (no-retained-artifact)"
    );
}

// The APK and its recovery record have the same generation lifetime, without provenance.
#[test]
fn android_build_keeps_its_cache_record_beside_the_apk() {
    let (repo, app) = app_repo();
    build_cached_android_apk(&android_request(&repo, &app));
    let state = common::native_cache_state(&buildplan::state_path(&repo, "android", APP_ID));
    let apk = state.artifact.as_ref().unwrap();
    let saved = common::native_cache_state(&apk.path.with_file_name(RECORD));
    assert_eq!(state.generated_native_dirs, ["android"]);
    let mut expected = state;
    expected.generated_native_dirs.clear();
    assert_eq!(
        serde_json::to_value(saved).unwrap(),
        serde_json::to_value(expected).unwrap()
    );
}

// A corrupt cached APK cannot establish provenance for an existing generated dir.
#[test]
fn a_rebuilt_cache_state_never_vouches_for_the_generated_android_dir() {
    let (repo, app) = app_repo();
    let mut req = android_request(&repo, &app);
    let (_, apk) = build_then_remove_state(&repo, &mut req);
    assert!(app.join("android").is_dir());
    fs::write(&apk, b"damaged APK").unwrap();
    let record_path = apk.with_file_name(RECORD);
    if record_path.is_file() {
        let mut record = common::native_cache_state(&record_path);
        record.generated_native_dirs = vec!["android".into()];
        buildplan::save_json(&record_path, &record).unwrap();
    }
    let mut mock = android_cache_check(&req);
    script_clean_android_build(&mut mock, false);

    let receipt = run(&mut mock, &req);

    assert_completed(&mock, &receipt);
    let build = receipt.build.unwrap();
    assert_eq!(build.decision, BuildDecision::Clean);
    assert!(build.regenerate_native_dir, "{}", build.reason);
    assert!(labels(&mock).contains(&"expo-prebuild".to_string()));
    assert_eq!(
        receipt.outcomes["native_cache_state_source"],
        "reconstructed"
    );
}

// A failed withdrawal removes the primary state; a retained older APK cannot bless the next build.
#[test]
fn a_failed_provenance_withdrawal_never_turns_a_record_into_an_incremental_build() {
    let (repo, app) = app_repo();
    let mut req = android_request(&repo, &app);
    build_cached_android_apk(&req);
    let mut state = common::native_cache_state(&buildplan::state_path(&repo, "android", APP_ID));
    let apk = state.artifact.as_mut().unwrap();
    let source_generation = apk.path.parent().unwrap();
    // The state and bucket names fit the filesystem, but the atomic state-save suffix does not.
    let long_app_id = format!("com.{}", "a".repeat(234));
    let bucket = buildplan::android_artifact_bucket(&repo, &long_app_id, &state.fingerprint);
    fs::create_dir_all(&bucket).unwrap();
    let generation = bucket.join(source_generation.file_name().unwrap());
    fs::rename(source_generation, &generation).unwrap();
    apk.path = generation.join(apk.path.file_name().unwrap());
    state.app_id = long_app_id.clone();
    let state_path = buildplan::state_path(&repo, "android", &long_app_id);
    let record_path = generation.join(RECORD);
    fs::write(&state_path, serde_json::to_vec(&state).unwrap()).unwrap();
    buildplan::save_json(&record_path, &state).unwrap();
    assert_eq!(
        buildplan::save_json(&state_path, &state)
            .unwrap_err()
            .raw_os_error(),
        Some(libc::ENAMETOOLONG)
    );
    let config = fs::read_to_string(&req.config_path).unwrap();
    fs::write(&req.config_path, config.replace(APP_ID, &long_app_id)).unwrap();

    req.runs_root = repo.join("runs-withdrawal");
    let mut mock = android_cache_check_with_inputs(&req, "test-app/package.json\0");
    script_android_finite_build(&mut mock, PREBUILD, 5000, 1);
    let withdrawal = run(&mut mock, &req);
    assert_eq!(withdrawal.failure.unwrap().code, FailureCode::BuildFailed);
    assert_eq!(mock.remaining(), 0);
    assert!(withdrawal.outcomes["native_cache_state_withdrawal"]
        .contains("removed the native cache state instead"));
    assert!(!state_path.exists());
    assert!(record_path.is_file() && app.join("android").is_dir());

    fs::write(
        app.join("package.json"),
        br#"{"name":"cache-fixture","version":"2.0.0"}"#,
    )
    .unwrap();
    req.runs_root = repo.join("runs-after-withdrawal");
    let mut mock = android_cache_check_with_inputs(&req, "test-app/package.json\0");
    script_android_finite_build(&mut mock, PREBUILD, 5000, 1);
    let next = run(&mut mock, &req);
    assert_eq!(next.failure.unwrap().code, FailureCode::BuildFailed);
    assert_eq!(mock.remaining(), 0);
    let build = next.build.unwrap();
    assert_eq!(build.decision, BuildDecision::Clean);
    assert!(build.regenerate_native_dir, "{}", build.reason);
    assert_eq!(
        next.outcomes["native_cache_state_source"],
        "missing (no-retained-artifact)"
    );
}
