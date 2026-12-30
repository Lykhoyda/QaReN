// The published clip after a login replay or a listed text from before the plan, cut by the real ffmpeg from made-up
// recordings of plain colours: red is the screen the clip must not show, the filled login form or the listed text, grey
// one before it, green one after it and blue one after the last line.
use super::*;

const LOGIN_ENDED: u64 = 7_000;
const FIRST_LINE: u64 = 7_100;
const LAST_ROW: u64 = 12_029;

const RED: [u8; 3] = [253, 0, 0];
const GREEN: [u8; 3] = [0, 127, 0];
const BLUE: [u8; 3] = [0, 0, 254];

// What the recording showed before the clip may start.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Earlier {
    Login,
    Listed,
    // The login replay showed a listed text.
    ListedLogin,
    Nothing,
}

#[derive(Clone, Copy, PartialEq)]
enum Line2 {
    Passes,
    Fails,
}

struct Clip {
    length_ms: u64,
    screens: &'static [[u8; 3]],
    late: Option<&'static str>,
    held: Option<&'static str>,
}

// A recorder writes a frame only when the screen changes, so `frames` selects the few moments it wrote.
fn recording(rate: u32, frames: &str, green_from: f64, raw: &Path) {
    let colour = |name: &str, seconds: f64| format!("color=c={name}:s=64x128:r={rate}:d={seconds}");
    common::checked_stdout(
        std::process::Command::new("ffmpeg")
            .args(["-v", "error", "-f", "lavfi", "-i"])
            .arg(colour("gray", 2.0))
            .args(["-f", "lavfi", "-i"])
            .arg(colour("red", green_from - 2.0))
            .args(["-f", "lavfi", "-i"])
            .arg(colour("green", LAST_ROW as f64 / 1000.0 - green_from))
            .args(["-f", "lavfi", "-i"])
            .arg(colour("blue", 1.0))
            .arg("-filter_complex")
            .arg(format!("[0:v][1:v][2:v][3:v]concat=n=4:v=1:a=0,select='{frames}'"))
            .args(["-fps_mode", "passthrough", "-c:v", "libx264", "-bf", "2"])
            .args(["-pix_fmt", "yuv420p"])
            .arg(raw),
        raw,
    );
}

