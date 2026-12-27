// Source: the report that every case of a live Android walk must relaunch the app, so in-memory state and
// one-time screens are lost between cases, and the request to allow `check --continue-from` on Android under the iOS
// rules.
use super::*;
use qaren::continuation::{Reason, State};

const KEPT_PID: i32 = 4242;

struct Continue {
    repo: common::TempRepo,
    req: RunRequest,
    apk_sha256: String,
}

// A first Android check that builds, installs, walks and records its app process, then a check that continues
// from it under another run id.
fn continue_from_first_check(relaunch_if_unproven: bool) -> Continue {
    let (repo, app) = app_repo();
    let mut first = android_request(&repo, &app);
    first.runs_root = repo.join("runs-first");
    let mut mock = android_mock();
    script_android_preflight(&mut mock, &repo, ONE_EMULATOR, EMULATOR);
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    mock.expect_run("ls-files", CmdOutput::success(""));
    mock.expect_run("check-ignore -q android/", CmdOutput::success(""));
    script_android_finite_build(&mut mock, PREBUILD, 5000, 0);
    script_android_gradle_build(&mut mock, GRADLE);
    script_lock_read(&mut mock, POWER, WINDOW_POLICY);
    script_android_install_launch(&mut mock, 0);
    script_android_app_tick(&mut mock, CmdOutput::success("4242\n"));
    script_android_walk_release(&mut mock, false);
    let receipt = run(&mut mock, &first);
    assert_eq!(receipt.result, ReceiptResult::Pass, "{}", receipt.to_json());
    assert_eq!(mock.remaining(), 0);

    let mut source = RunRecord::load(&first.runs_root, &run_id()).unwrap();
    let recorded = source
        .app_process
        .clone()
        .expect("an Android check records its app process");
    assert_eq!(recorded.identity.pid(), Some(KEPT_PID));
    let mut req = android_request(&repo, &app);
    req.runs_root = repo.join("runs-continue");
    source.run_id = "check-source".into();
    source.save(&req.runs_root).unwrap();
    req.continuation = Some(qaren::continuation::Request {
        from_run: "check-source".into(),
        relaunch_if_unproven,
    });
    Continue {
        repo,
        req,
        apk_sha256: hex_sha256(b"built apk"),
    }
}

impl Continue {
    // Preflight through the build plan, which reuses the stored APK.
    fn until_decision(&self) -> MockRunner {
        let mut mock = android_mock();
        script_android_preflight(&mut mock, &self.repo, ONE_EMULATOR, EMULATOR);
        mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
        mock.expect_run("ls-files", CmdOutput::success(""));
        mock
    }

    fn kept(&self, mock: &mut MockRunner) {
        script_android_app_identity(mock, KEPT_PID, &self.apk_sha256);
    }

    // The decision on the kept app, then Metro and the launcher event, through readiness, the walk and teardown.
    fn walked(&self, mut mock: MockRunner, stdout: &str, exit: i32) -> (MockRunner, Receipt) {
        self.kept(&mut mock);
        script_lock_read(&mut mock, POWER, WINDOW_POLICY);
        script_android_reverse_and_metro(
            &mut mock,
            Some(CmdOutput::success("")),
            AndroidMetro::default(),
        );
        mock.expect_run(
            "monkey --pct-syskeys 0 -p com.rndevagent.testapp",
            CmdOutput::success(""),
        );
        self.kept(&mut mock);
        script_android_app_tick(&mut mock, CmdOutput::success("4242\n"));
        self.kept(&mut mock);
        script_android_walk_exit(&mut mock, stdout, Some(exit));
        script_borrowed_release(&mut mock, false);
        let receipt = run(&mut mock, &self.req);
        (mock, receipt)
    }

    // The decision on the kept app, then Metro and the launcher event that brings the app to the front.
    fn until_foreground(&self) -> MockRunner {
        let mut mock = self.until_decision();
        self.kept(&mut mock);
        script_lock_read(&mut mock, POWER, WINDOW_POLICY);
        script_android_reverse_and_metro(
            &mut mock,
            Some(CmdOutput::success("")),
            AndroidMetro::default(),
        );
        mock.expect_run(
            "monkey --pct-syskeys 0 -p com.rndevagent.testapp",
            CmdOutput::success(""),
        );
        mock
    }

    fn record(&self) -> RunRecord {
        RunRecord::load(&self.req.runs_root, &run_id()).unwrap()
    }
}

fn metro_counts(
    mock: &mut MockRunner,
    runs_root: &Path,
    written: &'static [(&'static str, &'static str)],
) {
    let logs = runs_root.join(run_id()).join("logs");
    mock.observe = Some(Box::new(move |spec| {
        if let Some((_, requests)) = written.iter().find(|(label, _)| *label == spec.label) {
            std::fs::create_dir_all(&logs).unwrap();
            std::fs::write(logs.join("metro.bundle-requests"), requests).unwrap();
        }
    }));
}

