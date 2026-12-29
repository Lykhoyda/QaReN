use super::*;
use qaren::buildplan::{self, BuildDecision, NativeCacheState, StateStatus};

const FILES: &str = "test-app/app.config.ts\0";
const CONFIG: &str = "export default () => ({ extra: { flavor: process.env.FLAVOR } });\n";
const CANARY: &str = "private-config-failure-canary";

#[derive(Clone, Copy)]
enum Evaluation {
    Hashes(&'static str, &'static str),
    Unavailable,
}
const STABLE: Evaluation = Evaluation::Hashes("aaaa", "bbbb");

fn dynamic_app() -> (common::TempRepo, PathBuf) {
    let (repo, app) = app_repo();
    std::fs::write(app.join("app.config.ts"), CONFIG).unwrap();
    (repo, app)
}

fn script_fingerprint(mock: &mut MockRunner, evaluation: Evaluation) {
    mock.expect_run("ls-files", CmdOutput::success(FILES));
    mock.expect_run(
        "require.resolve",
        CmdOutput::success(common::EXPO_FINGERPRINT_CLI),
    );
    let (expo, ci) = match evaluation {
        Evaluation::Hashes(expo, ci) => (expo, ci),
        Evaluation::Unavailable => ("aaaa", "bbbb"),
    };
    for (index, hash) in [expo, ci].into_iter().enumerate() {
        let output = if index == 0 && matches!(evaluation, Evaluation::Unavailable) {
            CmdOutput::failed(1, CANARY)
        } else {
            CmdOutput::success(
                &serde_json::json!({
                    "hash": hash,
                    "sources": [{
                        "type": "contents",
                        "id": "expoConfig",
                        "contents": serde_json::json!({"extra": {"key": CANARY}}).to_string(),
                    }]
                })
                .to_string(),
            )
        };
        mock.expect_run("fingerprint:generate", output);
    }
}

fn script_prepare(
    mock: &mut MockRunner,
    repo: &Path,
    app: &Path,
    evaluation: Evaluation,
    build: bool,
) {
    script_android_preflight(mock, repo, ONE_EMULATOR, EMULATOR);
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    script_fingerprint(mock, evaluation);
    if build {
        if !app.join("android").exists() {
            mock.expect_run("check-ignore -q android/", CmdOutput::success(""));
        }
        script_android_finite_build(mock, PREBUILD, 5000, 0);
        script_android_finite_build(mock, GRADLE, 5001, 0);
        script_fingerprint(mock, evaluation);
        script_android_launch(mock, 0);
    } else {
        script_android_reuse_launch(mock, 0);
    }
    script_android_app_tick(mock, CmdOutput::success("4242\n"));
}

fn script_walk(mock: &mut MockRunner) {
    script_drift_status(mock);
    mock.expect_spawn_piped("walk.js", 9000, &pass_stdout(), Some(0));
    script_core_identity(mock);
    script_drift_status(mock);
    mock.expect_run("git", CmdOutput::success(&"b".repeat(40)));
    mock.expect_run(
        "git",
        CmdOutput::success("?? test-app/.qaren/config.yaml\0?? test-app/plan.md\0"),
    );
    script_android_app_identity(mock, 4242, &hex_sha256(b"built apk"));
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n6000 6000 S\n"));
    script_metro_teardown(mock, EMULATOR, None);
    script_borrowed_release(mock, false);
}

fn script_failed_ready_teardown(mock: &mut MockRunner) {
    script_metro_teardown(mock, EMULATOR, None);
    mock.expect_run("adb version", CmdOutput::success(ADB_CLIENT_41));
    common::script_reverse_removed(mock);
}

fn state(repo: &Path) -> NativeCacheState {
    match buildplan::load_state(repo, "android", "com.rndevagent.testapp") {
        StateStatus::Loaded(state) => *state,
        other => panic!("expected recorded build: {other:?}"),
    }
}

fn seed_build(
    repo: &Path,
    app: &Path,
    req: &RunRequest,
    plan: Evaluation,
    recheck: Evaluation,
) -> qaren::receipt::Receipt {
    let mut mock = android_mock();
    script_prepare(&mut mock, repo, app, plan, true);
    script_fingerprint(&mut mock, recheck);
    script_walk(&mut mock);
    let receipt = run(&mut mock, req);
    assert_eq!(receipt.result, ReceiptResult::Pass, "{}", receipt.to_json());
    assert_eq!(mock.remaining(), 0);
    assert!(!receipt.to_json().contains(CANARY));
    receipt
}

