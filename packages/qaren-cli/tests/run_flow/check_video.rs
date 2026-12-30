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

/// Turns the messages of a passed walk into those of one that failed (exit 1) or was refused (exit 4) at line 2. The
/// refusal names a changed process only when the result is interrupted.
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
        let restarted = result["publicationInterrupted"] == true;
        result["code"] = if restarted { "APP_PROCESS_CHANGED" } else { "SCROLL_NAVIGATED" }.into();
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
                video: "unavailable(the walk was refused, and a refused walk gets no video)",
                kept: None,
                next_step: None,
                report: "- Video unavailable: the walk was refused, and a refused walk gets no video",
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

/// Android's recorder is gone, but its recording stays on the device.
fn script_stop_without_pull(mock: &mut MockRunner, interrupted: CmdOutput) {
    mock.expect_run("adb version", CmdOutput::success(ADB_CLIENT_41));
    mock.expect_run("shell pkill -INT -f", interrupted);
    mock.expect_run("shell pgrep -f", CmdOutput::failed(1, ""));
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
    mock.expect_run("pull", CmdOutput::failed(1, "No space left on device"));
    mock.expect_run("shell [ -e", CmdOutput::success(""));
}

fn script_stop_with_pull(mock: &mut MockRunner) {
    mock.expect_run("adb version", CmdOutput::success(ADB_CLIENT_41));
    mock.expect_run("shell pkill -INT -f", CmdOutput::success(""));
    mock.expect_run("shell pgrep -f", CmdOutput::failed(1, ""));
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
    mock.expect_run("pull", CmdOutput::success(""));
    mock.expect_run("shell rm -f", CmdOutput::success(""));
}

/// The end of a walk whose recording was not copied at first: the teardown asks once more.
fn script_android_end_after_a_failed_pull(mock: &mut MockRunner, second_pull: bool) {
    script_stop_without_pull(mock, CmdOutput::success(""));
    script_android_app_identity(mock, 4242, &hex_sha256(b"built apk"));
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n6000 6000 S\n"));
    script_metro_teardown(mock, EMULATOR, None);
    if second_pull {
        script_stop_with_pull(mock);
    } else {
        script_stop_without_pull(mock, CmdOutput::failed(1, ""));
    }
    script_borrowed_release(mock, false);
}

// The reason names the first attempt, so it stays true when the teardown copies the recording after all.
#[test]
fn a_recorded_android_check_whose_first_pull_failed_says_so() {
    for second_pull in [false, true] {
        let (repo, app) = app_repo();
        let mut req = android_request(&repo, &app);
        req.record = true;
        let mut runner = RecordedCheck(android_mock(), false, false, None);
        let mock = &mut runner.0;
        script_recorded_android_walk(mock, &repo, 34, 0, recorded_check_stdout);
        script_android_end_after_a_failed_pull(mock, second_pull);

        let receipt = assert_no_video(
            &mut runner,
            &req,
            "the first attempt to copy the recording from the device failed",
            "copy-failed",
            "run the check again; the run's verdict is not affected",
        );
        let cleanup = &receipt.cleanup["recorder"];
        if second_pull {
            assert_eq!(cleanup, "removed");
        } else {
            assert!(cleanup.contains("pull failed; media kept on device at "), "{cleanup}");
        }
        let raw = req.runs_root.join(run_id()).join("media/raw.mp4");
        assert_eq!(raw.is_file(), second_pull);
    }
}