// The manifest warm-up is Metro's first request; it asks for no bundle.
const NO_BUNDLE: &[(&str, &str)] = &[("metro-manifest", "0\n")];

fn sent_payload(mock: &MockRunner) -> serde_json::Value {
    let sent: serde_json::Value =
        serde_json::from_str(mock.piped_stdin_text(mock.piped_stdin.len() - 1).trim()).unwrap();
    sent["payload"].clone()
}

fn refused(receipt: &Receipt, reason: Reason) -> &qaren::failure::Failure {
    assert_eq!(
        receipt.result,
        ReceiptResult::Refused,
        "{}",
        receipt.to_json()
    );
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.code, FailureCode::ContinuationUnproven);
    assert!(
        failure.detail.as_str().contains(&format!("({reason})")),
        "{failure:?}"
    );
    failure
}

// D-R1: the second check walks on the same process with no install, force-stop, launch URL or dev-button write.
#[test]
fn a_continued_android_check_walks_on_the_kept_app_without_installing_or_relaunching() {
    let continued = continue_from_first_check(false);
    let mut mock = continued.until_decision();
    metro_counts(&mut mock, &continued.req.runs_root, NO_BUNDLE);

    let (mock, receipt) = continued.walked(mock, &pass_stdout(), 0);

    assert_eq!(receipt.result, ReceiptResult::Pass, "{}", receipt.to_json());
    assert_eq!(mock.remaining(), 0);
    let continuation = receipt.continuation.as_ref().unwrap();
    assert_eq!(continuation.state, State::Continued);
    assert_eq!(continuation.from_run, "check-source");
    for call in &mock.calls {
        let rendered = call.rendered();
        for never in [
            "install -r",
            "force-stop",
            "am start",
            "exp+",
            "run-as",
            "showFab",
        ] {
            assert!(!rendered.contains(never), "{rendered}");
        }
    }
    let payload = sent_payload(&mock);
    assert_eq!(payload["continued"]["pid"], KEPT_PID);
    assert!(payload["continued"]["bundleRequests"]
        .as_str()
        .unwrap()
        .ends_with("/logs/metro.bundle-requests"));
    assert!(
        payload["target"].get("androidLaunchUrl").is_none(),
        "{payload}"
    );
    let record = continued.record();
    assert_eq!(record.continuation.as_ref(), Some(continuation));
    assert!(record.resources.app_install.is_none());
}

// D-R1 across the process boundary: the request this CLI sends for a continued Android check is the one the
// shipped core parser admits, so the second walk can start on the kept app.
#[test]
fn the_core_admits_the_continued_android_request_this_cli_sends() {
    let continued = continue_from_first_check(false);
    let mut mock = continued.until_decision();
    metro_counts(&mut mock, &continued.req.runs_root, NO_BUNDLE);
    let (mock, receipt) = continued.walked(mock, &pass_stdout(), 0);
    assert_eq!(receipt.result, ReceiptResult::Pass, "{}", receipt.to_json());
    let line = mock.piped_stdin_text(mock.piped_stdin.len() - 1);
    let wire = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .join("qaren-core/dist/qa/wire.js");
    let script = r#"
        const {parsePrivateRequest} = await import(process.argv[1]);
        let line = '';
        for await (const chunk of process.stdin) line += chunk;
        const {request} = parsePrivateRequest(line.trim());
        process.stdout.write(JSON.stringify({platform: request.platform, continued: request.continued}));
    "#;
    let mut child = std::process::Command::new("node")
        .args(["--input-type=module", "-e", script, wire.to_str().unwrap()])
        // The core reads a saved session from QAREN_HOME as it loads, so it gets a home of its own.
        .env("QAREN_HOME", continued.repo.join("home"))
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    {
        use std::io::Write;
        child
            .stdin
            .take()
            .unwrap()
            .write_all(line.as_bytes())
            .unwrap();
    }
    let output = child.wait_with_output().unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let parsed: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(parsed["platform"], "android");
    assert_eq!(parsed["continued"]["pid"], KEPT_PID);
    assert!(parsed["continued"]["bundleRequests"]
        .as_str()
        .unwrap()
        .ends_with("/logs/metro.bundle-requests"));
}