#[test]
fn dynamic_android_build_is_reused_then_a_ci_config_change_rebuilds() {
    let (repo, app) = dynamic_app();
    let mut req = android_request(&repo, &app);
    seed_build(&repo, &app, &req, STABLE, STABLE);
    assert_eq!(state(&repo).fingerprint_parts["expo-ci"], "expo:bbbb");

    req.runs_root = repo.join("runs-2");
    let mut mock = android_mock();
    mock.advance_on = Some(("fingerprint:generate".into(), 17));
    script_prepare(&mut mock, &repo, &app, STABLE, false);
    script_fingerprint(&mut mock, STABLE);
    script_walk(&mut mock);
    let (second, events) = run_with_events(&mut mock, &req);
    assert_eq!(second.result, ReceiptResult::Pass, "{}", second.to_json());
    // E1's public receipt/event contract also applies to Android's two evaluations.
    for prefix in ["plan", "verify"] {
        let mut sum = 0;
        for part in ["total", "list", "expo", "toolchain", "hash"] {
            let key = format!("{prefix}_fp_{part}");
            let ms = second.timings_ms[&key];
            assert_eq!(events.last().unwrap()["payload"]["timingsMs"][&key], ms);
            if part != "total" {
                sum += ms;
            }
        }
        assert_eq!(second.timings_ms[&format!("{prefix}_fp_expo")], 34);
        assert!(sum <= second.timings_ms[&format!("{prefix}_fp_total")]);
    }
    assert!(!events.iter().any(|event| {
        event["event"] == "cmd"
            && event["payload"]["label"]
                .as_str()
                .is_some_and(|label| label.starts_with("expo-fingerprint"))
    }));
    assert_eq!(
        second.build.as_ref().unwrap().decision,
        BuildDecision::Reuse
    );
    assert_eq!(mock.remaining(), 0);
    assert!(!labels(&mock)
        .iter()
        .any(|label| label == "expo-prebuild" || label == "gradle-assemble"));
    assert_eq!(
        labels(&mock)
            .iter()
            .filter(|label| *label == "adb-install")
            .count(),
        1
    );

    req.runs_root = repo.join("runs-3");
    let changed = Evaluation::Hashes("aaaa", "cccc");
    let third = seed_build(&repo, &app, &req, changed, changed);
    assert_eq!(
        third.outcomes["build_policy:expo-prebuild"],
        "priority nice 10; jobs none"
    );
    let plan = third.build.unwrap();
    assert_eq!(plan.decision, BuildDecision::Clean);
    assert!(plan.regenerate_native_dir);
    assert!(
        plan.evidence
            .iter()
            .any(|line| line.contains("native inputs changed: expo-ci")),
        "{:?}",
        plan.evidence
    );
}

#[test]
fn dynamic_android_upgrade_from_a_manifest_only_build_regenerates() {
    let (repo, app) = dynamic_app();
    let mut req = android_request(&repo, &app);
    // This is the state shape written before evaluated Android config was bound.
    seed_build(
        &repo,
        &app,
        &req,
        Evaluation::Unavailable,
        Evaluation::Unavailable,
    );
    let recorded = state(&repo);
    assert_eq!(
        recorded.fingerprint_parts.keys().collect::<Vec<_>>(),
        ["rnfp"]
    );
    assert_eq!(recorded.generated_native_dirs, ["android"]);
    req.runs_root = repo.join("runs-upgrade");
    let receipt = seed_build(&repo, &app, &req, STABLE, STABLE);
    let plan = receipt.build.unwrap();
    assert_eq!(plan.decision, BuildDecision::Clean);
    assert!(plan.regenerate_native_dir);
    assert!(
        plan.reason
            .contains("the recorded build has no value for expo"),
        "{}",
        plan.reason
    );
}

#[test]
fn dynamic_android_late_evaluation_keeps_the_plan_time_build_identity() {
    let (repo, app) = dynamic_app();
    let mut req = android_request(&repo, &app);
    let first = seed_build(&repo, &app, &req, Evaluation::Unavailable, STABLE);
    let recorded = state(&repo);
    assert_eq!(recorded.fingerprint, first.build.unwrap().fingerprint);
    // The plan-time identity: the rnfp part alone, with the emulator's ABI mixed in.
    let rnfp_only = qaren::fingerprint::NativeFingerprint {
        value: recorded.fingerprint_parts["rnfp"].clone(),
        file_count: 0,
        native_dir_in_candidate: false,
        complete: false,
        incompleteness: vec![],
        parts: Default::default(),
        timings: Default::default(),
        expo_unavailable: None,
        ios_compiler: None,
    };
    assert_eq!(
        recorded.fingerprint,
        rnfp_only.with_android_abi(Some("x86_64")).value
    );
    assert_eq!(
        recorded.fingerprint_parts.keys().collect::<Vec<_>>(),
        ["rnfp"]
    );
    assert_eq!(first.outcomes["fingerprint_complete"], "false");
    req.runs_root = repo.join("runs-late");
    let next = seed_build(&repo, &app, &req, STABLE, STABLE);
    assert_eq!(next.build.unwrap().decision, BuildDecision::Clean);
}

#[test]
fn dynamic_android_recheck_recovers_one_unavailable_evaluation() {
    let (repo, app) = dynamic_app();
    let req = android_request(&repo, &app);
    let mut mock = android_mock();
    script_prepare(&mut mock, &repo, &app, STABLE, true);
    script_fingerprint(&mut mock, Evaluation::Unavailable);
    script_fingerprint(&mut mock, STABLE);
    script_walk(&mut mock);
    let receipt = run(&mut mock, &req);
    assert_eq!(receipt.result, ReceiptResult::Pass, "{}", receipt.to_json());
    assert_eq!(mock.remaining(), 0);
    assert_eq!(
        mock.calls
            .iter()
            .filter(|c| c.label == "expo-fingerprint" || c.label == "expo-fingerprint-ci")
            .count(),
        8
    );
    assert_eq!(state(&repo).fingerprint_parts["expo"], "expo:aaaa");
}