// A refused walk gets no video whatever became of its recording, so only the refusal is named and no other run is
// advised.
#[test]
fn a_refused_check_names_its_refusal_whatever_became_of_its_recording() {
    let refused = |admitted| walk_ended_at_line_2(admitted, 4, |_| {});
    for recording in ["encoded on iOS", "not encoded on Android", "not copied on Android"] {
        let (repo, app) = app_repo();
        let ios = recording.ends_with("iOS");
        let mut req = if ios {
            record_request(&repo, &app)
        } else {
            android_request(&repo, &app)
        };
        req.record = true;
        req.hold = Some(false);
        let device = if ios { MockRunner::new() } else { android_mock() };
        let mut runner = RecordedCheck(device, false, false, None);
        let mock = &mut runner.0;
        match recording {
            "encoded on iOS" => {
                let stdout = refused(mock.now_epoch_ms() + 4_100);
                script_preflight(mock, &repo);
                script_provision(mock);
                script_drift_status(mock);
                script_recorder_start(mock);
                script_host_probe(mock, UDID, hosts_absent());
                mock.expect_spawn_piped("walk.js", 9000, &stdout, Some(4));
                script_core_identity(mock);
                script_recorded_check_teardown(mock);
                script_whole_encode(mock);
            }
            "not encoded on Android" => {
                script_recorded_android_check(mock, &repo, 34, 4, refused);
                mock.expect_run("which ffmpeg", CmdOutput::failed(1, ""));
            }
            _ => {
                script_recorded_android_walk(mock, &repo, 34, 4, refused);
                script_android_end_after_a_failed_pull(mock, false);
            }
        }

        let receipt = run(&mut runner, &req);

        assert_eq!(receipt.result, ReceiptResult::Refused, "{:?}", receipt.failure);
        assert_eq!(runner.0.remaining(), 0, "{:?}", labels(&runner.0));
        assert_eq!(
            receipt.outcomes["video"],
            "unavailable(the walk was refused, and a refused walk gets no video)"
        );
        assert_eq!(receipt.outcomes["videoReason"], "walk-refused");
        assert!(!receipt.outcomes.contains_key("video_next_step"));
        let run_dir = req.runs_root.join(run_id());
        assert!(!run_dir.join(FILE).exists());
        assert_eq!(
            video_lines(&run_dir),
            ["- Video unavailable: the walk was refused, and a refused walk gets no video"]
        );
    }
}

#[test]
fn a_refused_run_that_could_not_record_keeps_that_reason() {
    let (repo, app) = app_repo();
    let mut req = android_request(&repo, &app);
    req.record = true;
    req.hold = Some(false);
    let mut runner = RecordedCheck(android_mock(), false, false, None);
    script_recorded_android_check(&mut runner.0, &repo, 33, 4, |admitted| {
        walk_ended_at_line_2(admitted, 4, |_| {})
    });

    let receipt = run(&mut runner, &req);

    assert_eq!(receipt.result, ReceiptResult::Refused, "{:?}", receipt.failure);
    assert_eq!(runner.0.remaining(), 0, "{:?}", labels(&runner.0));
    assert_eq!(receipt.outcomes["videoReason"], "android-unsupported");

    let pull_request = pull_request_run_with_a_secret_input(STRICT, 4, |_| {});
    assert_eq!(pull_request.receipt.result, ReceiptResult::Refused);
    assert_eq!(
        pull_request.receipt.outcomes["videoReason"],
        "runtime-input-withheld"
    );
}

#[test]
fn a_check_refused_before_its_app_was_admitted_still_says_that_no_frame_was_recorded() {
    let (repo, app) = app_repo();
    let mut req = android_request(&repo, &app);
    req.record = true;
    req.hold = Some(false);
    let mut runner = RecordedCheck(android_mock(), false, false, None);
    let mock = &mut runner.0;
    script_recorded_android_check(mock, &repo, 34, 4, |_| {
        let refusal = serde_json::json!({"verdict":"REFUSED","code":"PLAN_UNREADABLE","message":"line 1 has no step"});
        envelope(2, "result", &refusal.to_string()) + "\n"
    });
    mock.expect_run("which ffmpeg", CmdOutput::success("/opt/ffmpeg\n"));
    mock.expect_run("ffmpeg", CmdOutput::success(""));
    mock.expect_run("ffprobe", CmdOutput::success("40.5\n"));

    let receipt = run(&mut runner, &req);

    assert_eq!(receipt.result, ReceiptResult::Refused, "{:?}", receipt.failure);
    assert_eq!(runner.0.remaining(), 0, "{:?}", labels(&runner.0));
    assert_eq!(receipt.outcomes["videoReason"], "no-admitted-frame");
    assert_eq!(
        video_lines(&req.runs_root.join(run_id())),
        ["- Video unavailable: no admitted app frame was recorded. Next step: run the check again; the run's verdict is not affected"]
    );
}

