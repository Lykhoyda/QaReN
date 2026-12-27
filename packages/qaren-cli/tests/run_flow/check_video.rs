//! Intent: device QA of a restarted app found reports that said "Video withheld" beside a kept file, or named a
//! privacy reason, or nothing, when the app's process had changed; and receipts that advised --record to a check
//! that had it. A check's receipt and its report.md must say the same about the video.
use super::*;

/// What a run's report.md says about its video, apart from the policy it names in every report.
pub(super) fn video_lines(run_dir: &Path) -> Vec<String> {
    std::fs::read_to_string(run_dir.join("report.md"))
        .unwrap()
        .lines()
        .filter(|line| line.starts_with("- Video ") && !line.starts_with("- Video policy: "))
        .map(str::to_string)
        .collect()
}

#[derive(Clone, Copy)]
struct Said {
    video: &'static str,
    // The receipt's file and its verdict, for a video that was kept.
    kept: Option<&'static str>,
    next_step: Option<&'static str>,
    report: &'static str,
}

const STRICT: &str = "video: strict\n";
const FILE: &str = "media/video-published.mp4";
const INTERRUPTED: &str = "unavailable(app continuity was interrupted after admission)";

/// Turns the messages of a passed walk into those of one that failed (exit 1) or was refused (exit 4) at line 2.
fn end_at_line_2(messages: &mut [serde_json::Value], exit: i32) {
    for message in messages.iter_mut() {
        if message["type"] == "row" && message["payload"]["line"] == 2 {
            message["payload"]["outcome"] = "fail".into();
        }
    }
    let seen = "the walk stopped at \"Tasks\"";
    let result = &mut messages.last_mut().unwrap()["payload"];
    result["failure"] = serde_json::json!({"step":2,"seen":seen,"kind":"step"});
    result["steps"][1]["outcome"] = "fail".into();
    result["blocks"][0]["outcome"] = "fail".into();
    if exit == 1 {
        result["verdict"] = "FAIL".into();
    } else {
        result["verdict"] = "REFUSED".into();
        result["code"] = "APP_PROCESS_CHANGED".into();
        result["message"] = seen.into();
        result["refusedPlanLine"] = 2.into();
    }
}