// An app config that cannot be read right after Gradle must not cost the build: it is stored after the launch, unless
// something has replaced Gradle's output by then.
#[test]
fn dynamic_android_build_is_stored_after_the_launch_when_the_first_recheck_is_unavailable() {
    for replaced in [false, true] {
        let (repo, app) = dynamic_app();
        let mut req = android_request(&repo, &app);
        let mut mock = android_mock();
        script_android_preflight(&mut mock, &repo, ONE_EMULATOR, EMULATOR);
        mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
        script_fingerprint(&mut mock, STABLE);
        mock.expect_run("check-ignore -q android/", CmdOutput::success(""));
        script_android_finite_build(&mut mock, PREBUILD, 5000, 0);
        script_android_finite_build(&mut mock, GRADLE, 5001, 0);
        script_fingerprint(&mut mock, Evaluation::Unavailable);
        script_fingerprint(&mut mock, Evaluation::Unavailable);
        script_android_launch(&mut mock, 0);
        script_android_app_tick(&mut mock, CmdOutput::success("4242\n"));
        script_fingerprint(&mut mock, STABLE);
        script_walk(&mut mock);
        let path = cache_record(&repo);
        let state_file = path.clone();
        let build_output = app.join("android/app/build/outputs/apk/debug/app-debug.apk");
        mock.observe = Some(Box::new(move |spec| {
            if spec.label == "adb-install" {
                assert!(!state_file.exists());
                if replaced {
                    std::fs::write(&build_output, b"replacement apk").unwrap();
                }
            }
        }));

        let receipt = run(&mut mock, &req);

        assert_eq!(receipt.result, ReceiptResult::Pass, "{}", receipt.to_json());
        assert_eq!(mock.remaining(), 0);
        assert!(!receipt.to_json().contains(CANARY));
        let stored = &receipt.outcomes["artifact_cache"];
        if replaced {
            assert!(
                stored.contains("differs from the verified build"),
                "{stored}"
            );
            assert!(!path.exists());
            continue;
        }
        assert!(
            stored.starts_with("cached the built dev client"),
            "{stored}"
        );

        req.runs_root = repo.join("runs-next");
        let mut mock = android_mock();
        script_prepare(&mut mock, &repo, &app, STABLE, false);
        script_fingerprint(&mut mock, STABLE);
        script_walk(&mut mock);
        let next = run(&mut mock, &req);
        assert_eq!(next.build.unwrap().decision, BuildDecision::Reuse);
        assert_eq!(mock.remaining(), 0);
    }
}

// The plan could not read the app config, so the stored build can never be reused and the text must not promise it.
#[test]
fn dynamic_android_install_failure_without_a_complete_fingerprint_promises_no_reuse() {
    let (repo, app) = dynamic_app();
    let req = android_request(&repo, &app);
    let mut mock = android_mock();
    script_android_preflight(&mut mock, &repo, ONE_EMULATOR, EMULATOR);
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    script_fingerprint(&mut mock, Evaluation::Unavailable);
    mock.expect_run("check-ignore -q android/", CmdOutput::success(""));
    script_android_finite_build(&mut mock, PREBUILD, 5000, 0);
    script_android_finite_build(&mut mock, GRADLE, 5001, 0);
    script_fingerprint(&mut mock, STABLE);
    script_lock_read(&mut mock, POWER, WINDOW_POLICY);
    mock.expect_run(
        "install -r -d",
        CmdOutput::failed(1, "Failure [INSTALL_FAILED_INSUFFICIENT_STORAGE]"),
    );

    let receipt = run(&mut mock, &req);

    assert_eq!(mock.remaining(), 0);
    let next_action = receipt.failure.unwrap().next_action.to_string();
    assert!(
        next_action.contains("the next run builds the app again"),
        "{next_action}"
    );
}

#[test]
fn dynamic_android_rejected_apk_that_was_never_stored_is_not_called_cached() {
    let (repo, app) = dynamic_app();
    let req = android_request(&repo, &app);
    let mut mock = android_mock();
    script_android_preflight(&mut mock, &repo, ONE_EMULATOR, EMULATOR);
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    script_fingerprint(&mut mock, STABLE);
    mock.expect_run("check-ignore -q android/", CmdOutput::success(""));
    script_android_finite_build(&mut mock, PREBUILD, 5000, 0);
    script_android_finite_build(&mut mock, GRADLE, 5001, 0);
    script_fingerprint(&mut mock, Evaluation::Unavailable);
    script_fingerprint(&mut mock, Evaluation::Unavailable);
    script_lock_read(&mut mock, POWER, WINDOW_POLICY);
    mock.expect_run(
        "install -r -d",
        CmdOutput::failed(1, "Failure [INSTALL_PARSE_FAILED_NOT_APK]"),
    );

    let receipt = run(&mut mock, &req);

    assert_eq!(mock.remaining(), 0);
    let failure = receipt.failure.unwrap();
    assert!(
        failure.detail.starts_with("built dev client"),
        "{failure:?}"
    );
    assert_eq!(
        failure.next_action.to_string(),
        format!(
            "qaren cleanup {} --json; the next run builds the app again; if that build is rejected too, check the app's signing and ABI settings",
            receipt.run_id
        )
    );
}

// A phone run that builds for arm64-v8a, up to the recheck.
fn script_phone_prepare(mock: &mut MockRunner, repo: &Path, app: &Path) {
    android_until_borrow(repo, mock);
    script_phone_borrow(mock, PHONE_BESIDE_OFFLINE_EMULATOR);
    script_android_after_borrow(mock, repo);
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    script_fingerprint(mock, STABLE);
    // A generated android/ dir from an earlier build for another ABI is kept: the inputs are the same.
    if !app.join("android").exists() {
        mock.expect_run("check-ignore -q android/", CmdOutput::success(""));
        script_android_finite_build(mock, PREBUILD, 5000, 0);
    }
    script_android_finite_build(mock, GRADLE_ARM64, 5001, 0);
    script_fingerprint(mock, STABLE);
    script_android_launch(mock, 0);
    script_android_app_tick(mock, CmdOutput::success("4242\n"));
}

