use super::*;

const APP_ID: &str = "com.rndevagent.testapp";

// A release build as the simulator holds it: an embedded bundle and an executable.
fn installed_bundle(repo: &Path, js: Option<&str>) -> PathBuf {
    let bundle = repo.join("installed/rndevagenttest.app");
    std::fs::create_dir_all(&bundle).unwrap();
    if let Some(js) = js {
        std::fs::write(bundle.join("main.jsbundle"), js).unwrap();
    }
    std::fs::write(bundle.join("rndevagenttest"), "release executable").unwrap();
    bundle
}

fn installed_request(repo: &Path, app: &Path) -> RunRequest {
    let mut req = request(repo, app, 30);
    req.installed_app = true;
    req
}

// Preflight of an installed-app check: no pnpm, no Metro port; the tool check names only git, node, ps and xcrun.
fn script_installed_preflight(mock: &mut MockRunner, repo: &Path) {
    mock.expect_run("node --version", CmdOutput::success("v26.8.1\n"));
    script_plan(mock, repo);
    script_installed_device(mock, repo);
}

fn script_installed_device(mock: &mut MockRunner, repo: &Path) {
    mock.expect_run("simctl list devices -j", CmdOutput::success(&booted_json()));
    mock.expect_run("git", CmdOutput::success(&format!("{}\n", repo.display())));
    mock.expect_run("git", CmdOutput::success(&format!("{}\n", repo.display())));
    mock.expect_run("git", CmdOutput::success(&format!("{}\n", "b".repeat(40))));
    mock.expect_run("git", CmdOutput::success(UNTRACKED_PLAN));
    for tool in ["git", "node", "ps", "xcrun"] {
        mock.expect_run(
            &format!("which {tool}"),
            CmdOutput::success(&format!("/usr/bin/{tool}\n")),
        );
    }
    mock.expect_run("df", df_ok());
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 15:59:00 2026\n"));
    mock.expect_run("ps", CmdOutput::success("qaren check\n"));
}

fn container(bundle: &Path) -> CmdOutput {
    CmdOutput::success(&format!("{}\n", bundle.display()))
}

// The installed app's admission and its plain launch.
fn script_installed_launch(mock: &mut MockRunner, bundle: &Path) {
    script_app_presence(mock, true);
    mock.expect_run("simctl get_app_container", container(bundle));
    mock.expect_run(
        "Info.plist",
        CmdOutput::success(
            r#"{"CFBundleShortVersionString":"1.4.0","CFBundleVersion":"42","CFBundleExecutable":"rndevagenttest"}"#,
        ),
    );
    mock.expect_run("simctl launch --terminate-running-process", CmdOutput::success(""));
}

// The walk and what follows it: the post-walk read of the installed bundle, then core and host teardown.
fn script_installed_walk(mock: &mut MockRunner, stdout: &str, exit: i32, after: CmdOutput) {
    script_installed_core(mock, stdout, exit);
    script_installed_teardown(mock, after, false);
}

fn script_installed_core(mock: &mut MockRunner, stdout: &str, exit: i32) {
    mock.expect_run("(exclude).qaren/actions", CmdOutput::success(""));
    script_host_probe(mock, UDID, hosts_absent());
    mock.expect_spawn_piped("walk.js", 9000, stdout, Some(exit));
    script_core_identity(mock);
}

fn script_installed_teardown(mock: &mut MockRunner, after: CmdOutput, driver: bool) {
    mock.expect_run("(exclude).qaren/actions", CmdOutput::success(""));
    mock.expect_run("simctl get_app_container", after);
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
    if driver {
        mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
        mock.expect_run("ps -p 9001 -o lstart=", CmdOutput::success(""));
    }
    script_host_probe(mock, UDID, hosts_absent());
}

fn device_changing(mock: &MockRunner) -> Vec<String> {
    mock.calls
        .iter()
        .filter(|c| {
            c.label.starts_with("simctl-")
                && !matches!(
                    c.label.as_str(),
                    "simctl-list" | "simctl-app-container" | "simctl-launchctl" | "simctl-listapps"
                )
        })
        .map(|c| c.rendered())
        .collect()
}