// D-R2, D-R3, D-R4 and D-R5: each change found before the walk refuses with exit 4 before anything on the device
// changes.
#[test]
fn a_continued_android_check_refuses_before_any_device_change_when_the_kept_app_changed() {
    let rebooted = "0b9e2d41-7c55-4a36-9e41-5b2f0c7d8e11";
    let cases: [(&str, Reason, &dyn Fn(&mut MockRunner, &str)); 4] = [
        ("killed", Reason::AppNotRunning, &|mock, _| {
            mock.expect_run(
                "random/boot_id",
                CmdOutput::success(&format!("{BOOT_ID}\n")),
            );
            mock.expect_run("pidof com.rndevagent.testapp", CmdOutput::failed(1, ""));
        }),
        ("relaunched", Reason::AppProcessChanged, &|mock, sha| {
            script_android_app_identity_on(mock, 5120, 61_200, BOOT_ID, sha);
        }),
        ("rebooted", Reason::AppProcessChanged, &|mock, sha| {
            script_android_app_identity_on(mock, KEPT_PID, 56366, rebooted, sha);
        }),
        ("apk replaced", Reason::AppProcessChanged, &|mock, _| {
            script_android_app_identity_on(
                mock,
                KEPT_PID,
                56366,
                BOOT_ID,
                &hex_sha256(b"other apk"),
            );
        }),
    ];
    for (case, reason, observed) in cases {
        let continued = continue_from_first_check(false);
        let mut mock = continued.until_decision();
        observed(&mut mock, &continued.apk_sha256);

        let receipt = run(&mut mock, &continued.req);

        let failure = refused(&receipt, reason);
        assert!(
            failure.next_action.contains("--relaunch-if-unproven"),
            "{case}: {failure:?}"
        );
        assert_eq!(mock.remaining(), 0, "{case}: {:?}", labels(&mock));
        for call in &mock.calls {
            let rendered = call.rendered();
            for never in ["install -r", "monkey", "am start", "force-stop"] {
                assert!(!rendered.contains(never), "{case}: {rendered}");
            }
        }
    }
}

fn killed(mock: &mut MockRunner) {
    mock.expect_run(
        "random/boot_id",
        CmdOutput::success(&format!("{BOOT_ID}\n")),
    );
    mock.expect_run("pidof com.rndevagent.testapp", CmdOutput::failed(1, ""));
}

fn teardown_before_the_walk(mock: &mut MockRunner) {
    script_metro_teardown(mock, EMULATOR, None);
    mock.expect_run("adb version", CmdOutput::success(ADB_CLIENT_41));
    common::script_reverse_removed(mock);
}

fn walk_stdout(result: serde_json::Value) -> String {
    format!(
        "{}\n{}\n",
        envelope(2, "admitted", "{}"),
        envelope(3, "result", &result.to_string())
    )
}

// D-R7: with --relaunch-if-unproven a kept app that is gone is installed and launched as a plain check would.
#[test]
fn a_continued_android_check_whose_kept_app_is_gone_relaunches_when_asked() {
    let continued = continue_from_first_check(true);
    let mut mock = continued.until_decision();
    killed(&mut mock);
    script_lock_read(&mut mock, POWER, WINDOW_POLICY);
    script_installed_app_hash(&mut mock, &hex_sha256(b"other apk"));
    script_android_install_launch(&mut mock, 0);
    script_android_app_tick(&mut mock, CmdOutput::success("4242\n"));
    script_android_walk_release(&mut mock, false);

    let receipt = run(&mut mock, &continued.req);

    assert_eq!(receipt.result, ReceiptResult::Pass, "{}", receipt.to_json());
    assert_eq!(mock.remaining(), 0, "{:?}", labels(&mock));
    let continuation = receipt.continuation.as_ref().unwrap();
    assert_eq!(continuation.state, State::Relaunched);
    assert_eq!(continuation.reason, Some(Reason::AppNotRunning));
    assert!(sent_payload(&mock).get("continued").is_none());
}

// D-R6: the walk saw the kept process change at a line; the continuation ends lost there and the check refuses.
#[test]
fn a_continued_android_walk_that_left_the_kept_process_records_it_lost_at_that_line() {
    let continued = continue_from_first_check(false);
    let mut mock = continued.until_decision();
    metro_counts(&mut mock, &continued.req.runs_root, NO_BUNDLE);
    let refused_row: serde_json::Value = serde_json::from_str(
        &row(3, "step").replace("\"outcome\":\"pass\"", "\"outcome\":\"fail\""),
    )
    .unwrap();
    let changed = serde_json::json!({
        "verdict":"REFUSED","code":"APP_PROCESS_CHANGED","message":"the app's process changed",
        "steps":[refused_row],"refusedPlanLine":3,
        "failure":{"step":3,"seen":"the app's process changed"},
        "continuityEvents":[{"signal":"app-process-changed","atMs":103_000,"line":3,"counted":true}]
    });

    let (mock, receipt) = continued.walked(mock, &walk_stdout(changed), 4);

    assert_eq!(
        receipt.result,
        ReceiptResult::Refused,
        "{}",
        receipt.to_json()
    );
    assert_eq!(mock.remaining(), 0, "{:?}", labels(&mock));
    let continuation = receipt.continuation.as_ref().unwrap();
    assert_eq!(continuation.state, State::Lost);
    assert_eq!(continuation.lost_at_line, Some(3));
    let summary = continuation.summary();
    assert!(
        summary.starts_with("continued from check-source, but"),
        "{summary}"
    );
    assert!(summary.contains("replaced at line 3"), "{summary}");
}