// The phone's ABI is in the planned fingerprint, so the recheck, also after one failed evaluation,
// must add it too; without it an unchanged app is refused as changed.
#[test]
fn dynamic_android_phone_build_passes_the_recheck_with_its_abi() {
    for recheck in [&[STABLE][..], &[Evaluation::Unavailable, STABLE]] {
        let (repo, app) = dynamic_app();
        let req = android_request(&repo, &app);
        let mut mock = android_mock();
        script_phone_prepare(&mut mock, &repo, &app);
        for evaluation in recheck {
            script_fingerprint(&mut mock, *evaluation);
        }
        script_walk(&mut mock);
        the_runner_pair_is_listed(&mut mock, true);

        let receipt = run(&mut mock, &req);

        assert_eq!(receipt.result, ReceiptResult::Pass, "{}", receipt.to_json());
        assert_eq!(mock.remaining(), 0);
        assert_eq!(
            receipt.device.as_ref().unwrap().usb_serial.as_deref(),
            Some(PHONE)
        );
    }
}

#[test]
fn dynamic_android_reused_build_refuses_repeated_evaluation_failure_without_rewriting_state() {
    let (repo, app) = dynamic_app();
    let mut req = android_request(&repo, &app);
    seed_build(&repo, &app, &req, STABLE, STABLE);
    let path = buildplan::state_path(&repo, "android", "com.rndevagent.testapp");
    let before = std::fs::read(&path).unwrap();
    req.runs_root = repo.join("runs-refused");
    let mut mock = android_mock();
    script_prepare(&mut mock, &repo, &app, STABLE, false);
    script_fingerprint(&mut mock, Evaluation::Unavailable);
    script_fingerprint(&mut mock, Evaluation::Unavailable);
    script_failed_ready_teardown(&mut mock);
    let receipt = run(&mut mock, &req);
    let failure = receipt
        .failure
        .as_ref()
        .expect("evaluation failure must fail the run");
    assert_eq!(receipt.result, ReceiptResult::Failed);
    assert!(
        failure
            .detail
            .contains("app config could not be evaluated again after the build"),
        "{}",
        failure.detail
    );
    assert!(failure
        .detail
        .contains("expo: @expo/fingerprint fingerprint:generate did not complete (exit 1)"));
    assert!(!failure.detail.contains("native inputs changed"));
    assert!(!receipt.to_json().contains(CANARY));
    assert_eq!(receipt.build.unwrap().decision, BuildDecision::Reuse);
    assert_eq!(std::fs::read(&path).unwrap(), before);
    assert_eq!(mock.remaining(), 0);
}

// Intent: every start of a pnpm app's own programs, on both platforms, goes through the script that puts the
// computer's programs first, and once. The names QaReN sets on the children of such a run can be in no list, because
// hiding a listed name would take the setting away again.
#[test]
fn every_start_of_a_pnpm_apps_own_programs_goes_through_the_start_script_once() {
    let (repo, app) = dynamic_app();
    let mut android = android_mock();
    script_prepare(&mut android, &repo, &app, STABLE, true);
    script_fingerprint(&mut android, STABLE);
    script_walk(&mut android);
    let receipt = run(&mut android, &android_request(&repo, &app));
    assert_eq!(receipt.result, ReceiptResult::Pass, "{}", receipt.to_json());
    let evaluated = ["expo-fingerprint-resolve", "expo-fingerprint", "expo-fingerprint-ci"];
    let expected = [&evaluated[..], &["expo-prebuild"], &evaluated, &["expo-start"], &evaluated].concat();
    assert_eq!(common::app_starts(&android.calls), expected);

    let (repo, app) = app_repo();
    let mut ios = MockRunner::new();
    script_preflight(&mut ios, &repo);
    script_provision(&mut ios);
    script_drift_status(&mut ios);
    script_host_probe(&mut ios, UDID, hosts_absent());
    ios.expect_spawn_piped("walk.js", 9000, &pass_stdout(), Some(0));
    script_core_identity(&mut ios);
    script_teardown(&mut ios);
    let receipt = run(&mut ios, &request(&repo, &app, 30));
    assert_eq!(receipt.result, ReceiptResult::Pass, "{}", receipt.to_json());
    assert_eq!(common::app_starts(&ios.calls), ["expo-ios-build-help", "expo-run-ios", "expo-start"]);

    let set_by_qaren = android.calls.iter().chain(&ios.calls).flat_map(|call| call.started().env);
    let accepted: Vec<String> = set_by_qaren
        .map(|(name, _)| name)
        .filter(|name| {
            let list = [name.clone()];
            qaren::package_manager::check_listed_names(qaren::package_manager::Manager::Pnpm, &list).is_ok()
        })
        .collect();
    assert_eq!(accepted, Vec::<String>::new());
}

// Intent: a config that could not be read is asked for once more; a stopped pnpm start is not, since the second one stops too.
#[test]
fn dynamic_android_recheck_that_qaren_stopped_ends_the_run_without_a_second_evaluation() {
    let (repo, app) = dynamic_app();
    let mut req = android_request(&repo, &app);
    seed_build(&repo, &app, &req, STABLE, STABLE);
    req.runs_root = repo.join("runs-stopped");
    let mut mock = android_mock();
    script_prepare(&mut mock, &repo, &app, STABLE, false);
    mock.expect_run("ls-files", CmdOutput::success(FILES));
    mock.expect_run(
        "require.resolve",
        CmdOutput::failed(78, &format!("qaren-stop search_path_lost: {CANARY}\n")),
    );
    script_failed_ready_teardown(&mut mock);

    let receipt = run(&mut mock, &req);

    assert_eq!(mock.remaining(), 0);
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(receipt.result, ReceiptResult::Refused);
    assert_eq!(failure.code, FailureCode::PnpmLaunchUnsupported);
    assert_eq!(failure.subreason.as_deref(), Some("search_path_lost"));
    assert!(!receipt.to_json().contains(CANARY));
}