#[test]
fn installed_app_walks_the_installed_release_build_and_leaves_it_in_place() {
    let (repo, app) = app_repo();
    let bundle = installed_bundle(&repo, Some("release javascript"));
    let mut mock = MockRunner::new();
    script_installed_preflight(&mut mock, &repo);
    script_installed_launch(&mut mock, &bundle);
    script_installed_walk(&mut mock, &pass_stdout(), 0, container(&bundle));
    let req = installed_request(&repo, &app);

    let receipt = run(&mut mock, &req);

    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    assert_eq!(mock.remaining(), 0);
    let launch = mock
        .calls
        .iter()
        .find(|c| c.label == "simctl-launch")
        .unwrap();
    assert_eq!(
        launch.args,
        vec!["simctl", "launch", "--terminate-running-process", UDID, APP_ID]
    );
    assert_eq!(device_changing(&mock), vec![launch.rendered()]);
    for absent in [
        "simctl-install",
        "simctl-uninstall",
        "simctl-devmenu-defaults",
        "simctl-lane-defaults",
        "expo-start",
        "pnpm-install",
    ] {
        assert!(!labels(&mock).iter().any(|l| l == absent), "{absent}");
    }
    assert!(!mock
        .calls
        .iter()
        .any(|c| c.rendered().contains("pnpm") || c.rendered().contains("lsof")));
    let sha = |name: &str| qaren::candidate::sha256_hex(&std::fs::read(bundle.join(name)).unwrap());
    assert_eq!(receipt.outcomes["app_source"], "installed");
    assert_eq!(receipt.outcomes["installed_app_version"], "1.4.0");
    assert_eq!(receipt.outcomes["installed_app_build"], "42");
    assert_eq!(receipt.outcomes["installed_app_js_sha256"], sha("main.jsbundle"));
    assert_eq!(
        receipt.outcomes["installed_app_executable_sha256"],
        sha("rndevagenttest")
    );
    assert_eq!(
        receipt.outcomes["source_proof"],
        "none: the app's JavaScript is not proven to come from this checkout"
    );
    assert_eq!(receipt.outcomes["candidate_drift"], "none");
    let report = std::fs::read_to_string(&receipt.artifacts["report"]).unwrap();
    let line = "Tested the installed app (version 1.4.0, build 42): no React evidence, no model, strict media rules, no recording.";
    assert_eq!(report.matches(line).count(), 1, "{report}");
}

const MODE_STEP: &str = "This run used --installed-app: QaReN read the native screen only. A target must carry an accessibility identifier (testID) or an exact visible label; a control known only to React is not found, a name shared by a wrapper and its inner control is ambiguous, and an unplanned app screen or login wall is not handled (add those steps to the plan). Quote the control's own testID, or run without --installed-app.";

#[test]
fn installed_app_step_failure_leads_the_receipt_with_the_mode_next_step() {
    let (repo, app) = app_repo();
    let bundle = installed_bundle(&repo, Some("release javascript"));
    let mut mock = MockRunner::new();
    script_installed_preflight(&mut mock, &repo);
    script_installed_launch(&mut mock, &bundle);
    let fail = r#"{"verdict":"FAIL","path":"walk","blocks":[{"key":"plan","outcome":"fail","source":"discovered"}],"steps":[],"jev":{"calls":0,"medianMs":0},"llmTurns":0,"escapes":0,"recoveries":0,"failure":{"step":2,"seen":"no Tasks","kind":"step"}}"#;
    let stdout = format!(
        "{}\n{}\n",
        envelope(2, "admitted", "{}"),
        envelope(3, "result", fail)
    );
    script_installed_walk(&mut mock, &stdout, 1, container(&bundle));
    let mut req = installed_request(&repo, &app);
    req.hold = Some(false);

    let receipt = run(&mut mock, &req);

    assert_eq!(receipt.result, ReceiptResult::Fail, "{:?}", receipt.failure);
    assert_eq!(mock.remaining(), 0);
    assert!(receipt.held.is_none());
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    let step = format!("read the report, fix the app or the plan, then re-run. {MODE_STEP}");
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.code, FailureCode::PlanStepFailed);
    assert_eq!(failure.next_action.as_str(), step);
    assert_eq!(
        receipt.next_action,
        format!(
            "{step}; read the report under {}",
            RunRecord::run_dir(&repo.join("runs"), &run_id()).display()
        )
    );
}