#[test]
fn a_recorded_android_check_whose_first_removal_failed_says_the_copy_is_complete() {
    let (repo, app) = app_repo();
    let mut req = android_request(&repo, &app);
    req.record = true;
    let mut runner = RecordedCheck(android_mock(), false, false, None);
    let mock = &mut runner.0;
    script_recorded_android_walk(mock, &repo, 34, 0, recorded_check_stdout);
    let stop = |mock: &mut MockRunner, interrupted: CmdOutput| {
        mock.expect_run("adb version", CmdOutput::success(ADB_CLIENT_41));
        mock.expect_run("shell pkill -INT -f", interrupted);
        mock.expect_run("shell pgrep -f", CmdOutput::failed(1, ""));
        mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
    };
    stop(mock, CmdOutput::success(""));
    mock.expect_run("pull", CmdOutput::success(""));
    mock.expect_run("shell rm -f", CmdOutput::failed(1, "Permission denied"));
    script_android_app_identity(mock, 4242, &hex_sha256(b"built apk"));
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n6000 6000 S\n"));
    script_metro_teardown(mock, EMULATOR, None);
    // The teardown keeps the proven copy and only removes the file.
    stop(mock, CmdOutput::failed(1, ""));
    mock.expect_run("shell rm -f", CmdOutput::success(""));
    script_borrowed_release(mock, false);

    let receipt = assert_no_video(
        &mut runner,
        &req,
        "the recording was copied from the device, but the first attempt at its cleanup failed",
        "recorder-failed",
        "run the check again; the run's verdict is not affected",
    );
    assert_eq!(receipt.cleanup["recorder"], "removed");
    assert!(req.runs_root.join(run_id()).join("media/raw.mp4").is_file());
}

// A cancelled check names media/ only when the recording is there, not while it can still be on the device.
#[test]
fn a_check_cancelled_after_its_walk_says_where_its_recording_is() {
    for (second_pull, place) in [
        (
            false,
            "the recording can still be on the device; see cleanup.recorder in the receipt",
        ),
        (true, "the raw capture is kept in media/"),
    ] {
        let (repo, app) = app_repo();
        let mut req = android_request(&repo, &app);
        req.record = true;
        let mut runner = RecordedCheck(android_mock(), false, false, None);
        let mock = &mut runner.0;
        script_recorded_android_walk(mock, &repo, 34, 0, recorded_check_stdout);
        script_stop_without_pull(mock, CmdOutput::success(""));
        mock.expect_run("ps -A", CmdOutput::success("1 1 S\n6000 6000 S\n"));
        script_metro_teardown(mock, EMULATOR, None);
        if second_pull {
            script_stop_with_pull(mock);
        } else {
            script_stop_without_pull(mock, CmdOutput::failed(1, ""));
        }
        script_borrowed_release(mock, false);
        mock.cancel_after = Some(("shell pkill -INT -f".into(), "received SIGTERM".into()));

        let receipt = run(&mut runner, &req);

        assert_cancelled(&runner, &receipt);
        let run_dir = req.runs_root.join(run_id());
        let said = format!("recording started; the run ended before it was finalized; {place}");
        assert_eq!(receipt.outcomes["video"], format!("unavailable({said})"));
        assert_eq!(video_lines(&run_dir), [format!("- Video unavailable: {said}")]);
        assert_eq!(run_dir.join("media/raw.mp4").is_file(), second_pull);
        assert_eq!(
            receipt.cleanup["recorder"].contains("media kept on device at "),
            !second_pull,
            "{}",
            receipt.cleanup["recorder"]
        );
    }
}