#[test]
fn dynamic_android_recheck_names_the_changed_file_or_else_the_native_part() {
    for (part, changed, expected) in [
        (
            "rnfp",
            " M test-app/app.config.ts\0",
            r#"worktree contents changed: "test-app/app.config.ts"; "#,
        ),
        // The config reads the environment, so it can change with no file.
        ("expo", "", "native inputs changed during preparation: expo"),
    ] {
        let (repo, app) = dynamic_app();
        let req = android_request(&repo, &app);
        let mut mock = android_mock();
        script_prepare(&mut mock, &repo, &app, STABLE, true);
        if part == "rnfp" {
            let path = app.join("app.config.ts");
            mock.observe = Some(Box::new(move |spec| {
                if spec.label == "adb-install" {
                    std::fs::write(&path, format!("{CONFIG}// changed\n")).unwrap();
                }
            }));
        }
        script_fingerprint(
            &mut mock,
            if part == "expo" {
                Evaluation::Hashes("cccc", "bbbb")
            } else {
                STABLE
            },
        );
        script_changed_candidate_recheck(&mut mock, changed);
        script_failed_ready_teardown(&mut mock);
        let receipt = run(&mut mock, &req);
        let failure = receipt
            .failure
            .as_ref()
            .expect("changed native inputs must fail");
        assert_eq!(failure.code, FailureCode::CandidateDrifted);
        assert!(failure.detail.contains(expected), "{}", failure.detail);
        assert_eq!(mock.remaining(), 0);
        // The build that was stored before the change keeps the inputs it was made from.
        assert_eq!(
            state(&repo).fingerprint,
            receipt.build.as_ref().unwrap().fingerprint
        );
    }
}

// A Gradle build takes minutes, so an edit of the evaluated config during it is likely.
#[test]
fn dynamic_android_config_changed_during_the_build_is_neither_stored_nor_installed() {
    let (repo, app) = dynamic_app();
    let req = android_request(&repo, &app);
    let mut mock = android_mock();
    script_android_preflight(&mut mock, &repo, ONE_EMULATOR, EMULATOR);
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    script_fingerprint(&mut mock, STABLE);
    mock.expect_run("check-ignore -q android/", CmdOutput::success(""));
    script_android_finite_build(&mut mock, PREBUILD, 5000, 0);
    script_android_finite_build(&mut mock, GRADLE, 5001, 0);
    script_fingerprint(&mut mock, Evaluation::Hashes("cccc", "bbbb"));
    script_candidate_recheck(&mut mock);

    let receipt = run(&mut mock, &req);

    assert_eq!(mock.remaining(), 0, "{}", receipt.to_json());
    let failure = receipt.failure.unwrap();
    assert_eq!(failure.code, FailureCode::CandidateDrifted);
    assert!(failure.detail.contains("expo"), "{}", failure.detail);
    assert!(!labels(&mock).iter().any(|label| label == "adb-install"));
    assert!(!buildplan::state_path(&repo, "android", "com.rndevagent.testapp").exists());
}