#[test]
fn installed_app_receipt_keeps_start_refusal_guidance_with_private_output_withheld() {
    let timeout_next = "re-run once: a first start on a simulator builds or downloads QaReN's runner, and a later start is faster; if it repeats, report the code with the run id";
    let read_next = "re-run once; if it repeats, report the code with the run id: QaReN's runner could not read the installed app";
    for (code, expected_next, driver) in [
        ("INSTALLED_APP_OPEN_TIMEOUT", timeout_next, false),
        (
            "INSTALLED_APP_PROCESS_UNPROVEN",
            "start the app by hand on the simulator and check that it stays open, then re-run: installed-app mode needs the launched app to keep running",
            false,
        ),
        ("INSTALLED_APP_BIND_FAILED", read_next, false),
        ("INSTALLED_APP_READ_FAILED", read_next, false),
        ("BUSY_FOREIGN_FLOW", "resolve the refusal, then re-run", false),
        ("INSTALLED_APP_OPEN_TIMEOUT", timeout_next, true),
    ] {
        let (repo, app) = app_repo();
        let bundle = installed_bundle(&repo, Some("release javascript"));
        let mut mock = MockRunner::new();
        script_installed_preflight(&mut mock, &repo);
        // AI-469: the check before dependencies answers clear here, so the refusal below is the walk's own.
        if code == "BUSY_FOREIGN_FLOW" {
            script_driver_check(&mut mock, "ios", driver_check_answer("ios", "clear", None));
        }
        script_installed_launch(&mut mock, &bundle);
        let result = serde_json::json!({
            "verdict": "REFUSED",
            "code": code,
            "message": "[private output withheld]",
        });
        let result = envelope(3, "result", &result.to_string());
        let stdout = if driver {
            let resource = envelope(2, "resource", r#"{"kind":"runner_driver","pid":9001}"#);
            format!("{resource}\n{result}\n")
        } else {
            format!("{result}\n")
        };
        script_installed_core(&mut mock, &stdout, 4);
        if driver {
            mock.expect_run("ps -o pgid= -p 9001", CmdOutput::success("9001\n"));
            mock.expect_run("ps -p 9001 -o lstart=", CmdOutput::success(LSTART));
            mock.expect_run(
                "ps -p 9001 -o command=",
                CmdOutput::success(&format!("xcodebuild test-without-building -destination id={UDID}")),
            );
        }
        script_installed_teardown(&mut mock, container(&bundle), driver);

        let receipt = run(&mut mock, &installed_request(&repo, &app));

        assert_eq!(receipt.result, ReceiptResult::Refused, "{code}");
        if code == "BUSY_FOREIGN_FLOW" {
            assert_eq!(receipt.outcomes["driver_preflight"], "clear");
        }
        if driver {
            assert!(receipt.cleanup.contains_key("runner_driver"), "{receipt:?}");
        }
        let failure = receipt.failure.unwrap();
        assert_eq!(failure.code, FailureCode::CoreRefused);
        assert_eq!(failure.detail, format!("{code}: [private output withheld]"));
        assert_eq!(failure.next_action, expected_next, "{code}");
        assert_eq!(
            failure.suggestion.as_deref(),
            (code != "BUSY_FOREIGN_FLOW").then_some(expected_next),
            "{code}"
        );
        assert_eq!(failure.phase, "prove");
        assert!(failure.recovery.is_none());
        let launch = mock.calls.iter().find(|call| call.label == "simctl-launch").unwrap();
        assert_eq!(device_changing(&mock), vec![launch.rendered()]);
        assert_eq!(mock.remaining(), 0, "{code}");
    }
}

#[test]
fn installed_app_refuses_a_missing_or_development_app_before_any_launch() {
    for (case, code, own_next) in [
        (
            "not installed",
            FailureCode::InstalledAppMissing,
            "install the build you want to test on this simulator, then re-run; or drop --installed-app to let QaReN build and install its development build",
        ),
        (
            "development build",
            FailureCode::InstalledAppNotStandalone,
            "drop --installed-app to test this development build with Metro; or install a release build and re-run",
        ),
    ] {
        let (repo, app) = app_repo();
        let bundle = installed_bundle(&repo, None);
        let mut mock = MockRunner::new();
        script_installed_preflight(&mut mock, &repo);
        if code == FailureCode::InstalledAppMissing {
            script_app_presence(&mut mock, false);
        } else {
            script_app_presence(&mut mock, true);
            mock.expect_run("simctl get_app_container", container(&bundle));
        }
        let req = installed_request(&repo, &app);

        let receipt = run(&mut mock, &req);

        assert_eq!(receipt.result, ReceiptResult::Refused, "{case}");
        assert_eq!(mock.remaining(), 0, "{case}");
        let failure = receipt.failure.as_ref().unwrap();
        assert_eq!(failure.code, code, "{case}");
        assert!(
            !labels(&mock).iter().any(|l| l == "simctl-launch"),
            "{case}"
        );
        assert!(device_changing(&mock).is_empty(), "{case}");
        assert!(
            receipt
                .next_action
                .starts_with(&format!("qaren cleanup {} --json", run_id())),
            "{case}: {}",
            receipt.next_action
        );
        assert!(
            receipt.next_action.ends_with(&format!("; then {own_next}")),
            "{case}: {}",
            receipt.next_action
        );
    }
}

// The installed-app walk of H12 and of the notice child: `declared` adds `video: non-strict`; the core result
// carries a first generic-value cause and an eligible non-strict verdict, so a miswired hint would show.
fn installed_generic_value_run(declared: bool) -> (qaren::receipt::Receipt, MockRunner, common::TempRepo) {
    let (repo, app) = app_repo();
    let config = app.join(".qaren/config.yaml");
    let mut yaml = std::fs::read_to_string(&config).unwrap();
    if declared {
        yaml.push_str("video: non-strict\n");
    }
    std::fs::write(&config, yaml).unwrap();
    let bundle = installed_bundle(&repo, Some("release javascript"));
    let mut mock = MockRunner::new();
    script_installed_preflight(&mut mock, &repo);
    script_installed_launch(&mut mock, &bundle);
    let media = r#"{"screenshots":{"reason":"generic-value","kind":"other","line":2,"count":1},"video":{"reason":"generic-value","kind":"other","line":2}}"#;
    script_installed_walk(&mut mock, &generic_value_stdout(media, Some("eligible")), 0, container(&bundle));
    let receipt = run(&mut mock, &installed_request(&repo, &app));
    (receipt, mock, repo)
}

#[test]
fn installed_app_forces_strict_media_rules_and_names_the_mode_to_the_core() {
    // With the key absent (dev mode) as well as declared non-strict.
    for declared in [true, false] {
        let (receipt, mock, _repo) = installed_generic_value_run(declared);
        assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
        let payload = core_request_payload(&mock);
        assert_eq!(payload["videoPolicy"], "strict");
        assert_eq!(payload["appSource"], "installed");
        assert_eq!(receipt.outcomes["video_policy"], "strict");
        assert_eq!(receipt.outcomes["video_policy_source"], "installed-app mode");
        assert!(
            !receipt.outcomes["video"].contains("--record"),
            "{}",
            receipt.outcomes["video"]
        );
        assert_eq!(receipt.outcomes["media_withheld"], "generic-value/other@line 2");
        assert!(!receipt.hints.iter().any(|hint| hint.code == "MEDIA_WITHHELD_GENERIC_VALUE"));
        let report = std::fs::read_to_string(&receipt.artifacts["report"]).unwrap();
        assert!(!report.contains("- Next step:"), "{report}");
    }
}

const NOTICE_CHILD: &str = "QAREN_TEST_POLICY_NOTICE_CASE";
const NOTICE: &str = "▸ video policy not declared in ";
const OVERRIDE: &str = "▸ installed-app mode: strict video rules apply; `video: non-strict` in the config is not used";

// AI-725: run() prints the dev-mode notice with eprintln!, so each case runs in a child test process whose
// stdout and stderr are read separately; the child prints the selected config path on stdout for the check.
#[test]
fn the_dev_mode_notice_reaches_stderr_once_and_only_for_an_absent_key() {
    if let Ok(case) = std::env::var(NOTICE_CHILD) {
        let receipt = match case.as_str() {
            "installed" => installed_generic_value_run(true).0,
            "installed-absent" => installed_generic_value_run(false).0,
            _ => {
                let (repo, app) = app_repo();
                let req = request(&repo, &app, 30);
                if case != "absent" {
                    let yaml = std::fs::read_to_string(&req.config_path).unwrap();
                    std::fs::write(&req.config_path, format!("{yaml}video: {case}\n")).unwrap();
                }
                println!("QAREN_TEST_CONFIG_PATH={}", req.config_path.display());
                let mut mock = MockRunner::new();
                script_preflight(&mut mock, &repo);
                script_provision(&mut mock);
                script_drift_status(&mut mock);
                script_host_probe(&mut mock, UDID, hosts_absent());
                mock.expect_spawn_piped("walk.js", 9000, &pass_stdout(), Some(0));
                script_core_identity(&mut mock);
                script_teardown(&mut mock);
                run(&mut mock, &req)
            }
        };
        assert_eq!(receipt.result, ReceiptResult::Pass, "{case} {:?}", receipt.failure);
        return;
    }
    // (case, dev-mode notice lines on stderr, installed-app override line on stderr)
    for (case, notices, overridden) in [
        ("absent", 1, false),
        ("strict", 0, false),
        ("non-strict", 0, false),
        ("installed-absent", 0, false),
        ("installed", 0, true),
    ] {
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "installed_app::the_dev_mode_notice_reaches_stderr_once_and_only_for_an_absent_key",
                "--nocapture",
                "--test-threads=1",
            ])
            .env(NOTICE_CHILD, case)
            .output()
            .unwrap();
        let stdout = String::from_utf8_lossy(&output.stdout);
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(
            output.status.success() && stdout.contains("test result: ok. 1 passed"),
            "{case}: {stdout}{stderr}"
        );
        assert!(!stdout.contains(NOTICE) && !stdout.contains(OVERRIDE), "{case}: {stdout}");
        let lines: Vec<&str> = stderr.lines().filter(|line| line.starts_with(NOTICE)).collect();
        assert_eq!(lines.len(), notices, "{case}: {stderr}");
        if notices == 1 {
            let path = stdout
                .lines()
                .find_map(|line| line.split_once("QAREN_TEST_CONFIG_PATH=").map(|(_, path)| path))
                .unwrap();
            assert_eq!(
                lines[0],
                format!("{NOTICE}{path}: dev-mode (non-strict) rules apply; declare video: strict for privacy mode")
            );
        }
        assert_eq!(stderr.lines().filter(|line| *line == OVERRIDE).count(), usize::from(overridden), "{case}: {stderr}");
    }
}