// The media verdicts, the interruption and the event of each case are readings from recorded checks of the Test App on
// an Android emulator; an event's time counts from admission.
#[test]
fn a_recorded_check_says_the_same_about_its_video_in_the_receipt_and_the_report() {
    let changed = |line: u8, after_ms: u64, detail: serde_json::Value| serde_json::json!({"signal":"app-process-changed","line":line,"atMs":after_ms,"counted":true,"detail":detail});
    let unread = |line: u8, after_ms: u64| serde_json::json!({"signal":"app-process-unproven","line":line,"atMs":after_ms,"counted":true,"detail":{"unresolved":true}});
    let input_value = serde_json::json!({"reason":"input-value","line":5});
    let secure_field = serde_json::json!({"reason":"secure-field","line":7});
    let protected = Said {
        video: "available",
        kept: Some("withheld-privacy: a protected field or value was on screen in the published window (secure-field); keep this file local"),
        next_step: None,
        report: "- Video available: media/video-published.mp4; keep this file local: a protected field or value was on screen in the published window (secure-field).",
    };
    let planned = "to get a video, record a check whose plan does not restart the app";
    let gap = "this is a QaReN gap; include the run id in feedback";
    let crash_log = "check the app's crash log";
    let (pass, fail, refused) = (
        ReceiptResult::Pass,
        ReceiptResult::Fail,
        ReceiptResult::Refused,
    );
    for (name, result, (rules, strict, non_strict), cause, event, said) in [
        (
            "nothing to hide",
            pass,
            (STRICT, "eligible", Some("eligible")),
            None,
            None,
            Said {
                video: "available",
                kept: Some("eligible"),
                next_step: None,
                report: "- Video available: media/video-published.mp4",
            },
        ),
        (
            "a typed value on screen",
            pass,
            (STRICT, "withheld-privacy", Some("eligible")),
            Some(&input_value),
            None,
            Said {
                video: "available",
                kept: Some("withheld-privacy: screenshot privacy disallowed capture during the walk (input-value); keep this file local"),
                next_step: None,
                report: "- Video available: media/video-published.mp4; keep this file local: screenshot privacy disallowed capture during the walk (input-value).",
            },
        ),
        (
            "a password field on screen under non-strict rules",
            pass,
            ("video: non-strict\n", "withheld-privacy", Some("withheld-secret")),
            Some(&secure_field),
            None,
            protected,
        ),
        (
            "a password typed by the plan, without a video key",
            fail,
            ("", "withheld-fill", Some("withheld-secret")),
            Some(&secure_field),
            None,
            protected,
        ),
        (
            "no privacy verdict",
            fail,
            (STRICT, "unknown", None),
            None,
            None,
            Said {
                video: "available",
                kept: Some("unknown: video publication eligibility is missing or unknown; keep this file local"),
                next_step: None,
                report: "- Video available: media/video-published.mp4; keep this file local: video publication eligibility is missing or unknown.",
            },
        ),
        (
            "a crash without a privacy verdict",
            fail,
            (STRICT, "unknown", None),
            None,
            Some(changed(8, 9_360, serde_json::json!({"fromPid":4940}))),
            Said {
                video: INTERRUPTED,
                kept: None,
                next_step: Some(crash_log),
                report: "- Video unavailable: app continuity was interrupted after admission; the app's process changed or stopped at 0:09 after admission (line 8) (signal: app-process-changed, owner: app); times mark observation completion. Next step: check the app's crash log",
            },
        ),
        (
            "a restart by the plan with a typed value on screen",
            pass,
            (STRICT, "withheld-privacy", Some("eligible")),
            Some(&input_value),
            Some(changed(9, 14_144, serde_json::json!({"fromPid":8213,"planned":true,"toPid":9501}))),
            Said {
                video: INTERRUPTED,
                kept: None,
                next_step: Some(planned),
                report: "- Video unavailable: app continuity was interrupted after admission; the plan restarted the app at line 9 (signal: app-process-changed, owner: app). Next step: to get a video, record a check whose plan does not restart the app",
            },
        ),
        (
            "an unread process",
            pass,
            (STRICT, "eligible", Some("eligible")),
            None,
            Some(unread(8, 10_667)),
            Said {
                video: INTERRUPTED,
                kept: None,
                next_step: Some(gap),
                report: "- Video unavailable: app continuity was interrupted after admission; QaReN could not read the app's process at 0:10 after admission (line 8) (signal: app-process-unproven, owner: qaren); times mark observation completion. Next step: this is a QaReN gap; include the run id in feedback",
            },
        ),
        (
            "an unread process with a typed value on screen",
            fail,
            (STRICT, "withheld-privacy", Some("eligible")),
            Some(&input_value),
            Some(unread(6, 15_911)),
            Said {
                video: INTERRUPTED,
                kept: None,
                next_step: Some(gap),
                report: "- Video unavailable: app continuity was interrupted after admission; QaReN could not read the app's process at 0:15 after admission (line 6) (signal: app-process-unproven, owner: qaren); times mark observation completion. Next step: this is a QaReN gap; include the run id in feedback",
            },
        ),
        // The CLI does not take over the admission time of a refused walk, so its event has a line only.
        (
            "a refusal after a restart",
            refused,
            (STRICT, "eligible", Some("eligible")),
            None,
            Some(changed(5, 9_000, serde_json::json!({"fromPid":17639,"toPid":18197}))),
            Said {
                video: INTERRUPTED,
                kept: None,
                next_step: Some(crash_log),
                report: "- Video unavailable: app continuity was interrupted after admission; the app's process changed or stopped at line 5 (signal: app-process-changed, owner: app). Next step: check the app's crash log",
            },
        ),
        (
            "a refusal while the app kept running",
            refused,
            (STRICT, "eligible", Some("eligible")),
            None,
            None,
            Said {
                video: "unavailable(no admitted app frame was recorded)",
                kept: None,
                next_step: Some("run the check again; the run's verdict is not affected"),
                report: "- Video unavailable: no admitted app frame was recorded. Next step: run the check again; the run's verdict is not affected",
            },
        ),
    ] {
        let (repo, app) = app_repo();
        let mut req = android_request(&repo, &app);
        let config = std::fs::read_to_string(&req.config_path).unwrap();
        std::fs::write(&req.config_path, format!("{config}{rules}")).unwrap();
        req.record = true;
        // A failed or refused walk then ends with the same cleanup as a passed one.
        req.hold = Some(false);
        let mut runner = RecordedCheck(android_mock(), false, false, None);
        let mock = &mut runner.0;
        let exit = match result {
            ReceiptResult::Pass => 0,
            ReceiptResult::Fail => 1,
            _ => 4,
        };
        let interrupted = event.is_some();
        script_recorded_android_check(mock, &repo, 34, exit, |admitted| {
            let mut messages: Vec<serde_json::Value> = recorded_check_stdout(admitted)
                .lines()
                .map(|line| serde_json::from_str(line).unwrap())
                .collect();
            let ledger = &mut messages.last_mut().unwrap()["payload"];
            let fields = ledger.as_object_mut().unwrap();
            let policy = if rules == STRICT { "strict" } else { "non-strict" };
            fields.insert("videoPolicy".into(), policy.into());
            fields.insert("videoPublication".into(), strict.into());
            match non_strict {
                Some(verdict) => fields.insert("nonStrictPublication".into(), verdict.into()),
                None => fields.remove("nonStrictPublication"),
            };
            fields.insert("publicationInterrupted".into(), interrupted.into());
            if let Some(cause) = cause {
                let mut pictures = cause.clone();
                pictures["count"] = 8.into();
                fields.insert(
                    "mediaWithheld".into(),
                    serde_json::json!({"screenshots": pictures, "video": cause}),
                );
            }
            if let Some(mut event) = event {
                event["atMs"] = (admitted + event["atMs"].as_u64().unwrap()).into();
                fields.insert("continuityEvents".into(), serde_json::json!([event]));
            }
            if exit != 0 {
                end_at_line_2(&mut messages, exit);
            }
            messages.iter().map(|message| format!("{message}\n")).collect()
        });
        mock.expect_run("which ffmpeg", CmdOutput::success("/opt/ffmpeg\n"));
        mock.expect_run("ffmpeg", CmdOutput::success(""));
        mock.expect_run("ffprobe", CmdOutput::success("40.5\n"));
        if said.kept.is_some() {
            mock.expect_run("ffmpeg", CmdOutput::success(""));
            mock.expect_run("ffprobe", CmdOutput::success("29.4\n"));
        }

        let receipt = run(&mut runner, &req);

        assert_eq!(receipt.result, result, "{name}: {:?}", receipt.failure);
        assert_eq!(runner.0.remaining(), 0, "{name}: {:?}", labels(&runner.0));
        let outcome = |key: &str| receipt.outcomes.get(key).map(String::as_str);
        assert_eq!(outcome("video"), Some(said.video), "{name}");
        assert_eq!(outcome("video_file"), said.kept.map(|_| FILE), "{name}");
        assert_eq!(outcome("video_policy_verdict"), said.kept, "{name}");
        assert_eq!(outcome("video_next_step"), said.next_step, "{name}");
        let run_dir = req.runs_root.join(run_id());
        assert_eq!(run_dir.join(FILE).is_file(), said.kept.is_some(), "{name}");
        assert_eq!(video_lines(&run_dir), [said.report], "{name}");
    }
}