// The core's attach refuses before it compares the kept pid. When the identity read after the walk proves the kept
// app died, the continuation ends lost with that reason; while the kept app still runs, the attach refusal stands
// and the continuation is not called lost.
#[test]
fn a_continued_android_check_whose_kept_app_died_before_the_walk_records_it_lost() {
    for dead in [true, false] {
        let continued = continue_from_first_check(false);
        let mut mock = continued.until_decision();
        metro_counts(&mut mock, &continued.req.runs_root, NO_BUNDLE);
        continued.kept(&mut mock);
        script_lock_read(&mut mock, POWER, WINDOW_POLICY);
        script_android_reverse_and_metro(
            &mut mock,
            Some(CmdOutput::success("")),
            AndroidMetro::default(),
        );
        mock.expect_run(
            "monkey --pct-syskeys 0 -p com.rndevagent.testapp",
            CmdOutput::success(""),
        );
        continued.kept(&mut mock);
        script_android_app_tick(&mut mock, CmdOutput::success("4242\n"));
        continued.kept(&mut mock);
        let attach = format!(
            "{}\n",
            envelope(
                3,
                "result",
                &serde_json::json!({
                    "verdict":"REFUSED","code":"CDP_NOT_CONNECTED",
                    "message":"the app's JavaScript inspector did not answer"
                })
                .to_string()
            )
        );
        mock.expect_run("ls-files", CmdOutput::success(""));
        script_drift_status(&mut mock);
        mock.expect_spawn_piped("walk.js", 9000, &attach, Some(4));
        script_core_identity(&mut mock);
        script_drift_status(&mut mock);
        mock.expect_run("git", CmdOutput::success(&format!("{}\n", "b".repeat(40))));
        mock.expect_run(
            "git",
            CmdOutput::success("?? test-app/.qaren/config.yaml\0?? test-app/plan.md\0"),
        );
        if dead {
            killed(&mut mock);
        } else {
            continued.kept(&mut mock);
        }
        mock.expect_run("ps -A", CmdOutput::success("1 1 S\n6000 6000 S\n"));
        script_metro_teardown(&mut mock, EMULATOR, None);
        script_borrowed_release(&mut mock, false);

        let receipt = run(&mut mock, &continued.req);

        assert_eq!(mock.remaining(), 0, "dead {dead}: {:?}", labels(&mock));
        let continuation = receipt.continuation.as_ref().unwrap();
        assert_eq!(
            continued.record().continuation.as_ref(),
            Some(continuation),
            "dead {dead}"
        );
        if dead {
            refused(&receipt, Reason::AppNotRunning);
            assert_eq!(continuation.state, State::Lost);
            assert_eq!(continuation.reason, Some(Reason::AppNotRunning));
            assert!(!continuation.lost_in_walk);
        } else {
            assert_eq!(receipt.result, ReceiptResult::Refused);
            assert!(
                receipt
                    .failure
                    .as_ref()
                    .unwrap()
                    .detail
                    .as_str()
                    .starts_with("CDP_NOT_CONNECTED"),
                "{}",
                receipt.to_json()
            );
            assert_ne!(continuation.state, State::Lost);
        }
    }
}