#[test]
fn installed_app_refuses_flag_pairs_it_cannot_serve_before_any_device_command() {
    let (repo, app) = app_repo();
    for (case, edit, next) in [
        (
            "fresh install",
            Box::new(|req: &mut RunRequest| req.fresh_install = true) as Box<dyn Fn(&mut RunRequest)>,
            "drop --fresh-install; or drop --installed-app to let QaReN install its development build",
        ),
        (
            "record",
            Box::new(|req: &mut RunRequest| req.record = true),
            "drop --record",
        ),
        (
            "android",
            Box::new(|req: &mut RunRequest| req.platform = Platform::Android),
            "run without --installed-app, or use --platform ios with a simulator",
        ),
    ] {
        let mut req = installed_request(&repo, &app);
        edit(&mut req);
        let mut mock = MockRunner::new();

        let receipt = run(&mut mock, &req);

        assert_eq!(receipt.result, ReceiptResult::Refused, "{case}");
        let failure = receipt.failure.as_ref().unwrap();
        assert_eq!(failure.code, FailureCode::InstalledAppUnsupported, "{case}");
        assert_eq!(receipt.next_action, next, "{case}");
        assert!(
            !mock.calls.iter().any(|c| c.program == "xcrun"
                || c.program.ends_with("adb")
                || c.rendered().contains("simctl")),
            "{case}: {:?}",
            labels(&mock)
        );
    }
}