#[test]
fn a_check_cancelled_before_its_walk_says_where_its_recording_is() {
    for (pulled, place) in [
        (
            false,
            "the recording can still be on the device; see cleanup.recorder in the receipt",
        ),
        (true, "the raw capture is kept in media/"),
    ] {
        let (repo, app) = app_repo();
        let mut req = android_request(&repo, &app);
        req.record = true;
        let mut runner = RecordedCheck(android_mock(), false, false, None);
        let mock = &mut runner.0;
        script_android_recorder_running(mock, &repo, 34);
        script_metro_teardown(mock, EMULATOR, None);
        if pulled {
            script_stop_with_pull(mock);
        } else {
            script_stop_without_pull(mock, CmdOutput::success(""));
        }
        script_borrowed_release(mock, false);
        mock.cancel_after = Some(("shell pgrep -f".into(), "received SIGTERM".into()));

        let receipt = run(&mut runner, &req);

        assert_cancelled(&runner, &receipt);
        assert!(!labels(&runner.0).iter().any(|label| label == "core-walk"));
        assert_eq!(
            receipt.outcomes["video"],
            format!("unavailable(recording started; the run ended before it was finalized; {place})")
        );
    }
}

const ENCODING_STEPS: [&str; 4] = ["which ffmpeg", "igndts", "ffprobe", "tpad"];

/// The encoder's commands up to the one after which the run is cancelled.
fn script_encode_cancelled_after(mock: &mut MockRunner, step: &str) {
    for (command, output) in [
        ("which ffmpeg", "/opt/ffmpeg\n"),
        ("igndts", ""),
        ("ffprobe", "40.5\n"),
        ("tpad", ""),
    ] {
        mock.expect_run(command, CmdOutput::success(output));
        if command == step {
            break;
        }
    }
    mock.cancel_after = Some((step.into(), "received SIGTERM".into()));
}

// A cancelled run refuses the encoder's commands, so what they answer is not why there is no video.
#[test]
fn a_check_cancelled_while_its_video_is_made_names_the_cancellation() {
    for step in ENCODING_STEPS {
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
        script_recorded_check_teardown(mock);
        script_encode_cancelled_after(mock, step);

        let receipt = run(&mut runner, &record_request(&repo, &app));

        assert_cancelled(&runner, &receipt);
        assert_eq!(receipt.outcomes["video"], "unavailable(received SIGTERM)", "{step}");
        assert_eq!(receipt.outcomes["videoReason"], "cancelled", "{step}");
        assert_eq!(receipt.outcomes["video_next_step"], "run the check again", "{step}");
        assert_eq!(
            video_lines(&repo.join("runs").join(run_id())),
            ["- Video unavailable: received SIGTERM. Next step: run the check again"],
            "{step}"
        );
    }
}

#[test]
fn a_video_that_was_complete_before_the_cancellation_stays_available() {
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
    script_recorded_check_teardown(mock);
    script_encode(mock, CmdOutput::success(""));
    let run_dir = repo.join("runs").join(run_id());
    let last_probe = format!("nokey=1 {}", run_dir.join(FILE).display());
    mock.cancel_after = Some((last_probe, "received SIGTERM".into()));

    let receipt = run(&mut runner, &record_request(&repo, &app));

    assert_cancelled(&runner, &receipt);
    assert_eq!(receipt.outcomes["video"], "available");
    assert_eq!(receipt.outcomes["video_file"], FILE);
}

#[test]
fn a_pull_request_run_cancelled_while_its_video_is_made_names_the_cancellation() {
    for step in ENCODING_STEPS {
        let run = recorded_pull_request_run(
            STRICT,
            0,
            |result| result["videoPublication"] = "eligible".into(),
            |mock| script_encode_cancelled_after(mock, step),
        );
        assert_eq!(run.receipt.result, ReceiptResult::Refused, "{step}");
        run.assert_says("cancelled", "Video not published: received SIGTERM; re-run qaren pr");
        // qaren publish needs it, so a cancelled run stays unpublished.
        assert!(!run.run_dir.join("pr.json").exists(), "{step}");
    }
}