// D-R11: the kept app asked this run's new Metro for a bundle, so its JavaScript reloaded in the same process and the
// state it kept is gone; an unreadable count proves nothing either way. Before step 1 the core refuses, naming the
// reason in a closed field because a run with secret inputs masks its sentence; during the walk the CLI reads the
// count. Either way the check refuses everywhere it records a verdict and offers no relaunch.
#[test]
fn a_continued_android_check_whose_kept_app_reloaded_is_refused_as_unproven() {
    let masked = |reason: &str| {
        walk_stdout(serde_json::json!({
            "verdict":"REFUSED","code":"CONTINUATION_UNPROVEN",
            "message":"[private output withheld]","continuation":reason
        }))
    };
    let cases: [(
        &str,
        Option<&'static [(&'static str, &'static str)]>,
        String,
        i32,
        Reason,
        bool,
    ); 4] = [
        (
            "before step 1",
            Some(NO_BUNDLE),
            masked("app_reloaded"),
            4,
            Reason::AppReloaded,
            false,
        ),
        (
            "before step 1, count unreadable",
            Some(NO_BUNDLE),
            masked("app_reload_unknown"),
            4,
            Reason::AppReloadUnknown,
            false,
        ),
        (
            "during the walk",
            Some(&[("metro-manifest", "0\n"), ("core-walk", "1\n")]),
            pass_stdout(),
            0,
            Reason::AppReloaded,
            true,
        ),
        (
            "count unreadable",
            None,
            pass_stdout(),
            0,
            Reason::AppReloadUnknown,
            true,
        ),
    ];
    for (case, counts, stdout, exit, reason, in_walk) in cases {
        let continued = continue_from_first_check(false);
        let mut mock = continued.until_decision();
        if let Some(counts) = counts {
            metro_counts(&mut mock, &continued.req.runs_root, counts);
        }

        let (mock, receipt) = continued.walked(mock, &stdout, exit);

        let failure = refused(&receipt, reason);
        assert!(
            !failure.next_action.contains("--relaunch-if-unproven"),
            "{case}: {failure:?}"
        );
        assert_eq!(mock.remaining(), 0, "{case}: {:?}", labels(&mock));
        let continuation = receipt.continuation.as_ref().unwrap();
        assert_eq!(continuation.state, State::Lost, "{case}");
        assert_eq!(continuation.reason, Some(reason), "{case}");
        assert_eq!(continuation.lost_in_walk, in_walk, "{case}");
        assert_eq!(continuation.lost_at_line, None, "{case}");
        let record = continued.record();
        assert_eq!(record.continuation.as_ref(), Some(continuation), "{case}");
        // Every verdict the run keeps says refused, and the walk's own rows stay as its evidence.
        assert_eq!(
            record.terminal.as_ref().unwrap().verdict,
            "REFUSED",
            "{case}"
        );
        assert_eq!(
            receipt.ledger.as_ref().unwrap().verdict,
            "REFUSED",
            "{case}"
        );
        let ledger: serde_json::Value = serde_json::from_str(
            &std::fs::read_to_string(continued.req.runs_root.join(run_id()).join("ledger.json"))
                .unwrap(),
        )
        .unwrap();
        assert_eq!(ledger["verdict"], "REFUSED", "{case}");
        assert_eq!(ledger["continuation"], reason.to_string(), "{case}");
        if in_walk {
            assert_eq!(ledger["steps"].as_array().map(Vec::len), Some(2), "{case}");
        }
    }
}

// Source: the report that a continued check refused its healthy app without saying that QaReN could not tell which
// process runs it.
#[test]
fn a_continued_android_check_says_when_the_core_could_not_tell_the_kept_process() {
    let continued = continue_from_first_check(false);
    let mut mock = continued.until_decision();
    metro_counts(&mut mock, &continued.req.runs_root, NO_BUNDLE);
    let cause = "QaReN could not tell which process runs the kept app before the walk (app_identity_unknown): the app's processes could not be read";
    let unread = serde_json::json!({
        "verdict":"REFUSED","code":"CONTINUATION_UNPROVEN","message":cause,
        "continuation":"app_identity_unknown"
    });

    let (mock, receipt) = continued.walked(mock, &walk_stdout(unread), 4);

    assert_eq!(mock.remaining(), 0, "{:?}", labels(&mock));
    let failure = refused(&receipt, Reason::AppIdentityUnknown);
    assert!(
        failure
            .evidence
            .iter()
            .any(|seen| seen.as_str().ends_with(cause)),
        "{failure:?}"
    );
    assert!(
        failure.next_action.contains("Android: adb answers"),
        "{failure:?}"
    );
    let continuation = receipt.continuation.as_ref().unwrap();
    assert_eq!(continuation.state, State::Lost);
    assert_eq!(continuation.reason, Some(Reason::AppIdentityUnknown));
    let summary = continuation.summary();
    assert!(
        summary.contains("could not tell which process"),
        "{summary}"
    );
}