// Rewrites or removes the installed bundle's JavaScript just before the post-walk read.
fn change_before_second_read(mock: &mut MockRunner, js: PathBuf, remove: bool) {
    let mut reads = 0;
    mock.observe = Some(Box::new(move |spec: &CmdSpec| {
        if spec.label == "simctl-app-container" {
            reads += 1;
            if reads == 2 {
                if remove {
                    std::fs::remove_file(&js).unwrap();
                } else {
                    std::fs::write(&js, "replaced javascript").unwrap();
                }
            }
        }
    }));
}

#[test]
fn installed_app_fails_when_the_installed_javascript_changes_during_the_walk() {
    for remove in [false, true] {
        let (repo, app) = app_repo();
        let bundle = installed_bundle(&repo, Some("release javascript"));
        let mut mock = MockRunner::new();
        script_installed_preflight(&mut mock, &repo);
        script_installed_launch(&mut mock, &bundle);
        script_installed_walk(&mut mock, &pass_stdout(), 0, container(&bundle));
        change_before_second_read(&mut mock, bundle.join("main.jsbundle"), remove);

        let receipt = run(&mut mock, &installed_request(&repo, &app));

        assert_eq!(mock.remaining(), 0);
        let failure = receipt.failure.as_ref().unwrap();
        if remove {
            assert_eq!(failure.code, FailureCode::CandidateUnavailable);
            assert_eq!(
                failure.detail.as_str(),
                "the installed app could not be read after the walk"
            );
            assert_eq!(
                failure.next_action.as_str(),
                "check that the app is still installed on the simulator, then re-run"
            );
        } else {
            assert_eq!(receipt.result, ReceiptResult::Fail);
            assert_eq!(failure.code, FailureCode::CandidateDrifted);
            assert!(failure
                .detail
                .as_str()
                .contains("the installed app's JavaScript changed during the run"));
        }
        let report = std::fs::read_to_string(&receipt.artifacts["report"]).unwrap();
        let line = "Started on the installed app (version 1.4.0, build 42); it changed or could not be read before the run ended, so this result does not describe that build.";
        assert_eq!(
            report.lines().filter(|text| *text == line).count(),
            1,
            "{report}"
        );
        assert!(
            !report
                .lines()
                .any(|text| text.starts_with("Tested the installed app")),
            "{report}"
        );
    }
}

// Synthetic known facts: the wire and receipt keep each one; no producer sends them yet.
const MASKED_FACTS: &str = r#"{"empty": false, "hasError": true}"#;