// The core reports a cancelled walk as refused, but the cancellation is what ended it.
#[test]
fn a_pull_request_run_cancelled_during_its_walk_does_not_call_it_refused() {
    let (repo, app) = app_repo();
    let req = pr_request(&repo, &app);
    let run_dir = req.runs_root.join(run_id());
    let mut runner = pull_request_recording(&app);
    let mock = &mut runner.0.inner;
    script_pr_recorder_running(mock, &repo, &run_dir);
    let cancelled = serde_json::json!({"verdict":"REFUSED","code":"RUN_CANCELLED"});
    let stdout = format!(
        "{}\n{}\n{}\n",
        envelope(2, "admitted", "{}"),
        envelope(3, "row", &row(1, "step")),
        envelope(4, "result", &cancelled.to_string())
    );
    mock.expect_spawn_piped("walk.js", 9000, &stdout, None);
    script_core_identity(mock);
    script_recorder_stop(mock);
    script_pr_teardown_after_drift(mock);
    mock.expect_run("du -sk", CmdOutput::success("4\n"));
    mock.expect_run("worktree remove --force", CmdOutput::success(""));
    mock.cancel_after = Some(("-p 9000".into(), "received SIGTERM".into()));

    let receipt = run(&mut runner, &req);

    assert_eq!(runner.0.inner.remaining(), 0, "{:?}", labels(&runner.0.inner));
    assert_eq!(receipt.result, ReceiptResult::Refused);
    assert_eq!(receipt.outcomes["videoReason"], "cancelled");
}

fn assert_cancelled(runner: &RecordedCheck, receipt: &qaren::receipt::Receipt) {
    assert_eq!(runner.0.remaining(), 0, "{:?}", labels(&runner.0));
    assert_eq!(receipt.result, ReceiptResult::Refused);
    assert_eq!(
        receipt.failure.as_ref().unwrap().code,
        FailureCode::RunCancelled
    );
}

/// An admitted walk that failed (exit 1) or was refused (exit 4) at line 2, with its result edited.
fn walk_ended_at_line_2(
    admitted: u64,
    exit: i32,
    edit: impl FnOnce(&mut serde_json::Value),
) -> String {
    let mut messages: Vec<serde_json::Value> = recorded_check_stdout(admitted)
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    edit(&mut messages.last_mut().unwrap()["payload"]);
    if exit != 0 {
        end_at_line_2(&mut messages, exit);
    }
    messages.iter().map(|message| format!("{message}\n")).collect()
}

struct PullRequestRun {
    receipt: qaren::receipt::Receipt,
    run_dir: PathBuf,
    _repo: common::TempRepo,
}

impl PullRequestRun {
    /// The receipt and report.md give one reason.
    fn assert_says(&self, reason: &str, said: &str) {
        assert_eq!(self.receipt.outcomes["videoReason"], reason);
        assert_eq!(self.receipt.outcomes["video_summary"], said);
        assert_eq!(video_lines(&self.run_dir), [format!("- {said}")]);
    }

    /// pr.json gives it too, and so do the comment and the receipt of qaren publish.
    fn assert_publishes(&self, reason: &str, said: &str) {
        self.assert_says(reason, said);
        let pr: serde_json::Value =
            serde_json::from_slice(&std::fs::read(self.run_dir.join("pr.json")).unwrap()).unwrap();
        assert_eq!(pr["videoReason"], reason);
        let mut github = MockRunner::new();
        github.expect_run(
            "gh pr comment 12 -R github.com/o/r",
            CmdOutput::success("https://github.com/o/r/pull/12#issuecomment-1\n"),
        );
        github.expect_run(
            "gh pr view https://github.com/o/r/pull/12",
            pr_view_json(PR_HEAD),
        );
        github.expect_run("gh pr edit 12 -R github.com/o/r", CmdOutput::success(""));
        let published = qaren::publish::publish(
            &mut github,
            self.run_dir.parent().unwrap(),
            &run_id(),
            &qaren::redact::MachineIdentity::default(),
        );
        assert_eq!(published.result, ReceiptResult::Published, "{:?}", published.failure);
        assert_eq!(github.remaining(), 0, "{:?}", labels(&github));
        assert_eq!(published.outcomes["publicationVideoReason"], reason);
        assert_eq!(published.outcomes["video_summary"], said);
        let comment = std::fs::read_to_string(self.run_dir.join("comment.md")).unwrap();
        assert!(comment.contains(&format!("{said}\n")), "{comment}");
        assert!(!comment.contains("Video withheld"), "{comment}");
    }
}

