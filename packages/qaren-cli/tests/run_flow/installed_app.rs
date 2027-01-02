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
    script_installed_plan(mock, repo, serde_json::Value::Null);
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
    mock.expect_run("Info.plist", CmdOutput::success(INSTALLED_PLIST));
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
    // This mode builds nothing, so a build store it could not use does not stop it.
    cache_root_with_mode(&req.native_cache_root, 0o755);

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

// A plan can name the release build it was written for; another installed build is refused, not started.
#[test]
fn installed_app_refuses_a_version_or_build_the_plan_does_not_name_before_any_launch() {
    for (required, named, case) in [
        (
            serde_json::json!({"version":"1.4.0","build":"43"}),
            "version \"1.4.0\" build \"43\"",
            "wrong build",
        ),
        (
            serde_json::json!({"version":"1.4"}),
            "version \"1.4\"",
            "a shorter version",
        ),
        (
            serde_json::json!({"build":"042"}),
            "build \"042\"",
            "the same number in other text",
        ),
    ] {
        let (repo, app) = app_repo();
        let bundle = installed_bundle(&repo, Some("release javascript"));
        let mut mock = MockRunner::new();
        mock.expect_run("node --version", CmdOutput::success("v26.8.1\n"));
        script_installed_plan(&mut mock, &repo, required);
        script_installed_device(&mut mock, &repo);
        script_app_presence(&mut mock, true);
        mock.expect_run("simctl get_app_container", container(&bundle));
        mock.expect_run("Info.plist", CmdOutput::success(INSTALLED_PLIST));

        let receipt = run(&mut mock, &installed_request(&repo, &app));

        assert_eq!(receipt.result, ReceiptResult::Refused, "{case}");
        let failure = receipt.failure.as_ref().unwrap();
        assert_eq!(
            failure.code,
            FailureCode::InstalledAppVersionMismatch,
            "{failure:?}"
        );
        assert_eq!(
            failure.detail.as_str(),
            format!("the plan requires {APP_ID} {named}; the installed app is version \"1.4.0\" build \"42\"; QaReN launched nothing")
        );
        let next = format!("install {APP_ID} {named} and re-run; or, if the installed build is the one to test, edit the plan's requires app line");
        assert_eq!(
            failure.next_action.as_str(),
            format!("qaren cleanup {} --json; then {next}", run_id())
        );
        assert_eq!(mock.remaining(), 0, "{case}");
        assert!(
            device_changing(&mock).is_empty(),
            "{:?}",
            device_changing(&mock)
        );
        assert!(!labels(&mock).iter().any(|l| l == "core-walk"), "{case}");
    }
}

#[test]
fn installed_app_walks_the_build_the_plan_names_and_says_it_matched() {
    let (repo, app) = app_repo();
    let bundle = installed_bundle(&repo, Some("release javascript"));
    let mut mock = MockRunner::new();
    mock.expect_run("node --version", CmdOutput::success("v26.8.1\n"));
    script_installed_plan(
        &mut mock,
        &repo,
        serde_json::json!({"version":"1.4.0","build":"42"}),
    );
    script_installed_device(&mut mock, &repo);
    script_installed_launch(&mut mock, &bundle);
    script_installed_walk(&mut mock, &pass_stdout(), 0, container(&bundle));

    let receipt = run(&mut mock, &installed_request(&repo, &app));

    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    assert_eq!(mock.remaining(), 0);
    assert_eq!(
        receipt.outcomes["required_app"],
        "matched: version \"1.4.0\" build \"42\""
    );
    let sent: serde_json::Value = serde_json::from_slice(&mock.private_inputs[1]).unwrap();
    assert_eq!(sent["phase"], "plan-preflight");
    assert_eq!(sent["requiredApp"], true);
}

// An older core skips a requires app line above ## QA, so its silence must stop the run.
#[test]
fn installed_app_refuses_a_core_that_does_not_say_whether_the_plan_names_a_build() {
    for (reply, says) in [
        (None, "QaReN's core is older than this command"),
        (
            Some(serde_json::json!({})),
            "runtime input admission refused",
        ),
        (
            Some(serde_json::json!({"version":""})),
            "runtime input admission refused",
        ),
        (
            Some(serde_json::json!({"version":"1.4.0","minimum":"1"})),
            "runtime input admission refused",
        ),
    ] {
        let (repo, app) = app_repo();
        let mut mock = MockRunner::new();
        mock.expect_run("node --version", CmdOutput::success("v26.8.1\n"));
        script_plan_replies(
            &mut mock,
            &repo,
            &[],
            &[],
            reply.clone(),
            Some("hide-text"),
        );

        let receipt = run(&mut mock, &installed_request(&repo, &app));

        assert_eq!(receipt.result, ReceiptResult::Refused, "{reply:?}");
        let failure = receipt.failure.as_ref().unwrap();
        assert_eq!(failure.code, FailureCode::CoreRefused, "{reply:?}");
        assert!(failure.detail.as_str().starts_with(says), "{failure:?}");
        assert_eq!(receipt.run_id, "none", "{reply:?}");
        assert_eq!(mock.remaining(), 0, "{reply:?}");
    }
}

const INSTALLED_PLIST: &str = r#"{"CFBundleShortVersionString":"1.4.0","CFBundleVersion":"42","CFBundleExecutable":"rndevagenttest"}"#;