// The core sends the Wait's masked-input screen beside an unchanged failure screen, or beside none.
fn masked_wait_result(original: bool) -> String {
    let control = |facts: bool| {
        let mut control = serde_json::json!({"role": "input", "id": "qa-ai807-a",
            "enabled": true, "hittable": true, "offscreen": false});
        if facts {
            control["maskedInputState"] = serde_json::from_str(MASKED_FACTS).unwrap();
        }
        control
    };
    let screen = |facts: bool| {
        serde_json::json!({"ageMs": 300, "afterDispatch": false, "front": "app",
            "coverage": "complete", "controls": [control(facts)],
            "counts": {"controls": 1, "enabled": 1, "hidden": 0}})
    };
    let mut failure = serde_json::json!({"step": 3, "seen": "no Ready",
        "subreason": "previous-plan-press"});
    if original {
        failure["screen"] = screen(false);
    }
    serde_json::json!({"verdict": "FAIL", "path": "walk",
        "blocks": [{"key": "plan", "outcome": "fail", "source": "discovered"}],
        "steps": [], "jev": {"calls": 0, "medianMs": 0}, "llmTurns": 0, "escapes": 0,
        "recoveries": 0, "failure": failure, "maskedInputScreen": screen(true)})
    .to_string()
}

#[test]
fn only_the_waits_own_final_failure_takes_its_masked_input_screen() {
    #[derive(Debug, Clone, Copy, PartialEq)]
    enum End {
        Walk,
        Drifted,
        Unavailable,
        LateCancel,
    }
    for original in [true, false] {
        let stdout = format!(
            "{}\n{}\n",
            envelope(2, "admitted", "{}"),
            envelope(3, "result", &masked_wait_result(original))
        );
        for end in [End::Walk, End::Drifted, End::Unavailable, End::LateCancel] {
            let case = format!("{end:?} original={original}");
            let (repo, app) = app_repo();
            let bundle = installed_bundle(&repo, Some("release javascript"));
            let mut mock = MockRunner::new();
            script_installed_preflight(&mut mock, &repo);
            script_installed_launch(&mut mock, &bundle);
            script_installed_walk(&mut mock, &stdout, 1, container(&bundle));
            match end {
                End::Drifted => {
                    change_before_second_read(&mut mock, bundle.join("main.jsbundle"), false)
                }
                End::Unavailable => {
                    change_before_second_read(&mut mock, bundle.join("main.jsbundle"), true)
                }
                End::Walk | End::LateCancel => {}
            }
            let mut req = installed_request(&repo, &app);
            req.hold = Some(false);

            let receipt = if end == End::LateCancel {
                let mut runner =
                    CancelAfterRunSave(mock, repo.join("runs"), |r| r.terminal.is_some());
                run(&mut runner, &req)
            } else {
                run(&mut mock, &req)
            };

            let failure = receipt.failure.as_ref().unwrap();
            let expected = match end {
                End::Walk => FailureCode::PlanStepFailed,
                End::Drifted => FailureCode::CandidateDrifted,
                End::Unavailable => FailureCode::CandidateUnavailable,
                End::LateCancel => FailureCode::RunCancelled,
            };
            assert_eq!(failure.code, expected, "{case}");
            let text = std::fs::read_to_string(&receipt.artifacts["ledger"]).unwrap();
            assert!(!text.contains("maskedInputScreen"), "{case}");
            let ledger: serde_json::Value = serde_json::from_str(&text).unwrap();
            let screen = ledger["failure"].get("screen");
            let record = RunRecord::load(&repo.join("runs"), &run_id()).unwrap();
            let stored = serde_json::to_value(record.failure.as_ref().unwrap()).unwrap();
            let emitted: serde_json::Value = serde_json::from_str(&receipt.to_json()).unwrap();
            let receipt_failure = &emitted["failure"];
            if end == End::Walk {
                let facts: serde_json::Value = serde_json::from_str(MASKED_FACTS).unwrap();
                for view in [
                    screen.unwrap(),
                    &receipt_failure["screen"],
                    &stored["screen"],
                ] {
                    assert_eq!(view["controls"][0]["id"], "qa-ai807-a", "{case}");
                    assert_eq!(view["controls"][0]["maskedInputState"], facts, "{case}");
                }
                continue;
            }
            assert!(!text.contains("maskedInputState"), "{case}");
            assert!(
                !receipt_failure.to_string().contains("maskedInputState"),
                "{case}"
            );
            assert!(!stored.to_string().contains("maskedInputState"), "{case}");
            assert_eq!(screen.is_some(), original, "{case}");
            if let Some(screen) = screen {
                assert_eq!(screen["controls"][0]["id"], "qa-ai807-a", "{case}");
            }
        }
    }
}