fn pull_request_recording(app: &Path) -> Encoding {
    let tools = PrRunner {
        inner: MockRunner::new(),
        app: app.to_path_buf(),
        recorder_persisted_before_spawn: None,
        fail_core_spawn: false,
        planted_worktree_config: None,
        worktree_config_planted: false,
        fail_host_checkpoint: false,
    };
    Encoding(tools, None, 0, false)
}

fn script_pr_recorder_running(mock: &mut MockRunner, repo: &Path, run_dir: &Path) {
    script_pr_preflight(mock, repo, &run_dir.join("wt"));
    script_pr_provision(mock);
    script_pr_provenance_recheck(mock);
    script_drift_status(mock);
    script_recorder_start(mock);
    script_host_probe(mock, UDID, hosts_absent());
}

/// A recorded pull request run whose walk ends with `exit`; `encode` scripts what the encoder is asked.
fn recorded_pull_request_run(
    video_key: &str,
    exit: i32,
    edit: impl FnOnce(&mut serde_json::Value),
    encode: impl FnOnce(&mut MockRunner),
) -> PullRequestRun {
    recorded_pull_request_run_ending_at(PR_HEAD, video_key, exit, edit, encode)
}

/// The same with `head` checked out in the worktree once the walk ended.
fn recorded_pull_request_run_ending_at(
    head: &str,
    video_key: &str,
    exit: i32,
    edit: impl FnOnce(&mut serde_json::Value),
    encode: impl FnOnce(&mut MockRunner),
) -> PullRequestRun {
    let (repo, app) = app_repo();
    let req = pr_request(&repo, &app);
    let config = std::fs::read_to_string(&req.config_path).unwrap();
    std::fs::write(&req.config_path, format!("{config}{video_key}")).unwrap();
    let run_dir = req.runs_root.join(run_id());
    let mut runner = pull_request_recording(&app);
    let mock = &mut runner.0.inner;
    let stdout = walk_ended_at_line_2(mock.now_epoch_ms() + 4_100, exit, edit);
    script_pr_recorder_running(mock, &repo, &run_dir);
    mock.expect_spawn_piped("walk.js", 9000, &stdout, Some(exit));
    script_core_identity(mock);
    script_drift_status(mock);
    mock.expect_run("git", CmdOutput::success(&format!("{head}\n")));
    if head == PR_HEAD {
        mock.expect_run("git", CmdOutput::success(""));
    }
    script_recorder_stop(mock);
    script_pr_teardown_after_drift(mock);
    mock.expect_run("du -sk", CmdOutput::success("4\n"));
    mock.expect_run("worktree remove --force", CmdOutput::success(""));
    encode(mock);
    if mock.cancel_after.is_none() {
        mock.expect_run(
            "gh pr view https://github.com/o/r/pull/12",
            pr_view_json(PR_HEAD),
        );
    }

    let receipt = run(&mut runner, &req);

    assert_eq!(
        runner.0.inner.remaining(),
        0,
        "{:?}",
        labels(&runner.0.inner)
    );
    PullRequestRun {
        receipt,
        run_dir,
        _repo: repo,
    }
}

fn script_whole_encode(mock: &mut MockRunner) {
    mock.expect_run("which ffmpeg", CmdOutput::success("/opt/ffmpeg\n"));
    mock.expect_run("ffmpeg", CmdOutput::success(""));
    mock.expect_run("ffprobe", CmdOutput::success("40.5\n"));
}

/// The app's process changed at line 2, after admission.
fn interrupt(result: &mut serde_json::Value) {
    let at = result["admittedAtMs"].as_u64().unwrap() + 9_000;
    result["publicationInterrupted"] = true.into();
    result["continuityEvents"] = serde_json::json!([{"signal":"app-process-changed","line":2,"atMs":at,"counted":true}]);
}