/// A passed walk during which the app's process also changed.
fn restarted_walk(admitted: u64, after_ms: u64, line: u8, detail: serde_json::Value) -> String {
    let mut messages: Vec<serde_json::Value> = recorded_check_stdout(admitted)
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    let result = &mut messages.last_mut().unwrap()["payload"];
    result["publicationInterrupted"] = true.into();
    result["continuityEvents"] = serde_json::json!([{"signal":"app-process-changed","line":line,"atMs":admitted + after_ms,"counted":true,"detail":detail}]);
    messages.iter().map(|message| format!("{message}\n")).collect()
}

fn assert_no_video(
    runner: &mut RecordedCheck,
    req: &RunRequest,
    why: &str,
    code: &str,
    step: &str,
) -> qaren::receipt::Receipt {
    let receipt = run(runner, req);
    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    assert_eq!(runner.0.remaining(), 0, "{:?}", labels(&runner.0));
    assert_eq!(receipt.outcomes["video"], format!("unavailable({why})"));
    assert_eq!(receipt.outcomes["videoReason"], code);
    assert_eq!(receipt.outcomes["video_next_step"], step);
    let line = format!("- Video unavailable: {}. Next step: {step}", why.replace('<', "\\<"));
    assert_eq!(video_lines(&req.runs_root.join(run_id())), [line]);
    receipt
}