const MODE_STEP: &str = "This run used --installed-app: QaReN read the native screen only. A target must carry an accessibility identifier (testID) or an exact visible label; a control known only to React is not found, a name shared by a labelled container of unproven role and a control inside it is ambiguous, and an unplanned app screen or login wall is not handled (add those steps to the plan). Quote the control's own testID, or run without --installed-app.";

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
    let timeout_next = "re-run once: a first start on a device builds or downloads QaReN's runner, and a later start is faster; if it repeats, report the code with the run id";
    let read_next = "re-run once; if it repeats, report the code with the run id: QaReN's runner could not read the installed app";
    for (code, expected_next, driver) in [
        ("INSTALLED_APP_OPEN_TIMEOUT", timeout_next, false),
        (
            "INSTALLED_APP_PROCESS_UNPROVEN",
            "start the app by hand on the device and check that it stays open, then re-run: installed-app mode needs the launched app to keep running",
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
        // Screenshots are taken here, so their privacy cause stays; there is no video for it to withhold.
        assert_eq!(
            receipt.outcomes["video"],
            "not recorded: installed-app mode makes no recording"
        );
        assert_eq!(
            check_video::video_lines(Path::new(&receipt.artifacts["report"]).parent().unwrap()),
            ["- Video not recorded: installed-app mode makes no recording"]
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
                "the installed app could not be read after the walk. Before this refusal the walk passed 2 steps, the last at line 2; the app may no longer be in the state the plan started from."
            );
            assert_eq!(
                failure.next_action.as_str(),
                "check that the app is still installed on the device, then re-run"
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
    mock.expect_run("ps -p 4242 -o lstart=", CmdOutput::success(""));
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
fn script_plan_without_login(mock: &mut MockRunner, repo: &Path, installed: bool) {
    mock.environment
        .insert("TYPESAFE_API_KEY".into(), TEST_KEY.into());
    mock.expect_run("node --version", CmdOutput::success("v26.8.1\n"));
    mock.expect_run(
        "walk.js --preflight-stdin",
        CmdOutput::success(r#"{"ok":true,"inputProtocol":1,"requiredInputs":[]}"#),
    );
    let plan = std::fs::read(repo.join("test-app/plan.md")).unwrap();
    let mut output = private_preflight(serde_json::json!({"ok":true,"prepared":{
        "hash":qaren::candidate::sha256_hex(&plan),"blocks":[]
    },"jev":probe_json()}));
    if installed {
        output["requiredApp"] = serde_json::Value::Null;
        output["screenContent"] = "hide-text".into();
    }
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
    script_plan_without_login(&mut mock, &repo, true);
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
    script_plan_without_login(&mut mock, &repo, false);

    let receipt = run(&mut mock, &request(&repo, &app, 30));

    assert_eq!(receipt.result, ReceiptResult::Refused, "{:?}", receipt.failure);
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.code, FailureCode::CoreRefused);
    assert_eq!(failure.detail.as_str(), "runtime input admission refused");
    let inventory: serde_json::Value = serde_json::from_slice(&mock.private_inputs[0]).unwrap();
    assert!(inventory.get("login").is_some(), "{inventory}");
}

const ANDROID_APK: &str = "/data/app/~~r1==/com.rndevagent.testapp-a1==/base.apk";
const ANDROID_APK_SHA: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

fn android_installed_request(repo: &Path, app: &Path) -> RunRequest {
    let mut req = android_request(repo, app);
    req.installed_app = true;
    req
}

fn apk_listing(bundle: bool) -> CmdOutput {
    let js = if bundle {
        "  2048000  1981-01-01 01:01   assets/index.android.bundle\n"
    } else {
        ""
    };
    CmdOutput::success(&format!(
        "Archive:  {ANDROID_APK}\n  Length      Date    Time    Name\n---------  ---------- -----   ----\n     4096  1981-01-01 01:01   AndroidManifest.xml\n{js}  9000000  1981-01-01 01:01   classes.dex\n---------                     -------\n 11052096                     3 files\n"
    ))
}

const DUMPSYS_PACKAGE: &str = "Packages:\n  Package [com.rndevagent.testapp] (1a2b3c):\n    userId=10190\n    versionCode=1990 minSdk=24 targetSdk=35\n    versionName=19.9.0\n    flags=[ HAS_CODE ALLOW_CLEAR_USER_DATA ]\n";

fn pm_path_single() -> CmdOutput {
    CmdOutput::success(&format!("package:{ANDROID_APK}\n"))
}

fn apk_sha(sha: &str) -> CmdOutput {
    CmdOutput::success(&format!("{sha}  {ANDROID_APK}\n"))
}

// Node, plan preflight, the emulator borrow, candidate, the installed-mode tools, disk and self identity: no
// pnpm probe and no Metro port.
fn script_android_installed_preflight(mock: &mut MockRunner, repo: &Path) {
    mock.expect_run("node --version", CmdOutput::success("v26.8.1\n"));
    script_installed_plan(mock, repo, serde_json::Value::Null);
    script_borrow(mock, ONE_EMULATOR, EMULATOR);
    script_android_installed_after_borrow(mock, repo);
}

fn script_android_installed_after_borrow(mock: &mut MockRunner, repo: &Path) {
    script_android_installed_until_identity(mock, repo);
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 15:59:00 2026\n"));
    mock.expect_run("ps", CmdOutput::success("qaren check\n"));
}

fn script_android_installed_until_identity(mock: &mut MockRunner, repo: &Path) {
    mock.expect_run("git", CmdOutput::success(&format!("{}\n", repo.display())));
    mock.expect_run("git", CmdOutput::success(&format!("{}\n", repo.display())));
    mock.expect_run("git", CmdOutput::success(&format!("{}\n", "b".repeat(40))));
    mock.expect_run("git", CmdOutput::success(UNTRACKED_PLAN));
    for tool in ["git", "node", "ps"] {
        mock.expect_run(
            &format!("which {tool}"),
            CmdOutput::success(&format!("/usr/bin/{tool}\n")),
        );
    }
    mock.expect_run("df", df_ok());
}

// Intent: cleanup leaves a live run alone, which it can only tell from the run's recorded process. An installed-app
// check has no dependency install that refuses a run without one, so it would walk and could be cleaned up meanwhile.
#[test]
fn a_check_whose_own_process_ps_cannot_read_refuses_before_its_lease_and_record() {
    let (repo, app) = app_repo();
    let mut mock = android_mock();
    mock.expect_run("node --version", CmdOutput::success("v26.8.1\n"));
    script_installed_plan(&mut mock, &repo, serde_json::Value::Null);
    script_borrow(&mut mock, ONE_EMULATOR, EMULATOR);
    script_android_installed_until_identity(&mut mock, &repo);
    mock.expect_run("-o lstart=", CmdOutput::failed(1, "ps: cannot fork"));
    mock.expect_run("-o command=", CmdOutput::success("qaren check\n"));
    let req = android_installed_request(&repo, &app);

    let receipt = run(&mut mock, &req);

    let failure = receipt.failure.unwrap();
    assert_eq!(
        (failure.phase.as_str(), failure.code),
        ("lease", FailureCode::OwnershipUnproven),
        "{failure:?}"
    );
    assert_eq!(receipt.result, ReceiptResult::Refused);
    assert_eq!(mock.remaining(), 0);
    assert!(!req.lock_root.exists());
    assert!(!req.runs_root.join(run_id()).exists());
}

// The admission reads of the installed APK, then its plain launcher start and the process that proves it.
fn script_android_installed_launch(mock: &mut MockRunner) {
    mock.expect_run("pm path com.rndevagent.testapp", pm_path_single());
    mock.expect_run("unzip -l", apk_listing(true));
    mock.expect_run(
        "dumpsys package com.rndevagent.testapp",
        CmdOutput::success(DUMPSYS_PACKAGE),
    );
    mock.expect_run("sha256sum", apk_sha(ANDROID_APK_SHA));
    mock.expect_run(
        "am force-stop com.rndevagent.testapp",
        CmdOutput::success(""),
    );
    mock.expect_run("monkey", CmdOutput::success("Events injected: 1\n"));
    mock.expect_run("pidof com.rndevagent.testapp", CmdOutput::success("4242\n"));
}

// The walk, the post-walk read of the APK, then teardown up to the borrowed-emulator release.
fn script_android_installed_walk(mock: &mut MockRunner, after_sha: &str) {
    script_android_installed_walk_result(mock, &pass_stdout(), 0, after_sha);
}

fn script_android_installed_walk_result(
    mock: &mut MockRunner,
    stdout: &str,
    exit: i32,
    after_sha: &str,
) {
    script_drift_status(mock);
    mock.expect_spawn_piped("walk.js", 9000, stdout, Some(exit));
    script_core_identity(mock);
    script_drift_status(mock);
    mock.expect_run("pm path com.rndevagent.testapp", pm_path_single());
    mock.expect_run("sha256sum", apk_sha(after_sha));
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
    mock.expect_run("adb version", CmdOutput::success(ADB_CLIENT_41));
    mock.expect_run("forward --list", CmdOutput::success("\n"));
    mock.expect_run("activity processes", CmdOutput::success(NO_RUNNER_PROCESS));
}

// Every adb call that could change what is installed on the emulator, or point it at Metro.
fn android_app_changing(mock: &MockRunner) -> Vec<String> {
    adb_calls(mock)
        .into_iter()
        .filter(|c| {
            ["install", "uninstall", "reverse", "am start", "pm clear"]
                .iter()
                .any(|verb| c.contains(verb))
        })
        .collect()
}

#[test]
fn android_installed_app_walks_the_installed_release_apk_and_leaves_it_in_place() {
    let (repo, app) = app_repo();
    let mut mock = android_mock();
    script_android_installed_preflight(&mut mock, &repo);
    script_android_installed_launch(&mut mock);
    script_android_installed_walk(&mut mock, ANDROID_APK_SHA);
    let req = android_installed_request(&repo, &app);

    let receipt = run(&mut mock, &req);

    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    assert_eq!(mock.remaining(), 0);
    assert!(
        android_app_changing(&mock).is_empty(),
        "{:?}",
        adb_calls(&mock)
    );
    no_ios_or_expo_android_build(&mock);
    assert!(!mock.calls.iter().any(|c| {
        let rendered = c.rendered();
        rendered.contains("pnpm") || rendered.contains("lsof") || rendered.contains("expo")
    }));
    let launch = mock
        .calls
        .iter()
        .find(|c| c.label == "adb-launch-installed")
        .unwrap();
    assert_eq!(
        launch.args,
        [
            "-s",
            EMULATOR,
            "shell",
            "monkey",
            "--pct-syskeys",
            "0",
            "-p",
            APP_ID,
            "-c",
            "android.intent.category.LAUNCHER",
            "1"
        ]
    );
    for (key, value) in [
        ("app_source", "installed"),
        ("installed_app_version", "19.9.0"),
        ("installed_app_build", "1990"),
        ("installed_app_apk_sha256", ANDROID_APK_SHA),
        ("candidate_drift", "none"),
    ] {
        assert_eq!(receipt.outcomes[key], value, "{key}");
    }
    let request: serde_json::Value = serde_json::from_str(mock.piped_stdin_text(0).trim()).unwrap();
    assert_eq!(request["payload"]["appSource"], "installed");
    assert_eq!(request["payload"]["platform"], "android");
    let report = std::fs::read_to_string(&receipt.artifacts["report"]).unwrap();
    assert!(
        report.contains("Tested the installed app (version 19.9.0, build 1990)"),
        "{report}"
    );
}

#[test]
fn android_installed_app_open_timeout_gets_android_advice_with_private_output_withheld() {
    // The iOS advice names a runner build or download; an Android open does not normally run one.
    let (repo, app) = app_repo();
    let mut mock = android_mock();
    script_android_installed_preflight(&mut mock, &repo);
    script_android_installed_launch(&mut mock);
    let result = serde_json::json!({
        "verdict": "REFUSED",
        "code": "INSTALLED_APP_OPEN_TIMEOUT",
        "message": "[private output withheld]",
    });
    let stdout = format!("{}\n", envelope(3, "result", &result.to_string()));
    script_android_installed_walk_result(&mut mock, &stdout, 4, ANDROID_APK_SHA);

    let receipt = run(&mut mock, &android_installed_request(&repo, &app));

    assert_eq!(receipt.result, ReceiptResult::Refused, "{:?}", receipt.failure);
    assert_eq!(mock.remaining(), 0);
    let failure = receipt.failure.unwrap();
    assert_eq!(failure.code, FailureCode::CoreRefused);
    assert_eq!(
        failure.next_action,
        "re-run once; if it repeats, report the code with the run id"
    );
    assert_eq!(receipt.cleanup["device_lease"], "removed");
}

// Intent: a stopped check names a step that works where it ran. Hide the keyboard runs only on Android with the debugger
// connection. It is refused on iOS and in an installed app, and a saved login block that holds it is not replayed.
#[test]
fn a_drawing_under_the_keyboard_names_a_step_that_runs_there() {
    const COVERS: &str = "Nothing was sent: the keyboard covers too much of the drawing area.";
    const UNPLACED: &str = "Nothing was sent: the keyboard is open, and QaReN cannot tell which part of the screen it covers.";
    const CLOSE: &str = "If the area is ready and the order still tests the same thing, move the drawing and its check before the keyboard opens. Otherwise, before the line, tap a control QaReN can press with the keyboard open to close it, or tap plain text if that closes it in your app. Then re-run.";
    const HIDE: &str = "Add a step that hides the keyboard before the line, then re-run.";
    const PLAN: Option<&str> = None;
    const LOGIN: Option<&str> = Some("saved_login");
    for (place, block, subreason, cause, step) in [
        ("ios", PLAN, "keyboard", COVERS, CLOSE),
        ("ios", PLAN, "keyboard-unplaced", UNPLACED, CLOSE),
        ("android", PLAN, "keyboard", COVERS, HIDE),
        ("android", LOGIN, "keyboard", COVERS, CLOSE),
        ("android-installed", PLAN, "keyboard", COVERS, CLOSE),
    ] {
        let stdout = refused_drawing_stdout(subreason, &block.into());
        let (req, mut mock, _repo) = if place == "android" {
            let (req, mut mock, repo) = android_reuse_check();
            script_android_reuse_launch(&mut mock, 0);
            script_android_app_tick(&mut mock, CmdOutput::success("4242\n"));
            script_android_walk_result(&mut mock, &stdout, 4);
            script_borrowed_release(&mut mock, false);
            (req, mock, repo)
        } else {
            let (repo, app) = app_repo();
            if place == "ios" {
                let mut mock = MockRunner::new();
                script_preflight(&mut mock, &repo);
                script_provision(&mut mock);
                script_drift_status(&mut mock);
                script_host_probe(&mut mock, UDID, hosts_absent());
                mock.expect_spawn_piped("walk.js", 9000, &stdout, Some(4));
                script_core_identity(&mut mock);
                script_teardown(&mut mock);
                (request(&repo, &app, 30), mock, repo)
            } else {
                let mut mock = android_mock();
                script_android_installed_preflight(&mut mock, &repo);
                script_android_installed_launch(&mut mock);
                script_android_installed_walk_result(&mut mock, &stdout, 4, ANDROID_APK_SHA);
                (android_installed_request(&repo, &app), mock, repo)
            }
        };

        let receipt = run(&mut mock, &req);

        assert_eq!(receipt.result, ReceiptResult::Refused, "{place}: {:?}", receipt.failure);
        let failure = receipt.failure.as_ref().unwrap();
        assert_eq!(failure.subreason.as_deref(), Some(subreason), "{place}");
        let place = format!("{place} {block:?}");
        let block = block.map_or("", |_| "in the saved login block: ");
        let next = format!("{block}{cause} {step}");
        assert_eq!(failure.next_action, next, "{place}");
        assert_eq!(receipt.next_action, next, "{place}");
        assert_eq!(mock.remaining(), 0, "{place}");
    }
}

#[test]
fn android_installed_app_refuses_a_missing_split_or_development_apk_before_any_launch() {
    for (case, script, code, next) in [
        (
            "missing",
            Box::new(|mock: &mut MockRunner| {
                mock.expect_run("pm path com.rndevagent.testapp", CmdOutput::failed(1, ""));
            }) as Box<dyn Fn(&mut MockRunner)>,
            FailureCode::InstalledAppMissing,
            "install the release APK you want to test on this emulator (adb install <app>.apk), then re-run; or drop --installed-app to let QaReN build and install its development build",
        ),
        (
            "split",
            Box::new(|mock: &mut MockRunner| {
                mock.expect_run(
                    "pm path com.rndevagent.testapp",
                    CmdOutput::success(&format!(
                        "package:{ANDROID_APK}\npackage:/data/app/~~r1==/com.rndevagent.testapp-a1==/split_config.arm64_v8a.apk\n"
                    )),
                );
            }),
            FailureCode::InstalledAppUnsupported,
            "install a universal APK (bundletool build-apks --mode=universal, then adb install the APK inside), then re-run",
        ),
        (
            "development",
            Box::new(|mock: &mut MockRunner| {
                mock.expect_run("pm path com.rndevagent.testapp", pm_path_single());
                mock.expect_run("unzip -l", apk_listing(false));
            }),
            FailureCode::InstalledAppNotStandalone,
            "drop --installed-app to test this development build with Metro; or install a release APK and re-run",
        ),
    ] {
        let (repo, app) = app_repo();
        let mut mock = android_mock();
        script_android_installed_preflight(&mut mock, &repo);
        script(&mut mock);

        let receipt = run(&mut mock, &android_installed_request(&repo, &app));

        assert_eq!(receipt.result, ReceiptResult::Refused, "{case}");
        let failure = receipt.failure.as_ref().unwrap();
        assert_eq!(failure.code, code, "{case}: {failure:?}");
        assert_eq!(failure.next_action.as_str(), next, "{case}");
        assert_eq!(mock.remaining(), 0, "{case}");
        assert!(
            !adb_calls(&mock)
                .iter()
                .any(|c| c.contains("monkey") || c.contains("force-stop")),
            "{case}: {:?}",
            adb_calls(&mock)
        );
        assert!(android_app_changing(&mock).is_empty(), "{case}");
    }
}

#[test]
fn android_installed_app_refuses_a_version_or_build_the_plan_does_not_name_before_any_stop() {
    for (required, named) in [
        (
            serde_json::json!({"version":"19.9.0","build":"1991"}),
            "version \"19.9.0\" build \"1991\"",
        ),
        (
            serde_json::json!({"version":"19.9.1"}),
            "version \"19.9.1\"",
        ),
    ] {
        let (repo, app) = app_repo();
        let mut mock = android_mock();
        mock.expect_run("node --version", CmdOutput::success("v26.8.1\n"));
        script_installed_plan(&mut mock, &repo, required);
        script_borrow(&mut mock, ONE_EMULATOR, EMULATOR);
        script_android_installed_after_borrow(&mut mock, &repo);
        mock.expect_run("pm path com.rndevagent.testapp", pm_path_single());
        mock.expect_run("unzip -l", apk_listing(true));
        mock.expect_run(
            "dumpsys package com.rndevagent.testapp",
            CmdOutput::success(DUMPSYS_PACKAGE),
        );

        let receipt = run(&mut mock, &android_installed_request(&repo, &app));

        assert_eq!(receipt.result, ReceiptResult::Refused, "{named}");
        let failure = receipt.failure.as_ref().unwrap();
        assert_eq!(
            failure.code,
            FailureCode::InstalledAppVersionMismatch,
            "{failure:?}"
        );
        assert_eq!(
            failure.detail.as_str(),
            format!("the plan requires {APP_ID} {named}; the installed app is version \"19.9.0\" build \"1990\"; QaReN launched nothing")
        );
        assert_eq!(mock.remaining(), 0, "{named}");
        assert!(
            !adb_calls(&mock)
                .iter()
                .any(|c| c.contains("monkey") || c.contains("force-stop")),
            "{:?}",
            adb_calls(&mock)
        );
    }
}

#[test]
fn android_installed_app_refuses_an_unreadable_apk_a_failed_stop_or_no_process_before_the_walk() {
    let admitted = |mock: &mut MockRunner| {
        mock.expect_run("pm path com.rndevagent.testapp", pm_path_single());
        mock.expect_run("unzip -l", apk_listing(true));
        mock.expect_run(
            "dumpsys package com.rndevagent.testapp",
            CmdOutput::success(DUMPSYS_PACKAGE),
        );
        mock.expect_run("sha256sum", apk_sha(ANDROID_APK_SHA));
    };
    for (case, script, code, next) in [
        (
            "unreadable listing",
            Box::new(|mock: &mut MockRunner| {
                mock.expect_run("pm path com.rndevagent.testapp", pm_path_single());
                mock.expect_run("unzip -l", CmdOutput::failed(1, "unzip: not found\n"));
            }) as Box<dyn Fn(&mut MockRunner)>,
            FailureCode::AppPresenceUnknown,
            "check that the emulator answers adb and the app is still installed, then re-run",
        ),
        (
            "failed stop",
            Box::new(move |mock: &mut MockRunner| {
                admitted(mock);
                mock.expect_run(
                    "am force-stop com.rndevagent.testapp",
                    CmdOutput::failed(255, "error: closed\n"),
                );
            }),
            FailureCode::CoreRefused,
            "check that the emulator answers adb, then re-run",
        ),
        (
            "no process",
            Box::new(move |mock: &mut MockRunner| {
                admitted(mock);
                mock.expect_run(
                    "am force-stop com.rndevagent.testapp",
                    CmdOutput::success(""),
                );
                mock.expect_run("monkey", CmdOutput::success("Events injected: 1\n"));
                // One read at the start, then one every 500 ms until the 10 s window closes.
                for _ in 0..21 {
                    mock.expect_run("pidof com.rndevagent.testapp", CmdOutput::failed(1, ""));
                }
            }),
            FailureCode::CoreRefused,
            "start the app by hand on the emulator and check that it stays open, then re-run",
        ),
    ] {
        let (repo, app) = app_repo();
        let mut mock = android_mock();
        script_android_installed_preflight(&mut mock, &repo);
        script(&mut mock);

        let receipt = run(&mut mock, &android_installed_request(&repo, &app));

        assert_eq!(receipt.result, ReceiptResult::Refused, "{case}");
        let failure = receipt.failure.as_ref().unwrap();
        assert_eq!(failure.code, code, "{case}: {failure:?}");
        assert_eq!(failure.next_action.as_str(), next, "{case}");
        assert_eq!(mock.remaining(), 0, "{case}");
        assert!(
            !adb_calls(&mock).iter().any(|c| c.contains("spawn") || c.contains("reverse")),
            "{case}"
        );
        assert!(android_app_changing(&mock).is_empty(), "{case}");
    }
}

#[test]
fn android_installed_app_refuses_an_emulator_below_android_9_before_any_app_read() {
    let (repo, app) = app_repo();
    let mut mock = android_mock();
    mock.expect_run("node --version", CmdOutput::success("v26.8.1\n"));
    script_installed_plan(&mut mock, &repo, serde_json::Value::Null);
    script_borrow_api(&mut mock, ONE_EMULATOR, EMULATOR, 27);

    let receipt = run(&mut mock, &android_installed_request(&repo, &app));

    assert_eq!(mock.remaining(), 0);
    assert_eq!(receipt.result, ReceiptResult::Refused);
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.code, FailureCode::InstalledAppUnsupported, "{failure:?}");
    assert_eq!(
        failure.next_action.as_str(),
        "install the release APK on an emulator running Android 9 or later and pass its serial with --device; or drop --installed-app"
    );
    assert!(adb_calls(&mock).iter().all(|c| !c.contains("pm path")));
}

#[test]
fn android_installed_app_fails_when_the_installed_apk_changes_during_the_walk() {
    let (repo, app) = app_repo();
    let mut mock = android_mock();
    script_android_installed_preflight(&mut mock, &repo);
    script_android_installed_launch(&mut mock);
    script_android_installed_walk(&mut mock, &"b".repeat(64));

    let receipt = run(&mut mock, &android_installed_request(&repo, &app));

    assert_eq!(mock.remaining(), 0);
    assert_eq!(receipt.result, ReceiptResult::Fail);
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.code, FailureCode::CandidateDrifted);
    assert!(
        failure.detail.as_str().contains("the installed app's APK changed during the run"),
        "{failure:?}"
    );
}

#[test]
fn android_installed_app_refuses_a_phone_before_the_lease() {
    let (repo, app) = app_repo();
    let mut req = android_installed_request(&repo, &app);
    req.device = Some(PHONE.into());
    let mut mock = android_mock();
    mock.expect_run("node --version", CmdOutput::success("v26.8.1\n"));
    script_installed_plan(&mut mock, &repo, serde_json::Value::Null);
    script_phone_borrow(&mut mock, PHONE_BESIDE_OFFLINE_EMULATOR);

    let receipt = run(&mut mock, &req);

    assert_eq!(mock.remaining(), 0);
    assert_eq!(receipt.result, ReceiptResult::Refused);
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(
        failure.code,
        FailureCode::InstalledAppUnsupported,
        "{failure:?}"
    );
    assert_eq!(
        failure.next_action.as_str(),
        "install the release APK on an Android emulator and pass its serial with --device; or drop --installed-app"
    );
    assert!(android_app_changing(&mock).is_empty());
}

// The offline plan check promises no process cleanup; a real check stops this same helper.
#[test]
fn a_dry_run_lists_an_orphaned_device_helper_and_leaves_it_running() {
    for (dry_run, outcome) in [
        (true, qaren::device_helpers::Outcome::Listed),
        (false, qaren::device_helpers::Outcome::StoppedTerm),
    ] {
        let (repo, app) = app_repo();
        let mut mock = MockRunner::new();
        mock.expect_run("node --version", CmdOutput::success("v26.8.1\n"));
        script_installed_plan(&mut mock, &repo, serde_json::Value::Null);
        if !dry_run {
            mock.expect_run(
                "simctl list devices -j",
                CmdOutput::success(r#"{"devices":{}}"#),
            );
        }
        let mut runner = common::host::HostRunner::new(mock);
        runner.processes = Some(format!(
            "4242 1 {} 960.0 S Sun Nov 15 12:34:56 2026 netsimd /sdk/emulator/netsimd\n",
            unsafe { libc::geteuid() }
        ));
        let mut req = installed_request(&repo, &app);
        req.dry_run = dry_run;

        let receipt = run(&mut runner, &req);

        assert_eq!(
            receipt.result == ReceiptResult::Planned,
            dry_run,
            "{:?}",
            receipt.failure
        );
        assert_eq!(receipt.device_helpers[0].outcome, Some(outcome));
        assert_eq!(
            runner
                .calls
                .iter()
                .any(|c| c.label == "device-helper-signal"),
            !dry_run
        );
        assert_eq!(runner.inner.remaining(), 0);
        assert!(!req.runs_root.exists());
        assert!(!req.lock_root.exists());
    }
}

// Source: the report that a failed check of an installed production app put on-screen text in the terminal, the
// receipt and the run folder.
#[test]
fn an_installed_run_hides_screen_text_unless_the_config_says_otherwise() {
    for (line, policy, source) in [
        ("", "hide-text", "installed-app default"),
        ("hide-text", "hide-text", ".qaren/config.yaml"),
        ("hide-all", "hide-all", ".qaren/config.yaml"),
        ("show", "show", ".qaren/config.yaml"),
    ] {
        let (repo, app) = app_repo();
        if !line.is_empty() {
            let config = app.join(".qaren/config.yaml");
            let mut yaml = std::fs::read_to_string(&config).unwrap();
            yaml.push_str(&format!("installedApp:\n  screenContent: {line}\n"));
            std::fs::write(&config, yaml).unwrap();
        }
        let bundle = installed_bundle(&repo, Some("release javascript"));
        let mut mock = MockRunner::new();
        mock.expect_run("node --version", CmdOutput::success("v26.8.1\n"));
        // `show` hides nothing, so the core is not asked to repeat it.
        let repeated = (policy != "show").then_some(policy);
        script_plan_replies(
            &mut mock,
            &repo,
            &[],
            &[],
            Some(serde_json::Value::Null),
            repeated,
        );
        script_installed_device(&mut mock, &repo);
        script_installed_launch(&mut mock, &bundle);
        script_installed_walk(&mut mock, &pass_stdout(), 0, container(&bundle));

        let receipt = run(&mut mock, &installed_request(&repo, &app));

        assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
        let asked: serde_json::Value = serde_json::from_slice(&mock.private_inputs[1]).unwrap();
        assert_eq!(
            asked.get("screenContent").and_then(|v| v.as_str()),
            repeated
        );
        assert_eq!(core_request_payload(&mock)["screenContent"], policy);
        assert_eq!(receipt.outcomes["screen_content_policy"], policy);
        assert_eq!(receipt.outcomes["screen_content_policy_source"], source);
    }
}

#[test]
fn withheld_pictures_name_the_setting_in_the_receipt() {
    let (repo, app) = app_repo();
    let bundle = installed_bundle(&repo, Some("release javascript"));
    let mut mock = MockRunner::new();
    script_installed_preflight(&mut mock, &repo);
    script_installed_launch(&mut mock, &bundle);
    let media = r#"{"screenshots":{"reason":"run-policy","line":0,"count":1},"video":{"reason":"run-policy","line":0}}"#;
    script_installed_walk(
        &mut mock,
        &generic_value_stdout(media, Some("eligible")),
        0,
        container(&bundle),
    );

    let receipt = run(&mut mock, &installed_request(&repo, &app));

    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    assert!(
        receipt.outcomes["media_withheld"].starts_with("run-policy"),
        "{}",
        receipt.outcomes["media_withheld"]
    );
}

// Navigation-only mode: an installed production or TestFlight build may be navigated and never changed, so the
// CLI hands the rule to the core, proves the core took it and says which rule ran.
const TARGETS: [&str; 2] = ["tab-tasks", "tab-home"];

fn declare_navigation(app: &Path, interaction: &str) {
    let config = app.join(".qaren/config.yaml");
    let mut yaml = std::fs::read_to_string(&config).unwrap();
    yaml.push_str(&format!(
        "installedApp:\n{interaction}  navigationTargets:\n    - tab-tasks\n    - tab-home\n"
    ));
    std::fs::write(&config, yaml).unwrap();
}

fn script_inventory_with(mock: &mut MockRunner, required: &[&str]) {
    mock.environment
        .insert("TYPESAFE_API_KEY".into(), TEST_KEY.into());
    mock.expect_run("node --version", CmdOutput::success("v26.8.1\n"));
    mock.expect_run(
        "walk.js --preflight-stdin",
        CmdOutput::success(
            &serde_json::json!({"ok":true,"inputProtocol":1,"requiredInputs":required}).to_string(),
        ),
    );
}

fn script_navigation_preflight(mock: &mut MockRunner, repo: &Path, confirmed: bool) {
    script_inventory_with(mock, &[]);
    let plan = std::fs::read(repo.join("test-app/plan.md")).unwrap();
    let mut output = private_preflight(serde_json::json!({"ok":true,"prepared":{
        "hash":qaren::candidate::sha256_hex(&plan),"blocks":[]
    },"jev":probe_json()}));
    output["requiredApp"] = serde_json::Value::Null;
    output["screenContent"] = "hide-text".into();
    if confirmed {
        output["navigationOnly"] = true.into();
    }
    mock.expect_run("walk.js --preflight-stdin", CmdOutput::success(&output.to_string()));
}

// One scripted navigation-only walk. `stdout` is the core's whole stream.
fn navigation_run(
    stdout: &str,
    exit: i32,
    declared: &str,
    edit: impl Fn(&mut RunRequest),
) -> (qaren::receipt::Receipt, MockRunner, common::TempRepo) {
    let (repo, app) = app_repo();
    declare_navigation(&app, declared);
    let bundle = installed_bundle(&repo, Some("release javascript"));
    let mut mock = MockRunner::new();
    script_navigation_preflight(&mut mock, &repo, true);
    script_installed_device(&mut mock, &repo);
    script_installed_launch(&mut mock, &bundle);
    script_installed_walk(&mut mock, stdout, exit, container(&bundle));
    let mut req = installed_request(&repo, &app);
    edit(&mut req);
    let receipt = run(&mut mock, &req);
    (receipt, mock, repo)
}

fn confirmed(stdout: &str) -> String {
    stdout.replace(r#""verdict":"#, r#""interaction":"navigation-only","verdict":"#)
}

fn no_device_command(mock: &MockRunner) -> bool {
    !mock
        .calls
        .iter()
        .any(|c| c.program == "xcrun" || c.program.ends_with("adb") || c.rendered().contains("simctl"))
}

#[test]
fn a_plan_outside_navigation_only_mode_refuses_before_any_device_command() {
    let (repo, app) = app_repo();
    declare_navigation(&app, "  interaction: navigation-only\n");
    let req = installed_request(&repo, &app);
    let plan = req.plan_file.display().to_string();
    let mut mock = MockRunner::new();
    script_inventory_with(&mut mock, &[]);
    mock.expect_run(
        "walk.js --preflight-stdin",
        CmdOutput {
            exit_code: Some(4),
            stdout: serde_json::json!({
                "ok": false, "code": "PLAN_NOT_NAVIGATION_ONLY", "message": "fixed",
                "refused": [{"line": 4, "reason": "navigation-only mode types nothing", "nextAction": "remove the line"}],
                "jev": probe_json()
            })
            .to_string(),
            ..Default::default()
        },
    );

    let receipt = run(&mut mock, &req);

    assert_eq!(receipt.result, ReceiptResult::Refused, "{:?}", receipt.failure);
    assert_eq!(receipt.run_id, "none");
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.code, FailureCode::PlanNotNavigationOnly);
    assert_eq!(failure.phase, "preflight");
    assert_eq!(
        failure.detail.as_str(),
        format!("{plan}: line 4: navigation-only mode types nothing")
    );
    assert_eq!(
        failure.next_action.as_str(),
        format!("edit {plan} at line 4: remove the line; then re-run")
    );
    assert_eq!(receipt.outcomes["interaction_policy"], "navigation-only");
    assert_eq!(receipt.outcomes["interaction_policy_source"], ".qaren/config.yaml");
    let sent: serde_json::Value = serde_json::from_slice(&mock.private_inputs[1]).unwrap();
    assert_eq!(sent["quotedOnly"], true);
    assert_eq!(sent["navigationOnly"], serde_json::json!({ "targets": TARGETS }));
    assert!(no_device_command(&mock), "{:?}", labels(&mock));
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn a_plan_input_refuses_navigation_only_mode_without_being_asked_for() {
    let (repo, app) = app_repo();
    let mut req = installed_request(&repo, &app);
    req.navigation_only = true;
    let mut mock = MockRunner::new();
    script_inventory_with(&mut mock, &["PASSWORD"]);

    let receipt = run(&mut mock, &req);

    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.code, FailureCode::PlanNotNavigationOnly);
    assert_eq!(
        failure.detail.as_str(),
        "the plan declares inputs; navigation-only mode types nothing"
    );
    assert!(no_device_command(&mock), "{:?}", labels(&mock));
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn a_runtime_that_does_not_confirm_navigation_only_mode_never_reaches_the_device() {
    let (repo, app) = app_repo();
    let mut req = installed_request(&repo, &app);
    req.navigation_only = true;
    let mut mock = MockRunner::new();
    script_navigation_preflight(&mut mock, &repo, false);

    let receipt = run(&mut mock, &req);

    assert_eq!(receipt.result, ReceiptResult::Refused);
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.code, FailureCode::CoreRefused);
    assert_eq!(
        failure.detail.as_str(),
        "this QaReN runtime did not confirm navigation-only mode"
    );
    assert!(no_device_command(&mock), "{:?}", labels(&mock));
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn the_receipt_the_report_and_the_core_state_the_interaction_policy_of_the_run() {
    let moved = |req: &mut RunRequest| {
        let outside = req.runs_root.parent().unwrap().join("staging.yaml");
        std::fs::copy(&req.config_path, &outside).unwrap();
        req.config_path = outside;
    };
    let cases: [(&str, &str, &dyn Fn(&mut RunRequest)); 3] = [
        ("--navigation-only", "  interaction: full\n", &|req| req.navigation_only = true),
        (".qaren/config.yaml", "  interaction: navigation-only\n", &|_| {}),
        ("external config (staging.yaml)", "  interaction: navigation-only\n", &moved),
    ];
    for (source, declared, edit) in cases {
        let (receipt, mock, _repo) = navigation_run(&confirmed(&pass_stdout()), 0, declared, edit);
        assert_eq!(receipt.result, ReceiptResult::Pass, "{source}: {:?}", receipt.failure);
        assert_eq!(receipt.outcomes["interaction_policy"], "navigation-only", "{source}");
        assert_eq!(receipt.outcomes["interaction_policy_source"], source);
        assert_eq!(
            core_request_payload(&mock)["interaction"],
            serde_json::json!({ "policy": "navigation-only", "targets": TARGETS }),
            "{source}"
        );
        let report = std::fs::read_to_string(&receipt.artifacts["report"]).unwrap();
        assert!(report.contains("Interaction policy: navigation-only (source: "), "{report}");
        assert_eq!(mock.remaining(), 0, "{source}");
    }

    // Full stays available on staging, stated or not, and the core is not told of a limit.
    for (declared, source) in [(None, "default"), (Some("  interaction: full\n"), ".qaren/config.yaml")] {
        let (repo, app) = app_repo();
        if let Some(declared) = declared {
            declare_navigation(&app, declared);
        }
        let bundle = installed_bundle(&repo, Some("release javascript"));
        let mut mock = MockRunner::new();
        script_installed_preflight(&mut mock, &repo);
        script_installed_launch(&mut mock, &bundle);
        script_installed_walk(&mut mock, &pass_stdout(), 0, container(&bundle));

        let receipt = run(&mut mock, &installed_request(&repo, &app));

        assert_eq!(receipt.result, ReceiptResult::Pass, "{source}: {:?}", receipt.failure);
        assert_eq!(receipt.outcomes["interaction_policy"], "full", "{source}");
        assert_eq!(receipt.outcomes["interaction_policy_source"], source);
        assert!(core_request_payload(&mock).get("interaction").is_none(), "{source}");
        let sent: serde_json::Value = serde_json::from_slice(&mock.private_inputs[1]).unwrap();
        assert!(sent.get("navigationOnly").is_none(), "{source}");
    }
}

#[test]
fn a_walk_whose_core_does_not_confirm_navigation_only_mode_is_refused() {
    for stdout in [
        pass_stdout(),
        pass_stdout().replace(r#""verdict":"#, r#""interaction":"full","verdict":"#),
    ] {
        let (receipt, mock, _repo) = navigation_run(&stdout, 0, "", |req| req.navigation_only = true);
        assert_eq!(receipt.result, ReceiptResult::Refused);
        let failure = receipt.failure.as_ref().unwrap();
        assert_eq!(failure.code, FailureCode::CoreRefused);
        assert!(
            failure
                .detail
                .contains("the core did not confirm navigation-only mode for this walk"),
            "{}",
            failure.detail
        );
        assert_eq!(mock.remaining(), 0);
    }
}

const NAVIGATION_STEP: &str = "This run used navigation-only mode: QaReN typed nothing and answered no prompt. If a prompt or another screen is in front, answer or close it on the device by hand, then re-run.";

#[test]
fn navigation_only_failures_name_the_mode_and_never_the_full_mode_advice() {
    let fail = r#"{"verdict":"FAIL","path":"walk","blocks":[{"key":"plan","outcome":"fail","source":"discovered"}],"steps":[],"jev":{"calls":0,"medianMs":0},"llmTurns":0,"escapes":0,"recoveries":0,"failure":{"step":2,"seen":"no Tasks","kind":"step"}}"#;
    let stream = |result: &str| {
        format!("{}\n{}\n", envelope(2, "admitted", "{}"), envelope(3, "result", result))
    };
    let (receipt, _, _repo) = navigation_run(&confirmed(&stream(fail)), 1, "", |req| {
        req.navigation_only = true;
        req.hold = Some(false);
    });
    assert_eq!(receipt.result, ReceiptResult::Fail, "{:?}", receipt.failure);
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.code, FailureCode::PlanStepFailed);
    assert!(failure.next_action.ends_with(NAVIGATION_STEP), "{}", failure.next_action);
    assert!(!failure.next_action.contains(MODE_STEP), "{}", failure.next_action);

    for (code, mapped, next) in [
        (
            "NAVIGATION_ONLY_DIALOG",
            FailureCode::NavigationOnlyDialog,
            "answer the dialog on the device by hand, then re-run",
        ),
        (
            "INTERACTION_POLICY_VIOLATION",
            FailureCode::InteractionPolicyViolation,
            "report the code and run ID; this is a QaReN defect",
        ),
    ] {
        let refusal = serde_json::json!({ "verdict": "REFUSED", "code": code, "message": "nothing was sent" });
        let (receipt, _, _repo) = navigation_run(&stream(&refusal.to_string()), 4, "", |req| {
            req.navigation_only = true
        });
        assert_eq!(receipt.result, ReceiptResult::Refused, "{code}");
        let failure = receipt.failure.as_ref().unwrap();
        assert_eq!(failure.code, mapped, "{code}");
        assert_eq!(failure.next_action.as_str(), next, "{code}");
        assert!(failure.detail.matches(code).count() <= 1, "{}", failure.detail);
    }
}
