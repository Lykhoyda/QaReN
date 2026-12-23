// The published clip after a login replay, cut by the real ffmpeg from made-up recordings of plain colours: grey is
// the empty login form, red the filled one and green a screen after the login.
use super::*;

const LOGIN_ENDED: u64 = 7_000;
const FIRST_LINE: u64 = 7_100;
const LAST_ROW: u64 = 12_000;

const RED: [u8; 3] = [253, 0, 0];
const GREEN: [u8; 3] = [0, 127, 0];

struct Clip {
    start_ms: u64,
    screens: &'static [[u8; 3]],
    late: Option<&'static str>,
}

// A recorder writes a frame only when the screen changes, so `frames` selects the few moments it wrote.
fn recording(frames: &str, green_from: f64, raw: &Path) {
    let colour = |name: &str, seconds: f64| format!("color=c={name}:s=64x128:r=60:d={seconds}");
    common::checked_stdout(
        std::process::Command::new("ffmpeg")
            .args(["-v", "error", "-f", "lavfi", "-i"])
            .arg(colour("gray", 2.0))
            .args(["-f", "lavfi", "-i"])
            .arg(colour("red", green_from - 2.0))
            .args(["-f", "lavfi", "-i"])
            .arg(colour("green", 13.0 - green_from))
            .arg("-filter_complex")
            .arg(format!("[0:v][1:v][2:v]concat=n=3:v=1:a=0,select='{frames}'"))
            .args(["-fps_mode", "passthrough", "-c:v", "libx264", "-bf", "2"])
            .args(["-pix_fmt", "yuv420p"])
            .arg(raw),
        raw,
    );
}

fn walk(admitted: u64, login_ended: Option<u64>) -> String {
    let stdout = recorded_check_stdout(admitted).replace("\"t\":33526", &format!("\"t\":{LAST_ROW}"));
    let mut messages: Vec<serde_json::Value> = stdout
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    if let Some(at) = login_ended {
        messages.last_mut().unwrap()["payload"]["publishFromMs"] = at.into();
    }
    messages.insert(
        0,
        serde_json::json!({
            "v": 1, "runId": run_id(), "type": "start",
            "payload": { "operationId": 1, "line": 1, "kind": "step", "t": FIRST_LINE }
        }),
    );
    messages
        .iter_mut()
        .enumerate()
        .map(|(i, message)| {
            message["seq"] = (i + 2).into();
            format!("{message}\n")
        })
        .collect()
}

fn checked(raw: &Path, platform: Platform, login: bool) -> (Receipt, common::TempRepo) {
    let (repo, app) = app_repo();
    // How long before admission each script starts its recorder.
    let lead = match platform {
        Platform::Ios => 2_850,
        Platform::Android => 4_100,
    };
    let stdout = |admitted: u64| walk(admitted, login.then_some(admitted - lead + LOGIN_ENDED));
    let (mut runner, mut req) = match platform {
        Platform::Ios => {
            let mut runner =
                RecordedCheck(MockRunner::new(), false, false, Some(raw.to_path_buf()));
            let mock = &mut runner.0;
            let stdout = stdout(mock.now_epoch_ms() + 4_100);
            script_preflight(mock, &repo);
            script_provision(mock);
            script_drift_status(mock);
            script_recorder_start(mock);
            script_host_probe(mock, UDID, hosts_absent());
            mock.expect_spawn_piped("walk.js", 9000, &stdout, Some(0));
            script_core_identity(mock);
            script_recorded_check_teardown(mock);
            (runner, request(&repo, &app, 30))
        }
        Platform::Android => {
            let mut runner = RecordedCheck(android_mock(), false, false, Some(raw.to_path_buf()));
            script_recorded_android_check(&mut runner.0, &repo, 34, stdout);
            (runner, android_request(&repo, &app))
        }
    };
    req.record = true;
    let receipt = run(&mut runner, &req);
    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    assert_eq!(runner.0.remaining(), 0, "{:?}", labels(&runner.0));
    (receipt, repo)
}

fn near(colour: &[u8; 3], screen: &[u8; 3]) -> bool {
    colour.iter().zip(screen).all(|(a, b)| a.abs_diff(*b) < 40)
}

#[test]
#[ignore = "requires ffmpeg and ffprobe on PATH"]
fn a_clip_after_a_login_replay_never_shows_a_frame_from_before_its_end() {
    let typed = "lt(abs(t),0.001)+lt(abs(t-2),0.001)+between(t,6,6.04)";
    let dir = common::temp_repo();
    let late = "the recorder wrote no frame between 7000 ms, when the login replay ended, and 10000 ms; the clip starts there, because an earlier frame can still show the login screen";
    for (name, frames, green_from, login, clip) in [
        // The last frame is stored as lasting 2 s, past the login's end.
        ("login frame stored too long", typed.to_string(), 10.0, true, None),
        (
            "recorder silent across the login's end",
            format!("{typed}+between(t,10,10.2)"),
            10.0,
            true,
            Some(Clip { start_ms: 10_000, screens: &[GREEN], late: Some(late) }),
        ),
        (
            "still screen after the login",
            format!("{typed}+lt(abs(t-7.05),0.001)"),
            7.05,
            true,
            Some(Clip { start_ms: FIRST_LINE, screens: &[GREEN], late: None }),
        ),
        (
            "no login replay",
            format!("{typed}+between(t,10,10.2)"),
            10.0,
            false,
            Some(Clip { start_ms: FIRST_LINE, screens: &[RED, GREEN], late: None }),
        ),
    ] {
        for (platform, raw) in [(Platform::Ios, "raw.mov"), (Platform::Android, "raw.mp4")] {
            let raw = dir.join(format!("{}-{raw}", name.replace(' ', "-").replace('\'', "")));
            recording(&frames, green_from, &raw);

            let (receipt, repo) = checked(&raw, platform, login);

            let name = format!("{name}, {platform:?}");
            let media = repo.join("runs").join(run_id()).join("media");
            let whole = common::frame_colours(&media.join("video.mp4"));
            assert!(whole.iter().any(|c| near(c, &RED)), "{name}: {whole:?}");
            let published = media.join("video-published.mp4");
            assert_eq!(
                receipt.outcomes.get("video_late_start").map(String::as_str),
                clip.as_ref().and_then(|clip| clip.late),
                "{name}"
            );
            let Some(clip) = &clip else {
                assert!(
                    whole.len() > (LOGIN_ENDED * 30 / 1000) as usize + 1,
                    "{name}: this ffmpeg stores another display time, so the recording lost the fault"
                );
                assert!(!published.exists(), "{name}");
                assert_eq!(receipt.outcomes["videoReason"], "trim-failed", "{name}");
                assert_eq!(
                    receipt.outcomes["video_frame_not_held"],
                    "QaReN found no frame recorded between 7000 ms, when the login replay ended, and 12000 ms, the last line; it shows no earlier frame, because it can still show the login screen",
                    "{name}"
                );
                continue;
            };
            assert_eq!(receipt.outcomes["video"], "available", "{name}");
            let mut colours = common::frame_colours(&published);
            let length = ((LAST_ROW - clip.start_ms) * 30 / 1000) as usize;
            assert!(colours.len().abs_diff(length) <= 1, "{name}: {}", colours.len());
            colours.dedup_by(|a, b| near(a, b));
            assert_eq!(colours.len(), clip.screens.len(), "{name}: {colours:?}");
            for (colour, screen) in colours.iter().zip(clip.screens) {
                assert!(near(colour, screen), "{name}: {colours:?}");
            }
        }
    }
}