/// The same crash with a password field on screen; `strict` is the privacy verdict of the strict rules.
fn crash_with_a_password_field(result: &mut serde_json::Value, strict: &str) {
    result["videoPublication"] = strict.into();
    result["nonStrictPublication"] = "withheld-secret".into();
    result["mediaWithheld"] = serde_json::json!({
        "screenshots": {"reason":"secure-field","line":2,"count":1},
        "video": {"reason":"secure-field","line":2},
    });
    interrupt(result);
}

// Intent: a refused walk's result lost the restart of its app, so the pull request run said that no app frame was
// recorded. The true reason belongs in its receipt, its report and its public comment.
#[test]
fn a_refused_pull_request_walk_names_the_restart_of_its_app() {
    let run = recorded_pull_request_run(
        "",
        4,
        |result| {
            result["videoPublication"] = "eligible".into();
            interrupt(result);
        },
        script_whole_encode,
    );
    assert_eq!(run.receipt.result, ReceiptResult::Refused, "{:?}", run.receipt.failure);
    run.assert_publishes(
        "interrupted",
        "Video not published: app continuity was interrupted after admission; the app's process changed or stopped at line 2 (signal: app-process-changed, owner: app); check the app's crash log",
    );
}

// The refusal alone rules the video out: the recording is good, and no privacy verdict takes the refusal's place.
#[test]
fn a_refused_pull_request_walk_names_its_refusal() {
    for verdict in [Some("eligible"), Some("withheld-privacy"), None] {
        let run = recorded_pull_request_run(
            STRICT,
            4,
            |result| {
                let fields = result.as_object_mut().unwrap();
                fields.remove("videoPublication");
                if let Some(verdict) = verdict {
                    fields.insert("videoPublication".into(), verdict.into());
                }
            },
            script_whole_encode,
        );
        assert_eq!(run.receipt.result, ReceiptResult::Refused, "{:?}", run.receipt.failure);
        run.assert_publishes(
            "walk-refused",
            "Video not published: the walk was refused, and a refused walk gets no video",
        );
    }
}

// A commit that changed during the walk is the run's verdict, but the refused walk still is why there is no video.
#[test]
fn a_refused_walk_stays_the_reason_when_its_commit_changed_during_the_walk() {
    let moved = "c".repeat(40);
    let refused = "the walk was refused, and a refused walk gets no video";
    let (repo, app) = app_repo();
    let mut runner = RecordedCheck(MockRunner::new(), false, false, None);
    let mock = &mut runner.0;
    let stdout = walk_ended_at_line_2(mock.now_epoch_ms() + 4_100, 4, |_| {});
    script_preflight(mock, &repo);
    script_provision(mock);
    script_drift_status(mock);
    script_recorder_start(mock);
    script_host_probe(mock, UDID, hosts_absent());
    mock.expect_spawn_piped("walk.js", 9000, &stdout, Some(4));
    script_core_identity(mock);
    script_drift_status(mock);
    mock.expect_run("git", CmdOutput::success(&format!("{moved}\n")));
    script_recorder_stop(mock);
    script_app_process_record(mock, UDID);
    script_teardown_resources_unrecorded(
        mock,
        CmdOutput::success("1 1 S\n6000 6000 S\n"),
        false,
        UDID,
        Some(hosts_absent()),
    );
    script_whole_encode(mock);
    let mut req = record_request(&repo, &app);
    req.hold = Some(false);

    let check = run(&mut runner, &req);

    assert_eq!(runner.0.remaining(), 0, "{:?}", labels(&runner.0));
    assert_eq!(check.outcomes["video"], format!("unavailable({refused})"));
    assert_eq!(check.outcomes["videoReason"], "walk-refused");
    assert!(!check.outcomes.contains_key("video_next_step"));
    assert_eq!(
        video_lines(&req.runs_root.join(run_id())),
        [format!("- Video unavailable: {refused}")]
    );

    let pull_request = recorded_pull_request_run_ending_at(
        &moved,
        STRICT,
        4,
        |result| result["videoPublication"] = "eligible".into(),
        script_whole_encode,
    );
    pull_request.assert_says("walk-refused", &format!("Video not published: {refused}"));

    for receipt in [check, pull_request.receipt] {
        assert_eq!(receipt.result, ReceiptResult::Fail);
        assert_eq!(receipt.failure.unwrap().code, FailureCode::CandidateDrifted);
    }
}