// Source: the README's promise that a kept app lost before the walk is refused by its own reason: ended, replaced, or
// a process QaReN could not read. The check reads it after bringing the app to the front, then once the app is ready.
#[test]
fn a_continued_android_check_whose_kept_app_is_lost_before_the_walk_names_what_it_read() {
    const NO_ANSWER: &str = "gave no answer QaReN could use";
    let answers: [(Reason, &dyn Fn(&mut MockRunner, &str)); 3] = [
        (Reason::AppNotRunning, &|mock, _| killed(mock)),
        (Reason::AppProcessChanged, &|mock, sha| {
            script_android_app_identity_on(mock, 5120, 61_200, BOOT_ID, sha);
        }),
        (Reason::AppIdentityUnknown, &|mock, _| {
            mock.expect_run(
                "random/boot_id",
                CmdOutput::failed(1, "error: device offline"),
            );
        }),
    ];
    for when in ["after QaReN brought it to the front", "once it was ready"] {
        for (reason, answer) in &answers {
            let case = format!("{reason} {when}");
            let continued = continue_from_first_check(false);
            let mut mock = continued.until_foreground();
            if when == "once it was ready" {
                continued.kept(&mut mock);
                script_android_app_tick(&mut mock, CmdOutput::success("4242\n"));
            }
            answer(&mut mock, &continued.apk_sha256);
            teardown_before_the_walk(&mut mock);

            let receipt = run(&mut mock, &continued.req);

            assert_eq!(mock.remaining(), 0, "{case}: {:?}", labels(&mock));
            let failure = refused(&receipt, *reason);
            let evidence: Vec<&str> = failure
                .evidence
                .iter()
                .map(|seen| seen.as_str())
                .filter(|seen| seen.contains(NO_ANSWER))
                .collect();
            if *reason == Reason::AppIdentityUnknown {
                assert_eq!(evidence.len(), 1, "{case}: {failure:?}");
                assert!(evidence[0].contains(when), "{case}: {failure:?}");
            } else {
                assert!(evidence.is_empty(), "{case}: {failure:?}");
            }
            let continuation = receipt.continuation.as_ref().unwrap();
            assert_eq!(continuation.state, State::Lost, "{case}");
            assert_eq!(continuation.reason, Some(*reason), "{case}");
            assert!(!continuation.lost_in_walk, "{case}");
            assert_eq!(
                continued.record().continuation.as_ref(),
                Some(continuation),
                "{case}"
            );
        }
    }
}

// Source: the README's promise that a kept app that ends while QaReN waits for it to be ready is refused as not
// running, not as replaced. The wait lists no process for its whole minute before it gives up.
#[test]
fn a_continued_android_check_whose_kept_app_ends_during_the_wait_says_it_is_not_running() {
    let continued = continue_from_first_check(false);
    let mut mock = continued.until_foreground();
    continued.kept(&mut mock);
    for _ in 0..13 {
        script_android_app_tick(&mut mock, CmdOutput::failed(1, ""));
    }
    killed(&mut mock);
    teardown_before_the_walk(&mut mock);

    let receipt = run(&mut mock, &continued.req);

    assert_eq!(mock.remaining(), 0, "{:?}", labels(&mock));
    let failure = refused(&receipt, Reason::AppNotRunning);
    assert!(
        failure
            .evidence
            .iter()
            .any(|seen| seen.as_str().contains("readiness probes saw the kept app")),
        "{failure:?}"
    );
    let continuation = receipt.continuation.as_ref().unwrap();
    assert_eq!(continuation.state, State::Lost);
    assert_eq!(continuation.reason, Some(Reason::AppNotRunning));
    assert!(!continuation.lost_in_walk);
    assert_eq!(continued.record().continuation.as_ref(), Some(continuation));
}

// D-R11 on a USB phone: a reload found only after the walk still decides the verdict before teardown, so the
// nonpassing check removes the runner pair a passing phone check keeps.
#[test]
fn a_continued_phone_check_whose_kept_app_reloaded_during_the_walk_removes_the_runner_pair() {
    let (repo, app) = app_repo();
    let mut first = android_request(&repo, &app);
    first.runs_root = repo.join("runs-first");
    let mut mock = phone_check_until_walk(&repo, &app);
    script_android_walk_release(&mut mock, false);
    the_runner_pair_is_listed(&mut mock, true);
    let receipt = run(&mut mock, &first);
    assert_eq!(receipt.result, ReceiptResult::Pass, "{}", receipt.to_json());
    assert_eq!(receipt.cleanup["android_runner_packages"], "kept");
    let mut source = RunRecord::load(&first.runs_root, &run_id()).unwrap();
    let mut req = android_request(&repo, &app);
    req.runs_root = repo.join("runs-continue");
    source.run_id = "check-source".into();
    source.save(&req.runs_root).unwrap();
    req.continuation = Some(qaren::continuation::Request {
        from_run: "check-source".into(),
        relaunch_if_unproven: false,
    });
    let apk_sha256 = hex_sha256(b"built apk");

    let mut mock = android_mock();
    android_until_borrow(&repo, &mut mock);
    script_phone_borrow(&mut mock, PHONE_BESIDE_OFFLINE_EMULATOR);
    script_android_after_borrow(&mut mock, &repo);
    mock.expect_run("pnpm install --frozen-lockfile", CmdOutput::success(""));
    mock.expect_run("ls-files", CmdOutput::success(""));
    metro_counts(
        &mut mock,
        &req.runs_root,
        &[("metro-manifest", "0\n"), ("core-walk", "1\n")],
    );
    script_android_app_identity(&mut mock, KEPT_PID, &apk_sha256);
    script_lock_read(&mut mock, POWER, &secure_hidden());
    script_android_reverse_and_metro(
        &mut mock,
        Some(CmdOutput::success("")),
        AndroidMetro::default(),
    );
    mock.expect_run(
        "monkey --pct-syskeys 0 -p com.rndevagent.testapp",
        CmdOutput::success(""),
    );
    script_android_app_identity(&mut mock, KEPT_PID, &apk_sha256);
    script_android_app_tick(&mut mock, CmdOutput::success("4242\n"));
    script_android_app_identity(&mut mock, KEPT_PID, &apk_sha256);
    script_android_walk_exit(&mut mock, &pass_stdout(), Some(0));
    script_borrowed_release(&mut mock, false);
    the_two_runner_packages_are_removed(&mut mock);

    let receipt = run(&mut mock, &req);

    refused(&receipt, Reason::AppReloaded);
    assert_eq!(mock.remaining(), 0, "{:?}", labels(&mock));
    assert_eq!(receipt.cleanup["android_runner_packages"], "removed");
    let record = RunRecord::load(&req.runs_root, &run_id()).unwrap();
    assert!(!record.resources.android_runner_packages_kept);
    assert_eq!(record.terminal.as_ref().unwrap().verdict, "REFUSED");
}

