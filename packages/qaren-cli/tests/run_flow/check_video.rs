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

struct Said {
    video: &'static str,
    // The receipt's file and its verdict, for a video that was kept.
    kept: Option<&'static str>,
    next_step: Option<&'static str>,
    report: &'static str,
}

const FILE: &str = "media/video-published.mp4";
const INTERRUPTED: &str = "unavailable(app continuity was interrupted after admission)";

// The media verdicts, the interruption and the event of each case are readings from recorded checks of the Test App on
// an Android emulator; an event's time counts from admission.
#[test]
fn a_recorded_check_says_the_same_about_its_video_in_the_receipt_and_the_report() {
    let changed = |line: u8, after_ms: u64, detail: serde_json::Value| serde_json::json!({"signal":"app-process-changed","line":line,"atMs":after_ms,"counted":true,"detail":detail});
    let unread = |line: u8, after_ms: u64| serde_json::json!({"signal":"app-process-unproven","line":line,"atMs":after_ms,"counted":true,"detail":{"unresolved":true}});
    let input_value = serde_json::json!({"reason":"input-value","line":5});
    let planned = "to get a video, record a check whose plan does not restart the app";
    let gap = "this is a QaReN gap; include the run id in feedback";
    let crash_log = "check the app's crash log";
    let (pass, fail, refused) = (
        ReceiptResult::Pass,
        ReceiptResult::Fail,
        ReceiptResult::Refused,
    );
    for (name, result, (strict, non_strict), cause, event, said) in [
        (
            "nothing to hide",
            pass,
            ("eligible", Some("eligible")),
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
            ("withheld-privacy", Some("eligible")),
            Some(&input_value),
            None,
            Said {
                video: "available",
                kept: Some("withheld-privacy: screenshot privacy disallowed capture during the walk; keep this file local"),
                next_step: None,
                report: "- Video available: media/video-published.mp4; keep this file local: screenshot privacy disallowed capture during the walk (input-value).",
            },
        ),
        (
            "no privacy verdict",
            fail,
            ("unknown", None),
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
            ("unknown", None),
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
            ("withheld-privacy", Some("eligible")),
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
            ("eligible", Some("eligible")),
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
            ("withheld-privacy", Some("eligible")),
            Some(&input_value),
            Some(unread(6, 15_911)),
            Said {
                video: INTERRUPTED,
                kept: None,
                next_step: Some(gap),
                report: "- Video unavailable: app continuity was interrupted after admission; QaReN could not read the app's process at 0:15 after admission (line 6) (signal: app-process-unproven, owner: qaren); times mark observation completion. Next step: this is a QaReN gap; include the run id in feedback",
            },
        ),
        // A refused walk's result carries no admission time, so its video has no start either.
        (
            "a refusal after a restart",
            refused,
            ("eligible", Some("eligible")),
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
            ("eligible", Some("eligible")),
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
        std::fs::write(&req.config_path, format!("{config}video: strict\n")).unwrap();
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
            fields.insert("videoPolicy".into(), "strict".into());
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
            let seen = "the walk stopped at \"Tasks\"";
            if exit != 0 {
                fields.insert("failure".into(), serde_json::json!({"step":2,"seen":seen,"kind":"step"}));
                fields["steps"][1]["outcome"] = "fail".into();
                fields["blocks"][0]["outcome"] = "fail".into();
            }
            if exit == 1 {
                fields.insert("verdict".into(), "FAIL".into());
            }
            if exit == 4 {
                fields.insert("verdict".into(), "REFUSED".into());
                fields.insert("code".into(), "APP_PROCESS_CHANGED".into());
                fields.insert("message".into(), seen.into());
                fields.insert("refusedPlanLine".into(), 2.into());
                fields.remove("admittedAtMs");
            }
            for message in &mut messages {
                if exit != 0 && message["type"] == "row" && message["payload"]["line"] == 2 {
                    message["payload"]["outcome"] = "fail".into();
                }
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