// Intent, of this test and the next: offline QA of this change found checks that could record nothing and whose app
// also restarted. They named the restart; the next step was a plan without one, which would still have given no video.
#[test]
fn a_check_below_api_34_says_so_although_its_plan_restarts_the_app() {
    let (repo, app) = app_repo();
    let mut req = android_request(&repo, &app);
    req.record = true;
    let mut runner = RecordedCheck(android_mock(), false, false, None);
    let detail = serde_json::json!({"fromPid":8213,"planned":true,"toPid":9501});
    script_recorded_android_check(&mut runner.0, &repo, 33, 0, |admitted| {
        restarted_walk(admitted, 14_144, 1, detail)
    });
    assert_no_video(
        &mut runner,
        &req,
        "Android API <34 stops screen recording at 180 s",
        "android-unsupported",
        "use an emulator with API 34 or later to record",
    );
}

#[test]
fn a_check_whose_recorder_did_not_start_says_so_although_its_app_restarted() {
    let (repo, app) = app_repo();
    let mut runner = RecordedCheck(MockRunner::new(), false, false, None);
    let mock = &mut runner.0;
    script_preflight(mock, &repo);
    script_provision(mock);
    script_drift_status(mock);
    mock.expect_spawn_failure("recordVideo", "recorder spawn failure");
    script_host_probe(mock, UDID, hosts_absent());
    let detail = serde_json::json!({"fromPid":17639,"toPid":18197});
    let stdout = restarted_walk(mock.now_epoch_ms() + 4_100, 9_000, 2, detail);
    mock.expect_spawn_piped("walk.js", 9000, &stdout, Some(0));
    script_core_identity(mock);
    script_teardown(mock);
    assert_no_video(
        &mut runner,
        &record_request(&repo, &app),
        "recorder did not spawn",
        "recorder-failed",
        "run the check again; the run's verdict is not affected",
    );
}

// Intent, of this test and the next: review of this change found that a recorder that ran, but did not stop cleanly after
// the walk, left both files saying that the run ended early and that its capture is in media/.
#[test]
fn a_recorded_ios_check_whose_recorder_did_not_stop_cleanly_says_so() {
    let (repo, app) = app_repo();
    let mut runner = RecordedCheck(MockRunner::new(), false, false, None);
    let mock = &mut runner.0;
    let admitted = mock.now_epoch_ms() + 4_100;
    script_preflight(mock, &repo);
    script_provision(mock);
    script_drift_status(mock);
    script_recorder_start(mock);
    script_host_probe(mock, UDID, hosts_absent());
    mock.expect_spawn_piped("walk.js", 9000, &recorded_check_stdout(admitted), Some(0));
    script_core_identity(mock);
    script_drift_status(mock);
    mock.expect_run("git", CmdOutput::success(&format!("{}\n", "b".repeat(40))));
    mock.expect_run("git", CmdOutput::success(UNTRACKED_PLAN));
    mock.expect_run("ps -p 7100", CmdOutput::success(&format!("{LSTART}\n")));
    mock.expect_run("ps -p 7100", CmdOutput::success("S\n"));
    mock.expect_run("/bin/kill -INT 7100", CmdOutput::success(""));
    mock.expect_run("ps -p 7100", CmdOutput::failed(1, ""));
    // One unreadable process list: the recorder is not proven gone until the teardown asks again.
    mock.expect_run("ps -A", CmdOutput::failed(1, ""));
    script_app_process_record(mock, UDID);
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n6000 6000 S\n"));
    script_metro_teardown(mock, UDID, Some(hosts_absent()));
    mock.expect_run("ps -p 7100", CmdOutput::failed(1, ""));
    mock.expect_run("ps -p 7100", CmdOutput::failed(1, ""));
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));

    assert_no_video(
        &mut runner,
        &record_request(&repo, &app),
        "the recorder did not stop cleanly",
        "recorder-failed",
        "run the check again; the run's verdict is not affected",
    );
}