// The built core's preflight, given the bytes and environment this CLI sent: the key reaches it unless the spec
// removes it. Every fetch is answered by a stub that names itself on stderr, so no request leaves the test and a
// model call shows as a line there.
fn real_core_preflight(
    home: &Path,
    spec: &CmdSpec,
    bytes: &[u8],
) -> (Option<i32>, serde_json::Value, String) {
    let walk = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .join("qaren-core/dist/qa/walk.js");
    let stub = "data:text/javascript,globalThis.fetch=async()=>{process.stderr.write('FETCH\\n');throw new Error('offline')}";
    let mut command = std::process::Command::new("node");
    command.env("QAREN_HOME", home).args([
        "--import",
        stub,
        walk.to_str().unwrap(),
        "--preflight-stdin",
    ]);
    if spec.unset.iter().any(|name| name == "TYPESAFE_API_KEY") {
        command.env_remove("TYPESAFE_API_KEY");
    } else {
        command.env("TYPESAFE_API_KEY", "synthetic-key-0000");
    }
    let mut child = command
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    {
        use std::io::Write;
        child.stdin.take().unwrap().write_all(bytes).unwrap();
    }
    let output = child.wait_with_output().unwrap();
    let reply = serde_json::from_slice(&output.stdout).unwrap_or(serde_json::Value::Null);
    (
        output.status.code(),
        reply,
        String::from_utf8_lossy(&output.stderr).into_owned(),
    )
}