#[test]
fn a_failed_final_ledger_rewrite_keeps_the_ledger_already_written() {
    thread_local! {
        static BLOCK: std::cell::RefCell<Option<PathBuf>> = const { std::cell::RefCell::new(None) };
    }
    let stdout = format!(
        "{}\n{}\n",
        envelope(2, "admitted", "{}"),
        envelope(3, "result", &masked_wait_result(true))
    );
    let (repo, app) = app_repo();
    let bundle = installed_bundle(&repo, Some("release javascript"));
    let mut mock = MockRunner::new();
    script_installed_preflight(&mut mock, &repo);
    script_installed_launch(&mut mock, &bundle);
    script_installed_walk(&mut mock, &stdout, 1, container(&bundle));
    let mut req = installed_request(&repo, &app);
    req.hold = Some(false);
    let run_dir = repo.join("runs").join(run_id());
    BLOCK.with(|block| *block.borrow_mut() = Some(run_dir.join("ledger.json.tmp")));
    // Past the terminal save, a directory in the replacement's place makes the rewrite fail.
    let mut runner = CancelAfterRunSave(mock, repo.join("runs"), |record| {
        if record.terminal.is_some() {
            if let Some(path) = BLOCK.with(|block| block.borrow_mut().take()) {
                std::fs::create_dir(path).unwrap();
            }
        }
        false
    });

    let receipt = run(&mut runner, &req);

    assert_eq!(
        receipt.failure.as_ref().unwrap().code,
        FailureCode::PlanStepFailed
    );
    assert!(BLOCK.with(|block| block.borrow().is_none()));
    let emitted: serde_json::Value = serde_json::from_str(&receipt.to_json()).unwrap();
    assert_eq!(
        emitted["failure"]["screen"]["controls"][0]["maskedInputState"],
        serde_json::from_str::<serde_json::Value>(MASKED_FACTS).unwrap()
    );
    let ledger: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(run_dir.join("ledger.json")).unwrap())
            .unwrap();
    let control = &ledger["failure"]["screen"]["controls"][0];
    assert_eq!(control["id"], "qa-ai807-a");
    assert!(control.get("maskedInputState").is_none());
}

fn plant_simulator_owner(repo: &Path, borrowed: bool) -> qaren::lease::Lease {
    plant_holder(repo, |r| {
        r.resources.device_borrowed = borrowed;
        r.resources.ios_simulator = Some(qaren::runrecord::IosSimResource {
            udid: UDID.into(),
            name: "qa-company-app".into(),
            device_type: "iPhone 17".into(),
            runtime: "iOS 26.5".into(),
            ..Default::default()
        });
    })
}

fn deletes_or_stops_a_simulator(mock: &MockRunner) -> bool {
    mock.calls
        .iter()
        .any(|c| c.rendered().contains("simctl delete") || c.rendered().contains("simctl shutdown"))
}

#[test]
fn installed_app_never_reclaims_a_dead_run_that_created_its_simulator() {
    let (repo, app) = app_repo();
    let held = plant_simulator_owner(&repo, false);
    let mut mock = MockRunner::new();
    script_installed_preflight(&mut mock, &repo);
    mock.expect_run("ps", CmdOutput::success(""));

    let receipt = run(&mut mock, &installed_request(&repo, &app));

    assert_eq!(receipt.result, ReceiptResult::Refused);
    assert_eq!(mock.remaining(), 0);
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.code, FailureCode::DeviceBusy);
    assert_eq!(
        failure.detail.as_str(),
        "the device lease is held by unfinished run check-earlier, which created this simulator; cleaning that run up can delete the simulator and every app on it"
    );
    assert_eq!(
        receipt.next_action,
        "use a simulator QaReN did not create; or run qaren cleanup check-earlier --json yourself if this simulator may be deleted"
    );
    assert!(!deletes_or_stops_a_simulator(&mock), "{:?}", labels(&mock));
    assert!(held.lock_dir.exists());
    assert_eq!(
        RunRecord::load(&repo.join("runs"), "check-earlier").unwrap().phase,
        Phase::Walking
    );
}

#[test]
fn without_the_flag_a_dead_simulator_owner_is_still_reclaimed_and_its_simulator_deleted() {
    let (repo, app) = app_repo();
    let held = plant_simulator_owner(&repo, false);
    let mut mock = MockRunner::new();
    script_preflight_until_lease(&mut mock, &repo);
    mock.expect_run("ps", CmdOutput::success(""));
    mock.expect_run("simctl list devices -j", CmdOutput::success(&booted_json()));
    mock.expect_run("simctl shutdown", CmdOutput::success(""));
    mock.expect_run("simctl delete", CmdOutput::success(""));
    mock.expect_run("lsof", free_port());
    mock.expect_run("simctl list devices -j", CmdOutput::success(&booted_json()));
    script_unknown_admission(&mut mock);
    let mut req = request(&repo, &app, 30);
    req.fresh_install = true;

    let receipt = run(&mut mock, &req);

    assert_eq!(mock.remaining(), 0);
    assert!(deletes_or_stops_a_simulator(&mock), "{:?}", labels(&mock));
    assert_eq!(receipt.outcomes["recovered_run"], "check-earlier");
    assert!(!held.lock_dir.exists());
}