#[test]
fn android_manifest_drift_during_preparation_still_refuses() {
    let (repo, app) = app_repo();
    let path = app.join("app.json");
    std::fs::write(&path, "{}").unwrap();
    let mut req = android_request(&repo, &app);
    let mut mock = android_mock();
    script_android_preflight(&mut mock, &repo, ONE_EMULATOR, EMULATOR);
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    mock.expect_run("ls-files", CmdOutput::success("test-app/app.json\0"));
    mock.expect_run("check-ignore -q android/", CmdOutput::success(""));
    script_android_finite_build(&mut mock, PREBUILD, 5000, 0);
    script_android_finite_build(&mut mock, GRADLE, 5001, 0);
    mock.expect_run("ls-files", CmdOutput::success("test-app/app.json\0"));
    script_android_launch(&mut mock, 0);
    script_android_app_tick(&mut mock, CmdOutput::success("4242\n"));
    mock.expect_run("ls-files", CmdOutput::success("test-app/app.json\0"));
    mock.observe = Some(Box::new(move |spec| {
        if spec.label == "adb-install" {
            std::fs::write(&path, r#"{"expo":{"name":"changed"}}"#).unwrap();
        }
    }));
    script_changed_candidate_recheck(&mut mock, " M test-app/app.json\0");
    script_failed_ready_teardown(&mut mock);
    let receipt = run(&mut mock, &req);
    assert_eq!(receipt.failure.unwrap().code, FailureCode::CandidateDrifted);
    assert_eq!(mock.remaining(), 0);
    assert_eq!(state(&repo).fingerprint, receipt.build.unwrap().fingerprint);

    // The stored build is of the inputs before the edit, so the next run builds.
    req.runs_root = repo.join("runs-after-edit");
    let mut mock = android_mock();
    script_android_preflight(&mut mock, &repo, ONE_EMULATOR, EMULATOR);
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    mock.expect_run("ls-files", CmdOutput::success("test-app/app.json\0"));
    script_android_finite_build(&mut mock, PREBUILD, 5000, 1);
    let next = run(&mut mock, &req);
    assert_eq!(next.build.unwrap().decision, BuildDecision::Clean);
    assert_eq!(mock.remaining(), 0);
}

// Same app, same Expo config: the x86_64 emulator's build is never reused on the arm64 phone (each
// device's ABI is in its fingerprint value), and the phone's build keeps the generated android/ dir.
#[test]
fn dynamic_android_phone_never_reuses_an_emulator_build() {
    let (repo, app) = dynamic_app();
    let mut req = android_request(&repo, &app);
    seed_build(&repo, &app, &req, STABLE, STABLE);
    req.runs_root = repo.join("runs-phone");
    let mut mock = android_mock();
    script_phone_prepare(&mut mock, &repo, &app);
    script_fingerprint(&mut mock, STABLE);
    script_walk(&mut mock);
    the_runner_pair_is_listed(&mut mock, true);

    let receipt = run(&mut mock, &req);

    assert_eq!(receipt.result, ReceiptResult::Pass, "{}", receipt.to_json());
    assert_eq!(mock.remaining(), 0);
    assert_ne!(
        receipt.build.as_ref().unwrap().decision,
        BuildDecision::Reuse
    );
    // Only the ABI differs from the emulator's build: the generated android/ dir is kept.
    assert_eq!(
        receipt.build.as_ref().unwrap().decision,
        BuildDecision::Incremental
    );
    assert!(!receipt.outcomes.contains_key("clean_preparation"));
}

// Only a passing build records android/ as generated by qaren, with the inputs it was built from. A
// regeneration that fails, or completes but is followed by a failed build, leaves the dir unrecorded,
// so the next run regenerates it instead of building on a dir made for other inputs.
#[test]
fn dynamic_android_regeneration_leaves_the_dir_unrecorded_until_a_build_passes() {
    let (repo, app) = dynamic_app();
    let mut req = android_request(&repo, &app);
    seed_build(&repo, &app, &req, STABLE, STABLE);
    assert_eq!(state(&repo).generated_native_dirs, ["android"]);
    let changed = Evaluation::Hashes("aaaa", "cccc");

    req.runs_root = repo.join("runs-failed-prebuild");
    let mut mock = android_mock();
    script_android_preflight(&mut mock, &repo, ONE_EMULATOR, EMULATOR);
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    script_fingerprint(&mut mock, changed);
    script_android_finite_build(&mut mock, PREBUILD, 5000, 1);
    let receipt = run(&mut mock, &req);
    assert_eq!(
        receipt.failure.as_ref().unwrap().code,
        FailureCode::BuildFailed
    );
    assert_eq!(mock.remaining(), 0);
    assert!(state(&repo).generated_native_dirs.is_empty());

    // The state still names the earlier inputs: a completed regeneration for new inputs followed by a
    // failed build must not record the dir as built from them.
    let (repo, app) = dynamic_app();
    let mut req = android_request(&repo, &app);
    seed_build(&repo, &app, &req, STABLE, STABLE);
    assert_eq!(state(&repo).generated_native_dirs, ["android"]);
    req.runs_root = repo.join("runs-failed-gradle");
    let mut mock = android_mock();
    script_android_preflight(&mut mock, &repo, ONE_EMULATOR, EMULATOR);
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    script_fingerprint(&mut mock, changed);
    script_android_finite_build(&mut mock, PREBUILD, 5000, 0);
    script_android_finite_build(&mut mock, GRADLE, 5001, 1);
    let receipt = run(&mut mock, &req);
    assert_eq!(
        receipt.failure.as_ref().unwrap().code,
        FailureCode::BuildFailed
    );
    assert_eq!(mock.remaining(), 0);
    assert!(state(&repo).generated_native_dirs.is_empty());
}

// An absent android/ that a recorded build generated is generated again by the build itself; if that
// does not complete, the partial dir is unrecorded and the next run regenerates it.
#[test]
fn dynamic_android_generating_an_absent_dir_withdraws_its_record_first() {
    let (repo, app) = dynamic_app();
    let mut req = android_request(&repo, &app);
    seed_build(&repo, &app, &req, STABLE, STABLE);
    assert_eq!(state(&repo).generated_native_dirs, ["android"]);
    std::fs::remove_dir_all(app.join("android")).unwrap();

    // The phone's ABI differs from the emulator's build, so the run builds; android/ is absent.
    req.runs_root = repo.join("runs-absent");
    let mut mock = android_mock();
    android_until_borrow(&repo, &mut mock);
    script_phone_borrow(&mut mock, PHONE_BESIDE_OFFLINE_EMULATOR);
    script_android_after_borrow(&mut mock, &repo);
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    script_fingerprint(&mut mock, STABLE);
    mock.expect_run("check-ignore -q android/", CmdOutput::success(""));
    script_android_finite_build(&mut mock, PREBUILD, 5000, 1);
    let receipt = run(&mut mock, &req);
    assert_eq!(
        receipt.failure.as_ref().unwrap().code,
        FailureCode::BuildFailed
    );
    assert_eq!(mock.remaining(), 0);
    assert!(state(&repo).generated_native_dirs.is_empty());
}

const CHANGED: Evaluation = Evaluation::Hashes("aaaa", "cccc");

fn cache_record(repo: &Path) -> PathBuf {
    buildplan::state_path(repo, "android", "com.rndevagent.testapp")
}

fn assert_readonly_regeneration_stops(repo: &Path, req: &RunRequest, retain_lease: bool) {
    let mut mock = android_mock();
    script_android_preflight(&mut mock, repo, ONE_EMULATOR, EMULATOR);
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    script_fingerprint(&mut mock, CHANGED);
    if retain_lease {
        use std::os::unix::fs::PermissionsExt;
        let runs_root = req.runs_root.clone();
        mock.observe = Some(Box::new(move |spec| {
            if spec.label == "git-ls-files" {
                let record = RunRecord::load(&runs_root, &run_id()).unwrap();
                let holder = record.resources.lease.unwrap().lock_dir.join("holder.json");
                // Leave the lease in place but make its owner unreadable during teardown.
                std::fs::set_permissions(holder, std::fs::Permissions::from_mode(0o000)).unwrap();
            }
        }));
    }

    let receipt = run(&mut mock, req);

    assert_eq!(mock.remaining(), 0);
    assert_eq!(receipt.result, ReceiptResult::Failed);
    let failure = receipt.failure.unwrap();
    assert_eq!(failure.code, FailureCode::BuildFailed);
    assert_eq!(
        failure.detail.as_str(),
        "QaReN could not update its native build record for this worktree, so it did not regenerate android/ and did not build."
    );
    let record = RunRecord::load(&req.runs_root, &receipt.run_id).unwrap();
    assert_eq!(record.resources.lease.is_some(), retain_lease);
    let remedy = "Make `.qaren/native-cache` in this worktree writable for this user, or remove it, then run again.";
    let next = if retain_lease {
        assert!(receipt.cleanup["device_lease"].contains("no readable holder record"));
        format!(
            "qaren cleanup {} --json; only after cleanup completes: {remedy}",
            receipt.run_id
        )
    } else {
        assert_eq!(receipt.cleanup["device_lease"], "removed");
        remedy.to_string()
    };
    assert_eq!(failure.next_action.as_str(), next);
    assert_eq!(receipt.next_action, next);
    assert!(receipt.outcomes["native_cache_state_withdrawal"]
        .contains("the state could not be removed either"));
    let plan = receipt.build.unwrap();
    assert_eq!(plan.decision, BuildDecision::Clean);
    assert!(plan.regenerate_native_dir);
    assert!(!mock.calls.iter().any(|call| matches!(
        call.label.as_str(),
        "expo-prebuild" | "gradle-assemble" | "expo-run-android"
    )));
}

#[test]
fn native_cache_readonly_stops_before_regenerating_and_preserves_bytes() {
    if unsafe { libc::geteuid() } == 0 {
        return;
    }
    let (repo, app) = dynamic_app();
    let mut req = android_request(&repo, &app);
    seed_build(&repo, &app, &req, STABLE, STABLE);
    let android = app.join("android");
    std::fs::write(android.join("original"), b"original native inputs").unwrap();
    let android_before = buildplan::hash_artifact(&android).unwrap();
    let state_path = cache_record(&repo);
    let state_before = std::fs::read(&state_path).unwrap();
    common::set_native_cache_writable(&repo, false);
    req.runs_root = repo.join("runs-readonly");

    assert_readonly_regeneration_stops(&repo, &req, false);

    assert_eq!(buildplan::hash_artifact(&android).unwrap(), android_before);
    assert_eq!(std::fs::read(state_path).unwrap(), state_before);
}

#[test]
fn native_cache_readonly_names_cleanup_when_teardown_retains_the_lease() {
    if unsafe { libc::geteuid() } == 0 {
        return;
    }
    let (repo, app) = dynamic_app();
    let mut req = android_request(&repo, &app);
    seed_build(&repo, &app, &req, STABLE, STABLE);
    common::set_native_cache_writable(&repo, false);
    req.runs_root = repo.join("runs-readonly-retained-lease");

    assert_readonly_regeneration_stops(&repo, &req, true);
}

#[test]
fn native_cache_readonly_regenerates_after_write_access_is_restored() {
    if unsafe { libc::geteuid() } == 0 {
        return;
    }
    let (repo, app) = dynamic_app();
    let mut req = android_request(&repo, &app);
    seed_build(&repo, &app, &req, STABLE, STABLE);
    common::set_native_cache_writable(&repo, false);
    req.runs_root = repo.join("runs-readonly");
    assert_readonly_regeneration_stops(&repo, &req, false);

    common::set_native_cache_writable(&repo, true);
    req.runs_root = repo.join("runs-restored");
    let mut mock = android_mock();
    script_prepare(&mut mock, &repo, &app, CHANGED, true);
    script_fingerprint(&mut mock, CHANGED);
    script_walk(&mut mock);
    let path = cache_record(&repo);
    mock.observe = Some(Box::new(move |spec| {
        if spec.label == "expo-prebuild" {
            assert!(common::native_cache_state(&path)
                .generated_native_dirs
                .is_empty());
        }
    }));

    let receipt = run(&mut mock, &req);

    assert_eq!(receipt.result, ReceiptResult::Pass, "{}", receipt.to_json());
    assert_eq!(mock.remaining(), 0);
    assert!(receipt.outcomes.contains_key("clean_preparation"));
    assert!(labels(&mock).contains(&"gradle-assemble".to_string()));
    let recorded = state(&repo);
    assert_eq!(recorded.generated_native_dirs, ["android"]);
    assert_eq!(recorded.fingerprint_parts["expo-ci"], "expo:cccc");
}

#[test]
fn native_cache_readonly_still_reuses_verified_apk() {
    if unsafe { libc::geteuid() } == 0 {
        return;
    }
    let (repo, app) = dynamic_app();
    let mut req = android_request(&repo, &app);
    seed_build(&repo, &app, &req, STABLE, STABLE);
    let apk = state(&repo).artifact.unwrap().path;
    std::fs::remove_file(buildplan::cache_dir(&repo).join(buildplan::CACHE_IGNORE_FILE)).unwrap();
    common::set_native_cache_writable(&repo, false);
    req.runs_root = repo.join("runs-reuse");
    let mut mock = android_mock();
    script_prepare(&mut mock, &repo, &app, STABLE, false);
    script_fingerprint(&mut mock, STABLE);
    script_walk(&mut mock);

    let receipt = run(&mut mock, &req);

    assert_eq!(receipt.result, ReceiptResult::Pass, "{}", receipt.to_json());
    assert_eq!(mock.remaining(), 0);
    assert_eq!(receipt.build.unwrap().decision, BuildDecision::Reuse);
    assert_eq!(
        receipt.outcomes["native_cache_ignore"],
        "not written: PermissionDenied"
    );
    assert!(adb_calls(&mock)
        .iter()
        .any(|call| call == &format!("-s {EMULATOR} install -r -d {}", apk.display())));
    assert!(!mock.calls.iter().any(|call| matches!(
        call.label.as_str(),
        "expo-prebuild" | "gradle-assemble" | "expo-run-android"
    )));
}

#[test]
fn native_cache_readonly_still_builds_incrementally_for_another_abi() {
    if unsafe { libc::geteuid() } == 0 {
        return;
    }
    let (repo, app) = dynamic_app();
    let mut req = android_request(&repo, &app);
    seed_build(&repo, &app, &req, STABLE, STABLE);
    let state_path = cache_record(&repo);
    let state_before = std::fs::read(&state_path).unwrap();
    let artifacts = buildplan::cache_dir(&repo).join("artifacts/android");
    let generations = || {
        std::fs::read_dir(&artifacts)
            .unwrap()
            .flat_map(|bucket| std::fs::read_dir(bucket.unwrap().path()).unwrap())
            .map(|entry| {
                let generation = entry.unwrap().path();
                let record =
                    std::fs::read(generation.join(buildplan::ARTIFACT_STATE_RECORD)).unwrap();
                (generation, record)
            })
            .collect::<std::collections::BTreeMap<_, _>>()
    };
    let before = generations();
    common::set_native_cache_writable(&repo, false);
    req.runs_root = repo.join("runs-incremental");
    let mut mock = android_mock();
    script_phone_prepare(&mut mock, &repo, &app);
    script_fingerprint(&mut mock, STABLE);
    script_walk(&mut mock);
    the_runner_pair_is_listed(&mut mock, true);

    let receipt = run(&mut mock, &req);

    assert_eq!(receipt.result, ReceiptResult::Pass, "{}", receipt.to_json());
    assert_eq!(mock.remaining(), 0);
    assert_eq!(receipt.build.unwrap().decision, BuildDecision::Incremental);
    assert!(receipt.outcomes["native_cache_state"].contains("could not persist"));
    assert_eq!(std::fs::read(state_path).unwrap(), state_before);
    assert_eq!(
        generations(),
        before,
        "a failed state save must remove the new generation and its record"
    );
    assert!(labels(&mock).contains(&"gradle-assemble".to_string()));
    assert!(!labels(&mock).contains(&"expo-prebuild".to_string()));
}

#[test]
fn native_cache_readonly_without_android_provenance_allows_generation() {
    if unsafe { libc::geteuid() } == 0 {
        return;
    }
    let (repo, app) = dynamic_app();
    let mut req = android_request(&repo, &app);
    seed_build(&repo, &app, &req, STABLE, STABLE);
    let mut previous = state(&repo);
    previous.generated_native_dirs.clear();
    buildplan::save_json(&cache_record(&repo), &previous).unwrap();
    common::set_native_cache_writable(&repo, false);
    req.runs_root = repo.join("runs-unrecorded");
    let mut mock = android_mock();
    script_prepare(&mut mock, &repo, &app, CHANGED, true);
    script_fingerprint(&mut mock, CHANGED);
    script_walk(&mut mock);

    let receipt = run(&mut mock, &req);

    assert_eq!(receipt.result, ReceiptResult::Pass, "{}", receipt.to_json());
    assert_eq!(mock.remaining(), 0);
    assert_eq!(receipt.build.unwrap().decision, BuildDecision::Clean);
    assert!(receipt.outcomes.contains_key("clean_preparation"));
    assert!(!receipt
        .outcomes
        .contains_key("native_cache_state_withdrawal"));
}

#[test]
fn android_clean_regeneration_honours_normal_priority_and_stops_on_cancel() {
    let (repo, app) = dynamic_app();
    let mut req = android_request(&repo, &app);
    seed_build(&repo, &app, &req, STABLE, STABLE);
    assert!(app.join("android/gradlew").is_file());
    let config = std::fs::read_to_string(&req.config_path).unwrap();
    std::fs::write(&req.config_path, format!("{config}build:\n  priority: normal\n")).unwrap();

    req.runs_root = repo.join("runs-2");
    let changed = Evaluation::Hashes("aaaa", "cccc");
    let mut mock = android_mock();
    script_prepare(&mut mock, &repo, &app, changed, true);
    script_fingerprint(&mut mock, changed);
    script_walk(&mut mock);
    let second = run(&mut mock, &req);
    assert_eq!(second.result, ReceiptResult::Pass, "{}", second.to_json());
    assert!(second.build.as_ref().unwrap().regenerate_native_dir);
    assert_eq!(
        second.outcomes["build_policy:expo-prebuild"],
        "priority normal; jobs none"
    );
    let prebuild = mock
        .calls
        .iter()
        .find(|spec| spec.label == "expo-prebuild")
        .unwrap();
    assert_finite_build_priority(prebuild, 0);
    assert_eq!(mock.remaining(), 0);

    req.runs_root = repo.join("runs-3");
    let again = Evaluation::Hashes("aaaa", "dddd");
    let mut mock = android_mock();
    script_android_preflight(&mut mock, &repo, ONE_EMULATOR, EMULATOR);
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    script_fingerprint(&mut mock, again);
    mock.expect_spawn_piped(PREBUILD, 5000, "", None);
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
    mock.cancel_after = Some(("-p 5000".into(), "received SIGTERM".into()));
    let third = run(&mut mock, &req);
    let failure = third.failure.as_ref().unwrap();
    assert_eq!(failure.code, FailureCode::RunCancelled, "{}", third.to_json());
    assert_eq!(failure.phase, "build");
    assert_eq!(
        third.outcomes["build_policy:expo-prebuild"],
        "priority normal; jobs none"
    );
    assert_eq!(third.cleanup["device_lease"], "removed");
    assert!(!req.lock_root.join("native-build-slot").exists());
    let record = RunRecord::load(&req.runs_root, &third.run_id).unwrap();
    assert!(record.resources.build_slot.is_none());
    assert!(record.resources.build_process().is_none());
    assert_eq!(mock.remaining(), 0, "{:?}", labels(&mock));
}