// D-R9: a continued Android check whose earlier check saw private text sends no plan line to Jev. Its preflight child
// starts without the model key. A line only the model can read refuses before any device with JEV_WITHHELD and no
// probe or classification call; a literal plan still passes preflight with no call.
#[test]
fn a_continued_android_check_with_private_history_sends_no_plan_line_to_jev() {
    const INVENTORY: &str = r#"{"ok":true,"inputProtocol":1,"requiredInputs":[]}"#;
    for (case, plan, refuses) in [
        ("phrase", "1. Tap the tasks tab\n✓ \"Tasks\"\n", true),
        ("literal", "1. Tap \"Tasks\"\n✓ \"Tasks\"\n", false),
    ] {
        let continued = continue_from_first_check(false);
        let mut source = RunRecord::load(&continued.req.runs_root, "check-source").unwrap();
        source.app_process.as_mut().unwrap().private_history = true;
        source.save(&continued.req.runs_root).unwrap();
        std::fs::write(&continued.req.plan_file, plan).unwrap();
        let until_preflight = |reply: CmdOutput| {
            let mut mock = android_mock();
            mock.environment
                .insert("TYPESAFE_API_KEY".into(), "synthetic-key-0000".into());
            mock.expect_run("node --version", CmdOutput::success("v26.8.1\n"));
            mock.expect_run("walk.js --preflight-stdin", CmdOutput::success(INVENTORY));
            mock.expect_run("walk.js --preflight-stdin", reply);
            mock
        };
        // The bytes the CLI sends, then the built core's reply to exactly those bytes.
        let mut mock = until_preflight(CmdOutput::failed(4, "{}"));
        run(&mut mock, &continued.req);
        let sent = mock.private_inputs[1].clone();
        let request: serde_json::Value =
            serde_json::from_slice(sent.split(|b| *b == b'\n').next().unwrap()).unwrap();
        assert_eq!(request["privateHistory"], true, "{case}");
        let spec = mock
            .calls
            .iter()
            .filter(|call| call.rendered().contains("--preflight-stdin"))
            .nth(1)
            .unwrap()
            .clone();
        assert!(
            spec.unset.iter().any(|name| name == "TYPESAFE_API_KEY"),
            "{case}: {spec:?}"
        );
        let home = continued.repo.join("home");
        let (exit, reply, stderr) = real_core_preflight(&home, &spec, &sent);
        assert!(!stderr.contains("FETCH"), "{case}: {stderr}");
        assert_eq!(reply["jev"]["calls"], 0, "{case}: {reply}");
        // An older core ignores privateHistory; started the same way, it still has no key to reach Jev with.
        let mut older = request.clone();
        older.as_object_mut().unwrap().remove("privateHistory");
        let mut older_bytes = serde_json::to_vec(&older).unwrap();
        older_bytes.push(b'\n');
        older_bytes.extend(sent.splitn(2, |b| *b == b'\n').nth(1).unwrap());
        let (_, older_reply, older_stderr) = real_core_preflight(&home, &spec, &older_bytes);
        assert!(!older_stderr.contains("FETCH"), "{case}: {older_stderr}");

        let mut output = CmdOutput::success(&reply.to_string());
        output.exit_code = exit;
        let mut mock = until_preflight(output);
        if refuses {
            assert_eq!(
                (exit, &reply["code"]),
                (Some(4), &"JEV_WITHHELD".into()),
                "{reply}"
            );
            let receipt = run(&mut mock, &continued.req);
            assert_eq!(
                receipt.result,
                ReceiptResult::Refused,
                "{}",
                receipt.to_json()
            );
            let failure = receipt.failure.as_ref().unwrap();
            assert_eq!(failure.phase, "preflight");
            assert!(
                failure.detail.as_str().starts_with("JEV_WITHHELD: "),
                "{failure:?}"
            );
            assert!(
                failure.detail.as_str().contains(
                    "line 1: this line needs the model, and no line is sent to it after the check this one continues saw private text"
                ),
                "{failure:?}"
            );
            // A continued check never runs with --installed-app, so advice naming it would not help.
            assert!(
                failure
                    .next_action
                    .as_str()
                    .contains("or start a new check without --continue-from"),
                "{failure:?}"
            );
            assert!(
                !format!(
                    "{} {}",
                    failure.detail.as_str(),
                    failure.next_action.as_str()
                )
                .contains("installed-app"),
                "{failure:?}"
            );
            assert_eq!(mock.remaining(), 0);
        } else {
            assert_eq!(
                (exit, &reply["jevRequired"]),
                (Some(0), &false.into()),
                "{reply}"
            );
            // Past preflight the check borrows its device; this one finds none.
            mock.expect_run("adb version", CmdOutput::failed(1, "no adb"));
            let receipt = run(&mut mock, &continued.req);
            assert_ne!(
                receipt.failure.as_ref().unwrap().phase,
                "preflight",
                "{}",
                receipt.to_json()
            );
        }
        assert_eq!(mock.private_inputs[1], sent, "{case}");
    }
}

// Source: the review of the Android restart guard. A continued check keeps one app process, so the restart line could
// only fail after the step that restarts the app was sent: the check refuses it before it borrows a device.
#[test]
fn a_continued_android_check_refuses_the_restart_line_before_any_device_work() {
    const INVENTORY: &str = r#"{"ok":true,"inputProtocol":1,"requiredInputs":[]}"#;
    let continued = continue_from_first_check(false);
    std::fs::write(
        &continued.req.plan_file,
        "1. Tap \"Restart\"\n2. Wait for the app to restart\n",
    )
    .unwrap();
    let until_preflight = |reply: CmdOutput| {
        let mut mock = android_mock();
        mock.expect_run("node --version", CmdOutput::success("v26.8.1\n"));
        mock.expect_run("walk.js --preflight-stdin", CmdOutput::success(INVENTORY));
        mock.expect_run("walk.js --preflight-stdin", reply);
        mock
    };
    // The bytes the CLI sends, then the built core's reply to exactly those bytes.
    let mut mock = until_preflight(CmdOutput::failed(4, "{}"));
    run(&mut mock, &continued.req);
    let spec = mock
        .calls
        .iter()
        .filter(|call| call.rendered().contains("--preflight-stdin"))
        .nth(1)
        .unwrap()
        .clone();
    let (exit, reply, stderr) = real_core_preflight(
        &continued.repo.join("home"),
        &spec,
        &mock.private_inputs[1].clone(),
    );
    assert_eq!(exit, Some(4), "{reply} {stderr}");

    let mut output = CmdOutput::success(&reply.to_string());
    output.exit_code = exit;
    let mut mock = until_preflight(output);
    let receipt = run(&mut mock, &continued.req);
    assert_eq!(
        receipt.result,
        ReceiptResult::Refused,
        "{}",
        receipt.to_json()
    );
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.code, FailureCode::PlanUnparseable);
    assert!(
        failure
            .detail
            .as_str()
            .contains("line 2: Wait for the app to restart cannot run with --continue-from"),
        "{failure:?}"
    );
    assert!(
        failure
            .next_action
            .as_str()
            .contains("without --continue-from"),
        "{failure:?}"
    );
    assert_eq!(mock.remaining(), 0);
}
