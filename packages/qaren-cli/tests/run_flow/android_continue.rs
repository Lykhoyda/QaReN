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

// D-R11: the kept app asked this run's new Metro for a bundle, so its JavaScript reloaded in the same process and the
// state it kept is gone; an unreadable count proves nothing either way. Before step 1 the core refuses; during the
// walk the CLI reads the count before teardown. Either way the check refuses and offers no relaunch.
#[test]
fn a_continued_android_check_whose_kept_app_reloaded_is_refused_as_unproven() {
    let before_walk = serde_json::json!({
        "verdict":"REFUSED","code":"CONTINUATION_UNPROVEN",
        "message":"the kept app asked this run's Metro for a bundle, so its JavaScript reloaded (app_reloaded)"
    });
    let cases: [(
        &str,
        Option<&'static [(&'static str, &'static str)]>,
        String,
        i32,
        Reason,
        bool,
    ); 3] = [
        (
            "before step 1",
            Some(NO_BUNDLE),
            walk_stdout(before_walk),
            4,
            Reason::AppReloaded,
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
        assert_eq!(
            continued.record().continuation.as_ref(),
            Some(continuation),
            "{case}"
        );
    }
}