#[test]
fn installed_app_reclaims_a_dead_run_that_borrowed_its_simulator() {
    let (repo, app) = app_repo();
    let held = plant_simulator_owner(&repo, true);
    let mut mock = MockRunner::new();
    script_installed_preflight(&mut mock, &repo);
    mock.expect_run("ps", CmdOutput::success(""));
    mock.expect_run("ps -p 4242 -o lstart=", CmdOutput::success(""));
    mock.expect_run("simctl list devices -j", CmdOutput::success(&booted_json()));
    script_app_presence(&mut mock, false);

    let receipt = run(&mut mock, &installed_request(&repo, &app));

    assert_eq!(mock.remaining(), 0);
    assert_eq!(receipt.outcomes["recovered_run"], "check-earlier");
    assert!(!deletes_or_stops_a_simulator(&mock), "{:?}", labels(&mock));
    assert!(!held.lock_dir.exists());
}

// The two preflight replies of a plan with no inputs; the inventory carries no login snapshot.
fn script_plan_without_login(mock: &mut MockRunner, repo: &Path) {
    mock.environment
        .insert("TYPESAFE_API_KEY".into(), TEST_KEY.into());
    mock.expect_run("node --version", CmdOutput::success("v26.8.1\n"));
    mock.expect_run(
        "walk.js --preflight-stdin",
        CmdOutput::success(r#"{"ok":true,"inputProtocol":1,"requiredInputs":[]}"#),
    );
    let plan = std::fs::read(repo.join("test-app/plan.md")).unwrap();
    let output = private_preflight(serde_json::json!({"ok":true,"prepared":{
        "hash":qaren::candidate::sha256_hex(&plan),"blocks":[]
    },"jev":probe_json()}));
    mock.expect_run(
        "walk.js --preflight-stdin",
        CmdOutput::success(&output.to_string()),
    );
}

fn configure_login_block(app: &Path) {
    let config = app.join(".qaren/config.yaml");
    let mut yaml = std::fs::read_to_string(&config).unwrap();
    yaml.push_str("loginBlock: log-in\nloginMarker:\n  id: login-screen\n");
    std::fs::write(&config, yaml).unwrap();
}

#[test]
fn installed_app_drops_a_configured_login_block_before_its_inputs_are_read() {
    let (repo, app) = app_repo();
    configure_login_block(&app);
    let bundle = installed_bundle(&repo, Some("release javascript"));
    let mut mock = MockRunner::new();
    script_plan_without_login(&mut mock, &repo);
    script_installed_device(&mut mock, &repo);
    script_installed_launch(&mut mock, &bundle);
    script_installed_walk(&mut mock, &pass_stdout(), 0, container(&bundle));

    let receipt = run(&mut mock, &installed_request(&repo, &app));

    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    assert_eq!(mock.remaining(), 0, "the login re-read did not run");
    let inventory: serde_json::Value = serde_json::from_slice(&mock.private_inputs[0]).unwrap();
    assert_eq!(inventory["phase"], "input-inventory");
    assert!(inventory.get("login").is_none(), "{inventory}");
    let payload = core_request_payload(&mock);
    for key in ["loginBlock", "loginMarker", "loginSnapshot"] {
        assert!(payload.get(key).is_none(), "{key}");
    }
    assert_eq!(
        receipt.outcomes["login_block"],
        "not replayed in installed-app mode"
    );
}

#[test]
fn without_the_flag_a_login_block_needs_its_snapshot_in_the_inventory() {
    let (repo, app) = app_repo();
    configure_login_block(&app);
    let mut mock = MockRunner::new();
    script_plan_without_login(&mut mock, &repo);

    let receipt = run(&mut mock, &request(&repo, &app, 30));

    assert_eq!(receipt.result, ReceiptResult::Refused, "{:?}", receipt.failure);
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.code, FailureCode::CoreRefused);
    assert_eq!(failure.detail.as_str(), "runtime input admission refused");
    let inventory: serde_json::Value = serde_json::from_slice(&mock.private_inputs[0]).unwrap();
    assert!(inventory.get("login").is_some(), "{inventory}");
}