#[test]
fn a_recorded_android_check_whose_recording_could_not_be_pulled_says_so() {
    let (repo, app) = app_repo();
    let mut req = android_request(&repo, &app);
    req.record = true;
    let mut runner = RecordedCheck(android_mock(), false, false, None);
    let mock = &mut runner.0;
    script_recorded_android_walk(mock, &repo, 34, 0, recorded_check_stdout);
    let stop_without_pull = |mock: &mut MockRunner, interrupted: CmdOutput| {
        mock.expect_run("adb version", CmdOutput::success(ADB_CLIENT_41));
        mock.expect_run("shell pkill -INT -f", interrupted);
        mock.expect_run("shell pgrep -f", CmdOutput::failed(1, ""));
        mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
        mock.expect_run("pull", CmdOutput::failed(1, "No space left on device"));
        mock.expect_run("shell [ -e", CmdOutput::success(""));
    };
    stop_without_pull(mock, CmdOutput::success(""));
    script_android_app_identity(mock, 4242, &hex_sha256(b"built apk"));
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n6000 6000 S\n"));
    script_metro_teardown(mock, EMULATOR, None);
    // The teardown asks once more, after the recorder is gone.
    stop_without_pull(mock, CmdOutput::failed(1, ""));
    script_borrowed_release(mock, false);

    let receipt = assert_no_video(
        &mut runner,
        &req,
        "the recorder did not stop cleanly",
        "recorder-failed",
        "run the check again; the run's verdict is not affected",
    );
    assert!(
        receipt.cleanup["recorder"].contains("pull failed; media kept on device at "),
        "{}",
        receipt.cleanup["recorder"]
    );
    assert!(!req.runs_root.join(run_id()).join("media/raw.mp4").exists());
}

// Intent: a refused walk's result lost the restart of its app, so the pull request run said that no app frame was
// recorded. The true reason belongs in its receipt, its report and its public comment.
#[test]
fn a_refused_pull_request_walk_names_the_restart_of_its_app() {
    let (repo, app) = app_repo();
    let req = pr_request(&repo, &app);
    let run_dir = req.runs_root.join(run_id());
    let mut runner = Encoding(
        PrRunner {
            inner: MockRunner::new(),
            app: app.clone(),
            recorder_persisted_before_spawn: None,
            fail_core_spawn: false,
            planted_worktree_config: None,
            worktree_config_planted: false,
            fail_host_checkpoint: false,
        },
        None,
        0,
        false,
    );
    let mock = &mut runner.0.inner;
    let admitted = mock.now_epoch_ms() + 4_100;
    let mut messages: Vec<serde_json::Value> = recorded_check_stdout(admitted)
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    let result = &mut messages.last_mut().unwrap()["payload"];
    result["videoPublication"] = "eligible".into();
    result["publicationInterrupted"] = true.into();
    result["continuityEvents"] = serde_json::json!([{"signal":"app-process-changed","line":2,"atMs":admitted + 9_000,"counted":true}]);
    end_at_line_2(&mut messages, 4);
    let stdout: String = messages
        .iter()
        .map(|message| format!("{message}\n"))
        .collect();
    script_pr_preflight(mock, &repo, &run_dir.join("wt"));
    script_pr_provision(mock);
    script_pr_provenance_recheck(mock);
    script_drift_status(mock);
    script_recorder_start(mock);
    script_host_probe(mock, UDID, hosts_absent());
    mock.expect_spawn_piped("walk.js", 9000, &stdout, Some(4));
    script_core_identity(mock);
    script_drift_status(mock);
    script_pr_provenance_recheck(mock);
    script_recorder_stop(mock);
    script_pr_teardown_after_drift(mock);
    mock.expect_run("du -sk", CmdOutput::success("4\n"));
    mock.expect_run("worktree remove --force", CmdOutput::success(""));
    mock.expect_run("which ffmpeg", CmdOutput::success("/opt/ffmpeg\n"));
    mock.expect_run("ffmpeg", CmdOutput::success(""));
    mock.expect_run("ffprobe", CmdOutput::success("40.5\n"));
    mock.expect_run(
        "gh pr view https://github.com/o/r/pull/12",
        pr_view_json(PR_HEAD),
    );

    let receipt = run(&mut runner, &req);

    assert_eq!(
        receipt.result,
        ReceiptResult::Refused,
        "{:?}",
        receipt.failure
    );
    assert_eq!(
        runner.0.inner.remaining(),
        0,
        "{:?}",
        labels(&runner.0.inner)
    );
    let said = "Video not published: app continuity was interrupted after admission; the app's process changed or stopped at line 2 (signal: app-process-changed, owner: app); check the app's crash log";
    assert_eq!(receipt.outcomes["video_summary"], said);
    assert_eq!(video_lines(&run_dir), [format!("- {said}")]);
    let comment = pr_run_comment(&run_dir);
    assert!(comment.contains(said), "{comment}");
}