// The crash rules the video out, so the password field that was on screen is not a second reason.
#[test]
fn a_crash_with_a_password_field_on_screen_gives_one_reason_everywhere() {
    for (video_key, strict) in [
        (STRICT, "withheld-privacy"),
        ("video: non-strict\n", "withheld-privacy"),
        ("", "withheld-fill"),
    ] {
        let run = recorded_pull_request_run(
            video_key,
            1,
            |result| crash_with_a_password_field(result, strict),
            script_whole_encode,
        );
        assert_eq!(run.receipt.result, ReceiptResult::Fail, "{:?}", run.receipt.failure);
        run.assert_publishes(
            "interrupted",
            "Video not published: app continuity was interrupted after admission; the app's process changed or stopped at 0:09 after admission (line 2) (signal: app-process-changed, owner: app); times mark observation completion; check the app's crash log",
        );
    }
}

/// A pull request run that a secret input keeps from recording; its walk ends with `exit`.
fn pull_request_run_with_a_secret_input(
    video_key: &str,
    exit: i32,
    edit: impl FnOnce(&mut serde_json::Value),
) -> PullRequestRun {
    let (repo, app) = app_repo();
    std::fs::write(app.join("plan.md"), "1. Fill \"password\" with input PASSWORD\n").unwrap();
    let req = pr_request(&repo, &app);
    let config = std::fs::read_to_string(&req.config_path).unwrap();
    std::fs::write(&req.config_path, format!("{config}{video_key}")).unwrap();
    let run_dir = req.runs_root.join(run_id());
    let mut runner = pull_request_recording(&app);
    let mock = &mut runner.0.inner;
    let stdout = walk_ended_at_line_2(mock.now_epoch_ms() + 4_100, exit, edit);
    script_pr_preflight_requiring(mock, &repo, &run_dir.join("wt"), &["PASSWORD"], &[]);
    script_pr_provision(mock);
    script_pr_provenance_recheck(mock);
    script_drift_status(mock);
    script_host_probe(mock, UDID, hosts_absent());
    mock.expect_spawn_piped("walk.js", 9000, &stdout, Some(exit));
    script_core_identity(mock);
    script_drift_status(mock);
    script_pr_provenance_recheck(mock);
    script_pr_teardown_after_drift(mock);
    mock.expect_run("du -sk", CmdOutput::success("4\n"));
    mock.expect_run("worktree remove --force", CmdOutput::success(""));
    mock.expect_run(
        "gh pr view https://github.com/o/r/pull/12",
        pr_view_json(PR_HEAD),
    );
    let inputs = std::sync::Arc::new(qaren::redact::InputValues::from_entries(vec![(
        "QAREN_INPUT_PASSWORD".into(),
        "synthetic-secret".into(),
    )]));

    let receipt = qaren::redact::with_input_scope(inputs, || run(&mut runner, &req));

    assert_eq!(
        runner.0.inner.remaining(),
        0,
        "{:?}",
        labels(&runner.0.inner)
    );
    PullRequestRun {
        receipt,
        run_dir,
        _repo: repo,
    }
}

// The secret input kept the run from recording at all, so neither the crash nor the password field on screen is why it
// has no video.
#[test]
fn a_crash_in_a_run_that_a_secret_input_kept_from_recording_names_the_input() {
    for video_key in [STRICT, "video: non-strict\n", ""] {
        let run = pull_request_run_with_a_secret_input(video_key, 1, |result| {
            crash_with_a_password_field(result, "withheld-fill")
        });
        assert_eq!(run.receipt.result, ReceiptResult::Fail, "{:?}", run.receipt.failure);
        run.assert_publishes(
            "runtime-input-withheld",
            "Video not published: runtime inputs withhold recording; review the runtime input privacy policy before re-running",
        );
    }
}