// `lines` is when line 1 started, when it ended and when line 2 ended, for a walk whose lines keep a picture.
fn walk(admitted: u64, login_ended: Option<u64>, lines: Option<[u64; 3]>, line_2: Line2) -> String {
    let last_row = lines.map_or(LAST_ROW, |[_, _, last]| last);
    let stdout = recorded_check_stdout(admitted).replace("\"t\":33526", &format!("\"t\":{last_row}"));
    let mut messages: Vec<serde_json::Value> = stdout
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    if let Some(at) = login_ended {
        messages.last_mut().unwrap()["payload"]["publishFromMs"] = at.into();
    }
    if let Some([started, ended, last]) = lines {
        for (index, (start, end)) in [(started, ended), (ended, last)].into_iter().enumerate() {
            let timing = serde_json::json!({
                "captureMs": 0, "nativeMs": 0, "reactMs": 0, "resolveMs": 0, "jevMs": 0, "actMs": 0,
                "postCaptureMs": 0, "otherMs": end - start, "total": end - start
            });
            let ledger = messages.len() - 1;
            messages[index + 1]["payload"]["t"] = end.into();
            messages[index + 1]["payload"]["timing"] = timing.clone();
            messages[ledger]["payload"]["steps"][index]["t"] = end.into();
            messages[ledger]["payload"]["steps"][index]["timing"] = timing;
        }
    }
    if line_2 == Line2::Fails {
        let ledger = messages.len() - 1;
        messages[2]["payload"]["outcome"] = "fail".into();
        let ledger = &mut messages[ledger]["payload"];
        ledger["verdict"] = "FAIL".into();
        ledger["blocks"][0]["outcome"] = "fail".into();
        ledger["steps"][1]["outcome"] = "fail".into();
        ledger["failure"] = serde_json::json!({"step": 2, "seen": "no Tasks", "screenshot": "screenshots/02.png"});
    }
    messages.insert(
        0,
        serde_json::json!({
            "v": 1, "runId": run_id(), "type": "start",
            "payload": { "operationId": 1, "line": 1, "kind": "step", "t": lines.map_or(FIRST_LINE, |[start, _, _]| start) }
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

fn checked(
    raw: &Path,
    platform: Platform,
    earlier: Earlier,
    lines: Option<[u64; 3]>,
    line_2: Line2,
) -> (Receipt, common::TempRepo) {
    let (repo, app) = app_repo();
    let listed = match earlier {
        Earlier::Listed => Some(r#"{"texts":1,"before":true}"#),
        Earlier::ListedLogin => Some(r#"{"texts":1,"seen":{"source":"listed-text","line":1}}"#),
        Earlier::Login | Earlier::Nothing => None,
    };
    let (exit, result) = match line_2 {
        Line2::Passes => (0, ReceiptResult::Pass),
        Line2::Fails => (1, ReceiptResult::Fail),
    };
    if listed.is_some() {
        let config = app.join(".qaren").join("config.yaml");
        let yaml = std::fs::read_to_string(&config).unwrap();
        std::fs::write(&config, format!("{yaml}video: strict\nprivateOnScreen:\n  texts: [Robin]\n")).unwrap();
    }
    // How long before admission each script starts its recorder.
    let lead = match platform {
        Platform::Ios => 2_850,
        Platform::Android => 4_100,
    };
    let stdout = |admitted: u64| {
        let login_ended = matches!(earlier, Earlier::Login | Earlier::ListedLogin)
            .then_some(admitted - lead + LOGIN_ENDED);
        let stdout = walk(admitted, login_ended, lines, line_2);
        let Some(listed) = listed else {
            return stdout;
        };
        stdout.replace(
            r#""videoPublication":"withheld-privacy""#,
            &format!(r#""listed":{listed},"videoPublication":"eligible""#),
        )
    };
    let (mut runner, mut req) = match platform {
        Platform::Ios => {
            let mut runner =
                RecordedCheck(MockRunner::new(), false, false, Some(raw.to_path_buf()));
            let mock = &mut runner.0;
            // The simulator's recorder takes time to start: 283 to 592 ms in kept device runs.
            mock.advance_on = Some(("-p 7100 -o lstart=".into(), 559));
            let stdout = stdout(mock.now_epoch_ms() + 4_100);
            script_preflight(mock, &repo);
            script_provision(mock);
            script_drift_status(mock);
            script_recorder_start(mock);
            script_host_probe(mock, UDID, hosts_absent());
            mock.expect_spawn_piped("walk.js", 9000, &stdout, Some(exit));
            script_core_identity(mock);
            script_recorded_check_teardown(mock);
            (runner, request(&repo, &app, 30))
        }
        Platform::Android => {
            let mut runner = RecordedCheck(android_mock(), false, false, Some(raw.to_path_buf()));
            script_recorded_android_check(&mut runner.0, &repo, 34, exit, stdout);
            (runner, android_request(&repo, &app))
        }
    };
    req.record = true;
    // A failed check otherwise keeps the device, which takes another teardown.
    req.hold = Some(false);
    let receipt = run(&mut runner, &req);
    assert_eq!(receipt.result, result, "{:?}", receipt.failure);
    assert_eq!(runner.0.remaining(), 0, "{:?}", labels(&runner.0));
    (receipt, repo)
}

fn near(colour: &[u8; 3], screen: &[u8; 3]) -> bool {
    colour.iter().zip(screen).all(|(a, b)| a.abs_diff(*b) < 40)
}

// Line 1's own picture is green and line 2's is blue.
fn pictures(dir: &Path) {
    for (picture, colour) in [("01.png", "green"), ("02.png", "blue")] {
        let picture = dir.join(picture);
        common::checked_stdout(
            std::process::Command::new("ffmpeg")
                .args(["-v", "error", "-y", "-f", "lavfi", "-i"])
                .arg(format!("color=c={colour}:s=128x256"))
                .args(["-frames:v", "1"])
                .arg(&picture),
            &picture,
        );
    }
}

// Source: a login whose screen stays still afterwards gets a short clip of the first safe screen. Two Android device
// runs wrote their first frame after the login 27 and 46 ms before the last line; the next frame came 26 ms later in
// the first run and 48 ms later, after that line, in the second. Both cases keep those times' places in the 30 fps grid.
#[test]
#[ignore = "requires ffmpeg and ffprobe on PATH"]
fn a_clip_after_a_login_replay_never_shows_a_frame_from_before_its_end() {
    let typed = "lt(abs(t),0.001)+lt(abs(t-2),0.001)+between(t,6,6.04)";
    let dir = common::temp_repo();
    let late = "the recorder wrote no frame between 7000 ms, when the login replay ended, and 10000 ms; the clip starts there, because an earlier frame can still show the login screen";
    for (name, rate, frames, green_from, login, clip) in [
        // The last frame is stored as lasting 2 s, past the login's end.
        ("login frame stored too long", 60, typed.to_string(), 10.0, true, None),
        (
            "recorder silent across the login's end",
            60,
            format!("{typed}+between(t,10,10.2)"),
            10.0,
            true,
            Some(Clip { length_ms: LAST_ROW - 10_000, screens: &[GREEN], late: Some(late), held: None }),
        ),
        (
            "still screen after the login",
            60,
            format!("{typed}+lt(abs(t-7.05),0.001)"),
            7.05,
            true,
            Some(Clip {
                length_ms: LAST_ROW - FIRST_LINE,
                screens: &[GREEN],
                late: None,
                held: Some("the recorder wrote no frame after 7066 ms and the clip starts at 7100 ms; the whole clip shows the last recorded frame"),
            }),
        ),
        (
            "first frame 27 ms before the last line",
            1_000,
            format!("{typed}+lt(abs(t-12.002),0.0001)+lt(abs(t-12.028),0.0001)"),
            10.0,
            true,
            Some(Clip {
                length_ms: 1_000,
                screens: &[GREEN],
                late: Some("the recorder wrote no frame between 7000 ms, when the login replay ended, and 12002 ms; the clip starts there, because an earlier frame can still show the login screen"),
                held: Some("the last line came 27 ms after the clip's start at 12002 ms; the clip holds its last frame until it is 1 s long"),
            }),
        ),
        (
            "first frame 46 ms before the last line and the next one after it",
            1_000,
            format!("{typed}+lt(abs(t-11.983),0.0001)+lt(abs(t-12.031),0.0001)"),
            10.0,
            true,
            Some(Clip {
                length_ms: 1_000,
                screens: &[GREEN],
                late: Some("the recorder wrote no frame between 7000 ms, when the login replay ended, and 11983 ms; the clip starts there, because an earlier frame can still show the login screen"),
                held: Some("the last line came 46 ms after the clip's start at 11983 ms; the clip holds its last frame until it is 1 s long"),
            }),
        ),
        (
            "first frame half a second before the last line",
            60,
            format!("{typed}+between(t,11.5,11.6)+between(t,12.1,12.4)"),
            10.0,
            true,
            Some(Clip {
                length_ms: 1_000,
                screens: &[GREEN],
                late: Some("the recorder wrote no frame between 7000 ms, when the login replay ended, and 11500 ms; the clip starts there, because an earlier frame can still show the login screen"),
                held: Some("the last line came 529 ms after the clip's start at 11500 ms; the clip holds its last frame until it is 1 s long"),
            }),
        ),
        (
            "no login replay",
            60,
            format!("{typed}+between(t,10,10.2)"),
            10.0,
            false,
            Some(Clip { length_ms: LAST_ROW - FIRST_LINE, screens: &[RED, GREEN], late: None, held: None }),
        ),
    ] {
        for (platform, raw) in [(Platform::Ios, "raw.mov"), (Platform::Android, "raw.mp4")] {
            let raw = dir.join(format!("{}-{raw}", name.replace(' ', "-").replace('\'', "")));
            recording(rate, &frames, green_from, &raw);

            let earlier = if login { Earlier::Login } else { Earlier::Nothing };
            let (receipt, repo) = checked(&raw, platform, earlier, None, Line2::Passes);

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
                assert_eq!(receipt.outcomes["videoReason"], "no-frame-after-login", "{name}");
                assert_eq!(
                    receipt.outcomes["video_frame_not_held"],
                    "QaReN found no frame recorded between 7000 ms, when the login replay ended, and 12029 ms, the last line; it shows no earlier frame, because it can still show the login screen",
                    "{name}"
                );
                continue;
            };
            assert_eq!(receipt.outcomes["video"], "available", "{name}");
            assert_eq!(
                receipt.outcomes.get("video_held_frame").map(String::as_str),
                clip.held,
                "{name}"
            );
            let mut colours = common::frame_colours(&published);
            let length = (clip.length_ms * 30 / 1000) as usize;
            assert!(colours.len().abs_diff(length) <= 1, "{name}: {}", colours.len());
            colours.dedup_by(|a, b| near(a, b));
            assert_eq!(colours.len(), clip.screens.len(), "{name}: {colours:?}");
            for (colour, screen) in colours.iter().zip(clip.screens) {
                assert!(near(colour, screen), "{name}: {colours:?}");
            }
        }
    }
}

// Source: on an iOS simulator a screen that stayed still after the login left no recorded frame at all. Line 1's own
// picture, taken after the login ended, is green and line 2's is blue. Quick lines end sooner after the login than the
// recorder took to start, which gives the clip an empty window.
#[test]
#[ignore = "requires ffmpeg and ffprobe on PATH"]
fn a_login_followed_by_no_recorded_frame_is_shown_by_the_first_lines_picture() {
    let dir = common::temp_repo();
    let still = "12029 ms, the last line";
    let quick = "the last line, which ended 259 ms later: the recorder took 559 ms to start, so a later frame can come from after that line";
    for (platform, raw, lines, last_line, screens) in [
        (Platform::Ios, "raw.mov", [7_100, 8_000, LAST_ROW], still, &[GREEN, BLUE][..]),
        (Platform::Android, "raw.mp4", [7_100, 8_000, LAST_ROW], still, &[GREEN][..]),
        (Platform::Ios, "quick.mov", [6_500, 6_600, 6_700], quick, &[GREEN, BLUE][..]),
    ] {
        let raw = dir.join(raw);
        recording(60, "lt(abs(t),0.001)+lt(abs(t-2),0.001)+between(t,6,6.04)", 10.0, &raw);
        pictures(&dir);

        let (receipt, repo) = checked(&raw, platform, Earlier::Login, Some(lines), Line2::Passes);

        assert_eq!(receipt.outcomes["video"], "available", "{platform:?}: {:?}", receipt.outcomes.get("video_frame_not_held"));
        assert_eq!(
            receipt.outcomes["video_frame_not_held"],
            format!("QaReN found no frame recorded between 7000 ms, when the login replay ended, and {last_line}; it shows no earlier frame, because it can still show the login screen; the clip shows line 1's own picture for 1 s"),
            "{platform:?}"
        );
        for absent in ["videoReason", "video_late_start", "video_window"] {
            assert!(!receipt.outcomes.contains_key(absent), "{platform:?}: {absent}");
        }
        let media = repo.join("runs").join(run_id()).join("media");
        let mut colours = common::frame_colours(&media.join("video-published.mp4"));
        assert!(colours.len().abs_diff(30 * screens.len()) <= 1, "{platform:?}: {}", colours.len());
        colours.dedup_by(|a, b| near(a, b));
        assert_eq!(colours.len(), screens.len(), "{platform:?}: {colours:?}");
        for (colour, screen) in colours.iter().zip(screens) {
            assert!(near(colour, screen), "{platform:?}: {colours:?}");
        }
    }
}

// Intent: QaReN's README, "Private texts on screen": neither a listed text nor a toast QaReN could not read reaches the
// pull request in a clip. The recorder starts before the app is admitted, so its frame of a toast that was long gone by
// then can still fill the clip while the recorder writes no newer one.
#[test]
#[ignore = "requires ffmpeg and ffprobe on PATH"]
fn a_clip_never_shows_a_listed_text_from_before_admission() {
    let still = "lt(abs(t),0.001)+lt(abs(t-2),0.001)";
    let lines = [7_100, 8_000, LAST_ROW];
    let whole_walk = (LAST_ROW - FIRST_LINE) as usize;
    let no_frame = |from: u64| format!("QaReN found no frame recorded between {from} ms, when the app was admitted, and 12029 ms, the last line; it shows no earlier frame, because it can still show a listed text or a toast QaReN could not read");
    for (platform, raw, admitted) in [(Platform::Ios, "raw.mov", 2_850), (Platform::Android, "raw.mp4", 4_100)] {
        // (name, the moments with a frame, when the screen turned safe, with pictures of the lines, length, screens)
        for (name, frames, green_from, with_pictures, length_ms, screens) in [
            ("stale", still.to_string(), 10.0, false, 0, &[][..]),
            ("stale-pictures", still.to_string(), 10.0, true, 1_000, &[GREEN][..]),
            ("late", format!("{still}+between(t,9,9.2)"), 9.0, false, (LAST_ROW - 9_000) as usize, &[GREEN][..]),
            ("fresh", format!("{still}+between(t,4.5,4.54)"), 4.5, false, whole_walk, &[GREEN][..]),
        ] {
            let dir = common::temp_repo();
            if with_pictures {
                pictures(&dir);
            }
            let raw = dir.join(raw);
            recording(60, &frames, green_from, &raw);

            let (receipt, repo) = checked(&raw, platform, Earlier::Listed, with_pictures.then_some(lines), Line2::Passes);

            let name = format!("{name}, {platform:?}");
            let media = repo.join("runs").join(run_id()).join("media");
            assert!(common::frame_colours(&media.join("video.mp4")).iter().any(|c| near(c, &RED)), "{name}");
            let outcome = |key: &str| receipt.outcomes.get(key).map(String::as_str);
            let published = media.join("video-published.mp4");
            if screens.is_empty() {
                assert!(!published.exists(), "{name}: {:?}", common::frame_colours(&published));
                assert_eq!(outcome("videoReason"), Some("no-admitted-frame"), "{name}");
                assert_eq!(outcome("video_frame_not_held"), Some(no_frame(admitted).as_str()), "{name}");
                continue;
            }
            assert_eq!(outcome("video"), Some("available"), "{name}");
            // On iOS the clip then closes with the last line's own picture.
            let closing = with_pictures && platform == Platform::Ios;
            let mut colours = common::frame_colours(&published);
            let length = (length_ms + if closing { 1_000 } else { 0 }) * 30 / 1000;
            assert!(colours.len().abs_diff(length) <= 1, "{name}: {}", colours.len());
            colours.dedup_by(|a, b| near(a, b));
            let expected = [screens, if closing { &[BLUE][..] } else { &[] }].concat();
            assert_eq!(colours.len(), expected.len(), "{name}: {colours:?}");
            for (colour, screen) in colours.iter().zip(&expected) {
                assert!(near(colour, screen), "{name}: {colours:?}");
            }
            let shown = format!("{}; the clip shows line 1's own picture for 1 s", no_frame(admitted));
            assert_eq!(outcome("video_frame_not_held"), with_pictures.then_some(shown.as_str()), "{name}");
            let late = format!("the recorder wrote no frame between {admitted} ms, when the app was admitted, and 9000 ms; the clip starts there, because an earlier frame can still show a listed text or a toast QaReN could not read");
            assert_eq!(outcome("video_late_start"), name.starts_with("late").then_some(late.as_str()), "{name}");
        }
    }
}

// Intent: QaReN's README, "Private texts on screen": once a listed text or a toast QaReN could not read showed anywhere in
// the run, the picture of the failing step stays out of the pull request, so the clip may not show it either. Line 2 fails.
#[test]
#[ignore = "requires ffmpeg and ffprobe on PATH"]
fn a_clip_never_shows_a_failing_picture_that_is_kept_back() {
    let still = "lt(abs(t),0.001)+lt(abs(t-2),0.001)";
    let fresh = "lt(abs(t),0.001)+lt(abs(t-2),0.001)+between(t,9,9.2)";
    for (platform, raw) in [(Platform::Ios, "raw.mov"), (Platform::Android, "raw.mp4")] {
        // Only an iOS clip closes with the last line's picture.
        let closed: &[[u8; 3]] = if platform == Platform::Ios { &[GREEN, BLUE] } else { &[GREEN] };
        // (what showed earlier, the moments with a frame, whether line 1 kept a picture, the screens of the clip)
        for (earlier, frames, line_1, screens) in [
            (Earlier::Listed, still, false, &[][..]),
            (Earlier::Listed, still, true, &[GREEN][..]),
            (Earlier::Listed, fresh, true, &[GREEN][..]),
            (Earlier::ListedLogin, still, false, &[][..]),
            (Earlier::ListedLogin, still, true, &[GREEN][..]),
            (Earlier::ListedLogin, fresh, true, &[GREEN][..]),
            // Nothing listed: the picture of a failing step stays usable.
            (Earlier::Login, still, false, &[BLUE][..]),
            (Earlier::Login, fresh, true, closed),
        ] {
            let dir = common::temp_repo();
            pictures(&dir);
            if !line_1 {
                std::fs::remove_file(dir.join("01.png")).unwrap();
            }
            let raw = dir.join(raw);
            recording(60, frames, 9.0, &raw);

            let lines = Some([7_100, 8_000, LAST_ROW]);
            let (receipt, repo) = checked(&raw, platform, earlier, lines, Line2::Fails);

            let name = format!("{platform:?}, {earlier:?}, {frames}, line 1's picture: {line_1}");
            let published = repo.join("runs").join(run_id()).join("media/video-published.mp4");
            if screens.is_empty() {
                assert!(!published.exists(), "{name}: {:?}", common::frame_colours(&published));
                let reason = if earlier == Earlier::Listed { "no-admitted-frame" } else { "no-frame-after-login" };
                assert_eq!(receipt.outcomes["videoReason"], reason, "{name}");
                continue;
            }
            assert_eq!(receipt.outcomes["video"], "available", "{name}");
            let mut colours = common::frame_colours(&published);
            colours.dedup_by(|a, b| near(a, b));
            assert_eq!(colours.len(), screens.len(), "{name}: {colours:?}");
            for (colour, screen) in colours.iter().zip(screens) {
                assert!(near(colour, screen), "{name}: {colours:?}");
            }
        }
    }
}
