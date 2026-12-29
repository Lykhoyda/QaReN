mod common;

use qaren::commands::cleanup::Outcome;
use qaren::exec::{CmdOutput, MockRunner, Spawned};
use qaren::record::{self, VideoStatus};
use qaren::runrecord::{Phase, PidIdentity, RecorderKind, RecorderResource, RunRecord};
use std::path::PathBuf;

const LSTART: &str = "Wed Aug 12 16:01:00 2026";

#[test]
#[ignore = "requires ffmpeg and ffprobe on PATH"]
fn real_publication_of_the_pr1142_timeline_has_no_dark_frame() {
    use std::process::Command;
    let dir = common::temp_repo();
    std::fs::create_dir_all(dir.join("media")).unwrap();
    let source = record::video_path(&dir);
    // PR1142: admitted at 18.900 s, last row at 33.526 s, runner teardown dark from 34.030 s.
    let generated = Command::new("ffmpeg")
        .args([
            "-v",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "color=red:s=16x16:r=30:d=18.9",
            "-f",
            "lavfi",
            "-i",
            "color=green:s=16x16:r=30:d=15.13",
            "-f",
            "lavfi",
            "-i",
            "color=black:s=16x16:r=30:d=6.7",
            "-filter_complex",
            "[0:v][1:v][2:v]concat=n=3:v=1:a=0",
            "-c:v",
            "libx264",
        ])
        .arg(&source)
        .output()
        .unwrap();
    assert!(
        generated.status.success(),
        "{}",
        String::from_utf8_lossy(&generated.stderr)
    );
    let original = std::fs::read(&source).unwrap();
    let mut runner = qaren::exec::RealRunner::new();
    assert_eq!(
        record::publication_copy(&mut runner, &dir, Some(18_900), Some(33_526), false),
        VideoStatus::Available,
    );
    let copy = record::published_video_path(&dir);
    let duration = Command::new("ffprobe")
        .args([
            "-v",
            "error",
            "-show_entries",
            "format=duration",
            "-of",
            "csv=p=0",
        ])
        .arg(&copy)
        .output()
        .unwrap();
    assert!(duration.status.success());
    let seconds: f64 = String::from_utf8(duration.stdout)
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    assert!((seconds - 14.626).abs() < 0.05, "duration: {seconds}");
    let frames = Command::new("ffmpeg")
        .args(["-v", "error", "-i"])
        .arg(&copy)
        .args(["-f", "rawvideo", "-pix_fmt", "rgb24", "-"])
        .output()
        .unwrap();
    assert!(frames.status.success());
    let dark = frames
        .stdout
        .chunks_exact(16 * 16 * 3)
        .filter(|frame| {
            !frame
                .chunks_exact(3)
                .all(|p| p[1] > 80 && p[0] < 20 && p[2] < 20)
        })
        .count();
    assert_eq!(dark, 0);
    assert_eq!(std::fs::read(&source).unwrap(), original);
}

// Source: device QA of pull request 1708. The recording ended at 8.233 s and the clip starts at 16.459 s.
#[test]
#[ignore = "requires ffmpeg and ffprobe on PATH"]
fn a_recording_that_ends_before_the_window_publishes_its_last_frame_for_the_whole_window() {
    let dir = common::temp_repo();
    std::fs::create_dir_all(dir.join("media")).unwrap();
    let source = record::video_path(&dir);
    common::checked_stdout(
        std::process::Command::new("ffmpeg")
            .args([
                "-v",
                "error",
                "-f",
                "lavfi",
                "-i",
                "color=red:s=16x16:r=30:d=7.3",
                "-f",
                "lavfi",
                "-i",
                "color=green:s=16x16:r=30:d=0.933",
                "-filter_complex",
                "[0:v][1:v]concat=n=2:v=1:a=0",
                "-c:v",
                "libx264",
            ])
            .arg(&source),
        &source,
    );
    let mut runner = qaren::exec::RealRunner::new();
    // 8.210 s falls inside the last frame's own time, where the plain cut is empty too.
    for (start, end, length) in [(16_459, 32_230, 15.771), (8_210, 11_210, 3.0)] {
        assert_eq!(
            record::publication_copy(&mut runner, &dir, Some(start), Some(end), false).reason(),
            Some(record::VideoReason::TrimFailed),
            "start {start}"
        );
        let recorded = record::recording_ended_before(&mut runner, &dir, start).unwrap();
        assert_eq!(
            record::hold_last_frame(&mut runner, &dir, start, end),
            VideoStatus::Available,
            "start {start}"
        );
        assert!((8_200..=8_267).contains(&recorded), "recorded: {recorded}");
        let copy = record::published_video_path(&dir);
        let frames = common::checked_stdout(
            std::process::Command::new("ffmpeg")
                .args(["-v", "error", "-i"])
                .arg(&copy)
                .args(["-f", "rawvideo", "-pix_fmt", "rgb24", "-"]),
            &copy,
        );
        let frames: Vec<&[u8]> = frames.chunks_exact(16 * 16 * 3).collect();
        let seconds = frames.len() as f64 / 30.0;
        assert!(
            (seconds - length).abs() < 0.05,
            "start {start}: {seconds} s"
        );
        assert!(
            frames.iter().all(|f| f
                .chunks_exact(3)
                .all(|p| p[1] > 80 && p[0] < 20 && p[2] < 20)),
            "start {start}: a frame is not the last recorded one"
        );
    }
    // A window the recording reaches is not this case.
    assert_eq!(
        record::recording_ended_before(&mut runner, &dir, 5_000),
        None
    );
}

// Source: review of pull request 1708. The recording ended at 20.2 s and the last row at 22.5 s, so the clip
// lost its last two lines.
#[test]
#[ignore = "requires ffmpeg and ffprobe on PATH"]
fn a_recording_that_ends_inside_the_window_holds_its_last_frame_to_the_last_row() {
    let dir = common::temp_repo();
    std::fs::create_dir_all(dir.join("media")).unwrap();
    let source = record::video_path(&dir);
    common::checked_stdout(
        std::process::Command::new("ffmpeg")
            .args([
                "-v",
                "error",
                "-f",
                "lavfi",
                "-i",
                "color=red:s=16x16:r=30:d=18",
                "-f",
                "lavfi",
                "-i",
                "color=green:s=16x16:r=30:d=2.2",
                "-filter_complex",
                "[0:v][1:v]concat=n=2:v=1:a=0",
                "-c:v",
                "libx264",
            ])
            .arg(&source),
        &source,
    );
    let mut runner = qaren::exec::RealRunner::new();
    assert_eq!(
        record::publication_copy(&mut runner, &dir, Some(13_600), Some(22_500), false),
        VideoStatus::Available
    );
    let copy = record::published_video_path(&dir);
    let frames = common::checked_stdout(
        std::process::Command::new("ffmpeg")
            .args(["-v", "error", "-i"])
            .arg(&copy)
            .args(["-f", "rawvideo", "-pix_fmt", "rgb24", "-"]),
        &copy,
    );
    let frames: Vec<&[u8]> = frames.chunks_exact(16 * 16 * 3).collect();
    let seconds = frames.len() as f64 / 30.0;
    assert!((seconds - 8.9).abs() < 0.05, "{seconds} s");
    let green = |f: &&&[u8]| {
        f.chunks_exact(3)
            .all(|p| p[1] > 80 && p[0] < 20 && p[2] < 20)
    };
    let turned = frames.iter().take_while(|f| !green(f)).count() as f64 / 30.0;
    assert!((turned - 4.4).abs() < 0.07, "green from {turned} s");
    assert!(frames[133..].iter().all(|f| green(&f)));
}

const BURSTS: &str = "color=c=black:s=320x240:r=60:d=6,geq=lum='if(lt(N,100),20+N*5,if(lt(N,250),85+(N-180)*5,155+(N-300)*5))':cb=128:cr=128,select='lt(t,0.2)+between(t,3,3.2)+between(t,5,5.2)'";

fn stores_more_than_its_gap(raw: &std::path::Path) -> bool {
    let probe = common::checked_stdout(
        std::process::Command::new("ffprobe")
            .args([
                "-v",
                "error",
                "-select_streams",
                "v:0",
                "-show_entries",
                "frame=pts_time,duration_time",
                "-of",
                "csv=p=0",
            ])
            .arg(raw),
        raw,
    );
    let mut frames: Vec<(f64, f64)> = String::from_utf8_lossy(&probe)
        .lines()
        .filter_map(|line| {
            let mut fields = line.trim_end_matches(',').split(',');
            Some((fields.next()?.parse().ok()?, fields.next()?.parse().ok()?))
        })
        .collect();
    frames.sort_by(|a, b| a.0.total_cmp(&b.0));
    frames
        .windows(2)
        .any(|pair| pair[0].1 > pair[1].0 - pair[0].0 + 0.05)
}

fn parse_pairs<T: std::str::FromStr>(value: &str) -> Vec<(T, T)> {
    value
        .split(';')
        .filter(|pair| !pair.trim().is_empty())
        .map(|pair| {
            let (a, b) = pair
                .split_once(',')
                .unwrap_or_else(|| panic!("expected a,b: {pair}"));
            let parse = |x: &str| {
                x.trim()
                    .parse()
                    .unwrap_or_else(|_| panic!("not a number: {x}"))
            };
            (parse(a), parse(b))
        })
        .collect()
}

#[test]
#[ignore = "requires ffmpeg and ffprobe on PATH"]
fn bursty_capture_keeps_each_picture_at_its_time() {
    let dir = common::temp_repo();
    std::fs::create_dir_all(dir.join("media")).unwrap();
    let raw = dir.join("media/raw.mov");
    common::checked_stdout(
        std::process::Command::new("ffmpeg")
            .args([
                "-y",
                "-v",
                "error",
                "-f",
                "lavfi",
                "-i",
                BURSTS,
                "-fps_mode",
                "passthrough",
                "-c:v",
                "libx264",
                "-bf",
                "2",
                "-pix_fmt",
                "yuv420p",
            ])
            .arg(&raw),
        &raw,
    );
    assert!(
        stores_more_than_its_gap(&raw),
        "the generated clip no longer contains the fault; this ffmpeg writes other durations"
    );

    let mut failures = Vec::new();
    let mut runner = qaren::exec::RealRunner::new();
    match record::finalize(&mut runner, &dir) {
        VideoStatus::Available => {
            failures.extend(common::timeline_failures(
                &raw,
                &record::video_path(&dir),
                0.0,
                None,
                &[(3.2, 0.183333), (5.2, 3.2)],
            ));
            for (start, end) in [(2_900u64, 5_100u64), (2_917, 5_117)] {
                match record::publication_copy(&mut runner, &dir, Some(start), Some(end), false) {
                    VideoStatus::Available => failures.extend(common::timeline_failures(
                        &raw,
                        &record::published_video_path(&dir),
                        start as f64 / 1000.0,
                        Some((end - start) as f64 / 1000.0),
                        &[(3.2, 0.183333)],
                    )),
                    other => failures.push(format!("publication {start}-{end}: {other:?}")),
                }
            }
        }
        other => failures.push(format!("finalize: {other:?}")),
    }
    assert!(failures.is_empty(), "{failures:#?}");
}

fn green(colour: &[u8; 3]) -> bool {
    colour[1] > 80 && colour[0] < 40 && colour[2] < 40
}

// Source: a passing run whose video ended before its last screen change. Its recording held the change in a
// last frame stored with a display time of 17 ms, 4 s after the frame before it.
#[test]
#[ignore = "requires ffmpeg and ffprobe on PATH"]
fn a_last_frame_with_a_short_display_time_stays_in_the_video() {
    // Frame 251 of a 60 fps clock starts at 4.183 s, where rounding to 30 fps gives its start and end one slot.
    for last in [250, 251, 252, 253] {
        let dir = common::temp_repo();
        std::fs::create_dir_all(dir.join("media")).unwrap();
        let raw = dir.join("media/raw.mov");
        common::checked_stdout(
            std::process::Command::new("ffmpeg")
                .args(["-v", "error", "-f", "lavfi", "-i"])
                .arg(format!("color=red:s=320x240:r=60:d=5,drawbox=color=green:t=fill:enable='gte(t,1)',select='lt(t,0.4)+eq(n,{last})'"))
                .args(["-fps_mode", "passthrough", "-c:v", "libx264", "-bf", "2", "-pix_fmt", "yuv420p"])
                .arg(&raw),
            &raw,
        );
        let mut runner = qaren::exec::RealRunner::new();
        assert_eq!(
            record::finalize(&mut runner, &dir),
            VideoStatus::Available,
            "{last}"
        );
        let frames = common::frame_colours(&record::video_path(&dir));
        assert!(green(frames.last().unwrap()), "{last}: {:?}", frames.last());
        let changed = frames.iter().position(green).unwrap() as f64 / 30.0;
        assert!(
            (changed - f64::from(last) / 60.0).abs() < 0.034,
            "{last}: changed at {changed} s"
        );
        // A longer file would hide a recording that ended before the published window.
        assert!(frames.iter().filter(|c| green(c)).count() <= 2, "{last}");
        assert_eq!(
            record::publication_copy(&mut runner, &dir, Some(1_000), Some(6_000), false),
            VideoStatus::Available,
            "{last}"
        );
        let held = common::frame_colours(&record::published_video_path(&dir));
        assert!(
            held[97..].iter().all(green),
            "{last}: the change is not held to the last row"
        );
    }
}

type Filled = ((usize, usize), (usize, usize), [u8; 3]);

fn white_screen_with(filled: &[Filled], image: &std::path::Path) {
    const WIDTH: usize = 1206;
    const HEIGHT: usize = 2622;
    let mut pixels = vec![255u8; WIDTH * HEIGHT * 3];
    for ((x, y), (width, height), colour) in filled {
        for row in *y..y + height {
            for pixel in pixels[(row * WIDTH + x) * 3..][..width * 3].chunks_exact_mut(3) {
                pixel.copy_from_slice(colour);
            }
        }
    }
    let mut bytes = format!("P6\n{WIDTH} {HEIGHT}\n255\n").into_bytes();
    bytes.extend(pixels);
    std::fs::write(image, bytes).unwrap();
}

// Source: the published iOS video of a passing walk ends on the final screen, or on the final step's own
// picture. Sizes, places and colours are those of the Test App's settings on an iPhone 17: the Dynamic
// Island, which only the video draws, solid accent colours, and one line of text that changed last.
#[test]
#[ignore = "requires ffmpeg and ffprobe on PATH"]
fn a_clip_that_ends_on_another_screen_closes_with_the_last_picture() {
    const BLACK: [u8; 3] = [0; 3];
    const ISLAND: Filled = ((414, 42), (378, 111), BLACK);
    const OLD_LINE: Filled = ((250, 1440), (300, 45), BLACK);
    const NEW_LINE: Filled = ((250, 1440), (210, 45), BLACK);
    const GREEN: Filled = ((180, 1765), (110, 110), [34, 197, 94]);
    const PURPLE: Filled = ((320, 1765), (110, 110), [168, 85, 247]);
    const RED: Filled = ((460, 1765), (110, 110), [239, 68, 68]);
    const WHOLE: Filled = ((0, 0), (1206, 2622), [34, 197, 94]);
    for (name, pictured, rotation, closes) in [
        (
            "same screen",
            &[OLD_LINE, GREEN, PURPLE, RED][..],
            "null",
            false,
        ),
        (
            "changed line",
            &[NEW_LINE, GREEN, PURPLE, RED][..],
            "null",
            true,
        ),
        ("turned device", &[WHOLE][..], "transpose", true),
    ] {
        let dir = common::temp_repo();
        std::fs::create_dir_all(dir.join("media")).unwrap();
        std::fs::create_dir_all(dir.join("screenshots")).unwrap();
        let clip = record::published_video_path(&dir);
        let shot = dir.join("screenshots/01-line7.png");
        let image = dir.join("screen.ppm");
        white_screen_with(&[ISLAND, OLD_LINE, GREEN, PURPLE, RED], &image);
        // The simulator records in BT.709, while a screenshot is plain RGB.
        common::checked_stdout(
            std::process::Command::new("ffmpeg")
                .args([
                    "-v",
                    "error",
                    "-loop",
                    "1",
                    "-framerate",
                    "30",
                    "-t",
                    "1",
                    "-i",
                ])
                .arg(&image)
                .args([
                    "-vf",
                    "scale=out_color_matrix=bt709:out_range=tv,format=yuv420p",
                ])
                .args([
                    "-c:v",
                    "libx264",
                    "-preset",
                    "ultrafast",
                    "-colorspace",
                    "bt709",
                ])
                .args([
                    "-color_primaries",
                    "bt709",
                    "-color_trc",
                    "bt709",
                    "-color_range",
                    "tv",
                ])
                .arg(&clip),
            &clip,
        );
        white_screen_with(pictured, &image);
        common::checked_stdout(
            std::process::Command::new("ffmpeg")
                .args(["-v", "error", "-i"])
                .arg(&image)
                .args(["-vf", rotation])
                .arg(&shot),
            &shot,
        );
        let recorded = std::fs::read(&clip).unwrap();
        let ledger: qaren::core::Ledger = serde_json::from_value(serde_json::json!({
            "verdict":"PASS", "path":"walk", "videoPublication":"eligible",
            "blocks":[{"key":"plan","outcome":"pass","source":"discovered"}],
            "steps":[{"block":"plan","line":7,"attempt":1,"kind":"check","resolvedBy":"exact","t":900,
                      "outcome":"pass","screenshot":"screenshots/01-line7.png"}],
            "jev":{"calls":0,"medianMs":0},"llmTurns":0,"escapes":0,"recoveries":0
        }))
        .unwrap();
        let mut runner = qaren::exec::RealRunner::new();

        let note = record::end_on_last_picture(&mut runner, &dir, &ledger);

        assert_eq!(note.is_some(), closes, "{name}: {note:?}");
        if !closes {
            assert_eq!(std::fs::read(&clip).unwrap(), recorded, "{name}");
            continue;
        }
        assert!(note.unwrap().contains("closes with 1 s"), "{name}");
        // Every frame shrunk to 201x437, so one line of text is still 7 pixels high.
        let grey = |source: &std::path::Path, fit: &str| {
            common::checked_stdout(
                std::process::Command::new("ffmpeg")
                    .args(["-v", "error", "-i"])
                    .arg(source)
                    .args([
                        "-vf",
                        &format!("{fit}scale=201:437:flags=area,format=gray"),
                        "-f",
                        "rawvideo",
                        "-",
                    ]),
                source,
            )
        };
        let frames = grey(&clip, "");
        let frames: Vec<&[u8]> = frames.chunks_exact(201 * 437).collect();
        assert_eq!(
            frames.len(),
            60,
            "{name}: 1 s recorded and 1 s of the picture"
        );
        let whole = grey(
            &shot,
            "scale=1206:2622:force_original_aspect_ratio=decrease,pad=1206:2622:(ow-iw)/2:(oh-ih)/2,",
        );
        let apart = |frame: &[u8]| {
            frame
                .iter()
                .zip(&whole)
                .filter(|(a, b)| a.abs_diff(**b) > 60)
                .count()
        };
        assert!(
            frames[..30].iter().all(|f| apart(f) > 300),
            "{name}: the recorded part changed"
        );
        assert!(
            frames[30..].iter().all(|f| apart(f) == 0),
            "{name}: the end is not the picture"
        );
    }
}

fn decodes_out_of_order_by_default(raw: &std::path::Path) -> bool {
    let output = std::process::Command::new("ffmpeg")
        .args(["-hide_banner", "-i"])
        .arg(raw)
        .args([
            "-vf",
            "showinfo",
            "-fps_mode",
            "passthrough",
            "-f",
            "null",
            "-",
        ])
        .output()
        .unwrap();
    assert!(output.status.success(), "{}", raw.display());
    let times: Vec<f64> = String::from_utf8_lossy(&output.stderr)
        .split_whitespace()
        .filter_map(|word| word.strip_prefix("pts_time:")?.parse().ok())
        .collect();
    times.windows(2).any(|pair| pair[1] < pair[0])
}

// The simulator recorder's fault: decode times seconds behind the presentation times, and one
// repeated presentation time, after which a default decode stamps frames with their decode times.
#[test]
#[ignore = "requires ffmpeg and ffprobe on PATH"]
fn decode_time_capture_keeps_each_picture_at_its_time() {
    let dir = common::temp_repo();
    std::fs::create_dir_all(dir.join("media")).unwrap();
    let source = dir.join("media/source.mov");
    let raw = dir.join("media/raw.mov");
    common::checked_stdout(
        std::process::Command::new("ffmpeg")
            .args([
                "-y",
                "-v",
                "error",
                "-f",
                "lavfi",
                "-i",
                "color=black:s=320x240:r=30:d=8,drawbox=x=0:y=0:w=iw:h=ih:color=white:t=fill:enable='gte(t,4)'",
                "-c:v",
                "libx264",
                "-bf",
                "3",
                "-pix_fmt",
                "yuv420p",
            ])
            .arg(&source),
        &source,
    );
    common::checked_stdout(
        std::process::Command::new("ffmpeg")
            .args(["-y", "-v", "error", "-i"])
            .arg(&source)
            .args([
                "-c",
                "copy",
                "-bsf:v",
                "setts=dts=DTS-9/TB:pts=if(eq(N\\,40)\\,PREV_OUTPTS\\,PTS)",
            ])
            .arg(&raw),
        &raw,
    );
    std::fs::remove_file(&source).unwrap();
    assert!(
        decodes_out_of_order_by_default(&raw),
        "the generated clip no longer contains the fault; this ffmpeg decodes it in order"
    );

    let mut failures = Vec::new();
    let mut runner = qaren::exec::RealRunner::new();
    match record::finalize(&mut runner, &dir) {
        VideoStatus::Available => {
            failures.extend(common::timeline_failures(
                &raw,
                &record::video_path(&dir),
                0.0,
                None,
                &[(4.0, 3.966667)],
            ));
            match record::publication_copy(&mut runner, &dir, Some(3_500), Some(6_000), false) {
                VideoStatus::Available => failures.extend(common::timeline_failures(
                    &raw,
                    &record::published_video_path(&dir),
                    3.5,
                    Some(2.5),
                    &[(4.0, 3.966667)],
                )),
                other => failures.push(format!("publication: {other:?}")),
            }
        }
        other => failures.push(format!("finalize: {other:?}")),
    }
    assert!(failures.is_empty(), "{failures:#?}");
}

#[test]
#[ignore = "requires ffmpeg and ffprobe on PATH"]
fn kept_capture_keeps_each_picture_at_its_time() {
    let Ok(kept) = std::env::var("QAREN_TEST_RAW_CAPTURE") else {
        panic!("set QAREN_TEST_RAW_CAPTURE to a kept raw capture (raw.mov or raw.mp4)");
    };
    let kept = PathBuf::from(kept);
    let dir = common::temp_repo();
    std::fs::create_dir_all(dir.join("media")).unwrap();
    let raw = if kept.extension().is_some_and(|ext| ext == "mp4") {
        dir.join("media/raw.mp4")
    } else {
        dir.join("media/raw.mov")
    };
    std::fs::copy(&kept, &raw).unwrap();
    let first = common::first_frame_time(&raw);
    let arrivals: Vec<(f64, f64)> = std::env::var("QAREN_TEST_ARRIVALS_S")
        .map(|value| parse_pairs(&value))
        .unwrap_or_default();
    let windows: Vec<(u64, u64)> = std::env::var("QAREN_TEST_PUBLICATION_WINDOWS_MS")
        .map(|value| parse_pairs(&value))
        .unwrap_or_default();

    let mut failures = Vec::new();
    let mut runner = qaren::exec::RealRunner::new();
    match record::finalize(&mut runner, &dir) {
        VideoStatus::Available => {
            failures.extend(common::timeline_failures(
                &raw,
                &record::video_path(&dir),
                first,
                None,
                &arrivals,
            ));
            for (start, end) in windows {
                let from = first + start as f64 / 1000.0;
                let to = first + end as f64 / 1000.0;
                let inside_window: Vec<(f64, f64)> = arrivals
                    .iter()
                    .copied()
                    .filter(|&(new_s, old_s)| {
                        [new_s, old_s].iter().all(|t| (from..=to).contains(t))
                    })
                    .collect();
                match record::publication_copy(&mut runner, &dir, Some(start), Some(end), false) {
                    VideoStatus::Available => failures.extend(common::timeline_failures(
                        &raw,
                        &record::published_video_path(&dir),
                        from,
                        Some((end - start) as f64 / 1000.0),
                        &inside_window,
                    )),
                    other => failures.push(format!("publication {start}-{end}: {other:?}")),
                }
            }
        }
        other => failures.push(format!("finalize: {other:?}")),
    }
    assert!(failures.is_empty(), "{failures:#?}");
}

fn walking_record() -> (common::TempRepo, RunRecord) {
    let repo = common::temp_repo();
    let record = common::base_record(
        &repo,
        &common::ios_scenario_yaml(8791),
        "check-20260812T160000Z",
        Phase::Walking,
    );
    std::fs::create_dir_all(RunRecord::run_dir(&repo, &record.run_id).join("logs")).unwrap();
    record.save(&repo).unwrap();
    (repo, record)
}

fn script_identity(mock: &mut MockRunner) {
    mock.expect_run("ps", CmdOutput::success(&format!("{LSTART}\n")));
    mock.expect_run("ps", CmdOutput::success("xcrun simctl io\n"));
}

#[test]
fn ios_start_persists_the_resource_and_waits_for_recording_started() {
    let (root, mut record) = walking_record();
    let mut mock = MockRunner::new();
    mock.expect_spawn_with_log(
        "simctl io U recordVideo --codec h264 --force",
        Spawned {
            pid: 7100,
            pgid: 7100,
        },
        "Recording started\n",
    );
    script_identity(&mut mock);

    record::start(
        &mut mock,
        &mut record,
        &root,
        record::RecordTarget::Ios("U"),
    )
    .unwrap();

    let recorder = RunRecord::load(&root, &record.run_id)
        .unwrap()
        .resources
        .recorder
        .unwrap();
    assert_eq!(recorder.pid, Some(7100));
    assert_eq!(recorder.kind, RecorderKind::IosSimulator);
    assert!(recorder.output.ends_with("media/raw.mov"));
    assert_eq!(mock.remaining(), 0);
}

// A recorder still alive at its deadline: interrupted, then proven gone.
fn script_silent_attempt(mock: &mut MockRunner, pid: i32) {
    mock.expect_spawn_with_log("recordVideo", Spawned { pid, pgid: pid }, "booting\n");
    script_identity(mock);
    mock.expect_run("ps", CmdOutput::success(&format!("{LSTART}\n")));
    mock.expect_run("ps", CmdOutput::success("S\n"));
    mock.expect_run(&format!("/bin/kill -INT {pid}"), CmdOutput::success(""));
    mock.expect_run("ps", CmdOutput::failed(1, ""));
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
}

// A recorder that exits on its own before reporting recording: never signalled, proven gone.
fn script_exited_attempt(mock: &mut MockRunner, pid: i32) {
    mock.expect_spawn_with_log("recordVideo", Spawned { pid, pgid: pid }, "booting\n");
    script_identity(mock);
    mock.exited_children.push((pid, 0));
    mock.expect_run(&format!("ps -p {pid}"), CmdOutput::failed(1, ""));
    mock.expect_run(&format!("ps -p {pid}"), CmdOutput::failed(1, ""));
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
}

fn recorder_spawns(mock: &MockRunner) -> Vec<&qaren::exec::CmdSpec> {
    mock.calls
        .iter()
        .filter(|c| c.label == "simctl-record-video")
        .collect()
}

#[test]
fn ios_start_reads_the_drain_marker_while_runtime_inputs_withhold_the_recorder_log() {
    let (root, mut record) = walking_record();
    let mut mock = MockRunner::new();
    mock.withhold_logs = true;
    mock.expect_spawn_with_log(
        "recordVideo",
        Spawned {
            pid: 7100,
            pgid: 7100,
        },
        "Recording started\n",
    );
    script_identity(&mut mock);

    record::start(
        &mut mock,
        &mut record,
        &root,
        record::RecordTarget::Ios("U"),
    )
    .unwrap();

    let logs = RunRecord::run_dir(&root, &record.run_id).join("logs");
    assert_eq!(
        std::fs::read_to_string(logs.join("recorder.log")).unwrap(),
        "[private output withheld]\n"
    );
    assert!(logs.join("recorder-1.started").is_file());
    assert_eq!(recorder_spawns(&mock).len(), 1);
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn ios_start_without_recording_started_retries_once_then_is_unavailable_and_the_run_continues() {
    let (root, mut record) = walking_record();
    let mut mock = MockRunner::new();
    script_silent_attempt(&mut mock, 7100);
    script_silent_attempt(&mut mock, 7101);

    let status = record::start(
        &mut mock,
        &mut record,
        &root,
        record::RecordTarget::Ios("U"),
    )
    .unwrap_err();

    assert_eq!(
        status,
        VideoStatus::unavailable(
            "recording did not start after 2 attempts: the recorder did not report recording within 10s (stop: removed)".into()
        )
    );
    assert_eq!(status.reason(), Some(record::VideoReason::RecorderFailed));
    assert_eq!(recorder_spawns(&mock).len(), 2);
    assert!(record.resources.recorder.is_none());
    assert!(RunRecord::load(&root, &record.run_id)
        .unwrap()
        .resources
        .recorder
        .is_none());
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn ios_start_retries_once_after_the_recorder_exits_early_and_the_second_start_records() {
    let (root, mut record) = walking_record();
    let run_dir = RunRecord::run_dir(&root, &record.run_id);
    let mut mock = MockRunner::new();
    script_exited_attempt(&mut mock, 7100);
    mock.expect_spawn_with_log(
        "recordVideo",
        Spawned {
            pid: 7101,
            pgid: 7101,
        },
        "Note: No display specified.\nRecording started\n",
    );
    script_identity(&mut mock);

    record::start(
        &mut mock,
        &mut record,
        &root,
        record::RecordTarget::Ios("U"),
    )
    .unwrap();

    let spawns = recorder_spawns(&mock);
    assert_eq!(spawns.len(), 2);
    assert!(spawns
        .iter()
        .all(|s| s.args.last().unwrap().ends_with("media/raw.mov")));
    assert!(run_dir.join("logs/recorder-2.started").is_file());
    assert!(!run_dir.join("logs/recorder-1.started").exists());
    for pid in [7100, 7101] {
        let named = common::resources_at_start(&mock, pid).recorder.unwrap();
        assert_eq!((named.pid, named.birth.unwrap().pid), (Some(pid), pid));
    }
    let saved = RunRecord::load(&root, &record.run_id).unwrap();
    assert_eq!(saved.resources.recorder.unwrap().pid, Some(7101));
    assert!(
        saved.history.iter().any(|h| h.note
            == "iOS recorder start 1: the recorder exited before it reported recording; starting it once more"),
        "{:?}",
        saved.history
    );
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn a_recorder_that_exits_early_twice_is_named_as_the_cause() {
    let (root, mut record) = walking_record();
    let mut mock = MockRunner::new();
    script_exited_attempt(&mut mock, 7100);
    script_exited_attempt(&mut mock, 7101);

    let status = record::start(
        &mut mock,
        &mut record,
        &root,
        record::RecordTarget::Ios("U"),
    )
    .unwrap_err();

    assert_eq!(
        status,
        VideoStatus::unavailable(
            "recording did not start after 2 attempts: the recorder exited before it reported recording (stop: removed)".into()
        )
    );
    assert!(record.resources.recorder.is_none());
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn a_first_recorder_not_proven_gone_is_kept_for_teardown_and_never_started_again() {
    let (root, mut record) = walking_record();
    let mut mock = MockRunner::new();
    mock.expect_spawn_with_log(
        "recordVideo",
        Spawned {
            pid: 7100,
            pgid: 7100,
        },
        "booting\n",
    );
    script_identity(&mut mock);
    mock.expect_run("ps", CmdOutput::success(&format!("{LSTART}\n")));
    mock.expect_run("ps", CmdOutput::success("S\n"));
    mock.expect_run("/bin/kill -INT 7100", CmdOutput::success(""));
    mock.expect_run("ps", CmdOutput::failed(1, ""));
    mock.expect_run("ps -A", CmdOutput::failed(1, "ps unavailable"));

    let status = record::start(
        &mut mock,
        &mut record,
        &root,
        record::RecordTarget::Ios("U"),
    )
    .unwrap_err();

    let VideoStatus::Unavailable { detail, .. } = &status else {
        panic!("{status}");
    };
    assert!(
        detail.starts_with(
            "recording did not start after 1 attempt: the recorder did not report recording within 10s (stop: "
        ),
        "{detail}"
    );
    assert_eq!(recorder_spawns(&mock).len(), 1);
    assert!(record.resources.recorder.is_some());
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn stop_sends_sigint_and_waits_for_exit() {
    let (root, mut record) = walking_record();
    record.resources.recorder = Some(RecorderResource {
        pid: Some(7100),
        birth: Some(PidIdentity {
            pid: 7100,
            started_at: LSTART.into(),
            started_utc: None,
            command: qaren::redact::OutputText::from_output("xcrun"),
        }),
        pulled_sha256: None,
        kind: RecorderKind::IosSimulator,
        device: "U".into(),
        output: PathBuf::from("raw.mov"),
    });
    let mut mock = MockRunner::new();
    mock.expect_run("ps", CmdOutput::success(&format!("{LSTART}\n")));
    mock.expect_run("ps", CmdOutput::success("S\n"));
    mock.expect_run("/bin/kill -INT 7100", CmdOutput::success(""));
    mock.expect_run("ps", CmdOutput::success(&format!("{LSTART}\n")));
    mock.expect_run("ps", CmdOutput::success("S\n"));
    mock.expect_run("ps", CmdOutput::success(&format!("{LSTART}\n")));
    mock.expect_run("ps", CmdOutput::success("Z\n"));
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));

    assert_eq!(
        record::stop(&mut mock, &mut record, &root),
        Outcome::Removed
    );

    assert!(record.resources.recorder.is_none());
    assert_eq!(mock.remaining(), 0);
    let kill = mock
        .calls
        .iter()
        .find(|c| c.label == "recorder-interrupt")
        .unwrap();
    assert_eq!(kill.args, ["-INT", "7100"]);
}

#[test]
fn a_recorder_with_an_unproven_spawn_is_unresolved() {
    let (root, mut record) = walking_record();
    record.resources.recorder = Some(RecorderResource {
        pid: None,
        birth: None,
        pulled_sha256: None,
        kind: RecorderKind::IosSimulator,
        device: "U".into(),
        output: PathBuf::from("raw.mov"),
    });
    let outcome = record::stop(&mut MockRunner::new(), &mut record, &root);
    assert!(matches!(outcome, Outcome::Unresolved(_)));
    assert!(record.resources.recorder.is_some());
}

// Deletes the worktree directory when git is asked to remove it, as git would.
struct GitRemoves(MockRunner, Option<PathBuf>);

impl qaren::exec::Runner for GitRemoves {
    fn execute(&mut self, spec: &qaren::exec::CmdSpec, interruptible: bool) -> CmdOutput {
        if spec.args.starts_with(&["worktree".into(), "remove".into()]) {
            let _ = std::fs::remove_dir_all(spec.args.last().unwrap());
        }
        if let Some(path) = &self.1 {
            if spec.label == "ps-command" {
                std::fs::rename(path, path.with_extension("backup")).unwrap();
                std::fs::create_dir(path).unwrap();
            } else if spec.label == "kill-group"
                && spec.args.first().map(String::as_str) == Some("-KILL")
            {
                std::fs::remove_dir(path).unwrap();
                std::fs::rename(path.with_extension("backup"), path).unwrap();
            }
        }
        self.0.execute(spec, interruptible)
    }
    fn spawn_group_unchecked(
        &mut self,
        spec: &qaren::exec::CmdSpec,
        log: &std::path::Path,
    ) -> std::io::Result<Spawned> {
        self.0.spawn_group_unchecked(spec, log)
    }
    fn spawn_piped_unchecked(
        &mut self,
        spec: &qaren::exec::CmdSpec,
        log: &std::path::Path,
    ) -> std::io::Result<qaren::exec::PipedChild> {
        self.0.spawn_piped_unchecked(spec, log)
    }
    fn sleep(&mut self, d: std::time::Duration) {
        self.0.sleep(d)
    }
    fn now_epoch_ms(&self) -> u64 {
        self.0.now_epoch_ms()
    }
    fn commands_executed(&self) -> u64 {
        self.0.commands_executed()
    }
}

fn pr_run_record() -> (common::TempRepo, RunRecord, PathBuf) {
    let (root, mut record) = walking_record();
    record.resources.recorder = Some(RecorderResource {
        pid: Some(7100),
        birth: Some(PidIdentity {
            pid: 7100,
            started_at: LSTART.into(),
            started_utc: None,
            command: qaren::redact::OutputText::from_output("xcrun"),
        }),
        pulled_sha256: None,
        kind: RecorderKind::IosSimulator,
        device: "U".into(),
        output: PathBuf::from("raw.mov"),
    });
    let wt = qaren::worktree::pr_worktree_path(&RunRecord::run_dir(&root, &record.run_id));
    std::fs::create_dir_all(&wt).unwrap();
    record.resources.pr_worktree = Some(qaren::runrecord::PrWorktreeResource {
        repo_root: root.to_path_buf(),
        path: wt.clone(),
    });
    record.save(&root).unwrap();
    (root, record, wt)
}

#[test]
fn a_dead_owners_recorder_is_stopped_and_its_worktree_removed() {
    let (root, record, wt) = pr_run_record();
    let mut mock = MockRunner::new();
    mock.expect_run("ps -p 999", CmdOutput::failed(1, "")); // owner gone
    mock.expect_run("ps", CmdOutput::success(&format!("{LSTART}\n")));
    mock.expect_run("ps", CmdOutput::success("S\n"));
    mock.expect_run("/bin/kill -INT 7100", CmdOutput::success(""));
    mock.expect_run("ps", CmdOutput::failed(1, ""));
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
    mock.expect_run("du -sk", CmdOutput::success("4\n"));
    mock.expect_run("worktree remove --force", CmdOutput::success(""));
    let mut runner = GitRemoves(mock, None);

    let receipt = qaren::commands::cleanup::cleanup(&mut runner, &root, &record.run_id);

    assert_eq!(receipt.cleanup["recorder"], "removed");
    assert_eq!(
        receipt.cleanup["pr_worktree"],
        "removed (reclaimed 4096 bytes)"
    );
    assert!(!wt.exists());
    let saved = RunRecord::load(&root, &record.run_id).unwrap();
    assert!(saved.resources.recorder.is_none());
    assert!(saved.resources.pr_worktree.is_none());
    assert_eq!(runner.0.remaining(), 0);
}

#[test]
fn a_live_owners_recorder_and_worktree_are_untouched() {
    let (root, record, wt) = pr_run_record();
    let mut mock = MockRunner::new();
    mock.expect_run(
        "ps -p 999",
        CmdOutput::success("Wed Aug 12 15:00:00 2026\n"),
    );
    mock.expect_run("ps -p 999", CmdOutput::success("S\n"));

    let receipt = qaren::commands::cleanup::cleanup(&mut mock, &root, &record.run_id);

    assert!(receipt.cleanup["recorder"].starts_with("refused"));
    assert!(receipt.cleanup["pr_worktree"].starts_with("refused"));
    assert!(wt.exists());
    let saved = RunRecord::load(&root, &record.run_id).unwrap();
    assert!(saved.resources.recorder.is_some());
    assert!(saved.resources.pr_worktree.is_some());
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn unknown_identity_abort_never_signals_and_retains_ownership_until_group_absence() {
    let (root, mut record) = walking_record();
    let mut mock = MockRunner::new();
    mock.expect_spawn_with_log(
        "recordVideo",
        Spawned {
            pid: 7100,
            pgid: 7100,
        },
        "",
    );
    mock.expect_run("ps", CmdOutput::failed(1, "identity unavailable"));
    mock.expect_run("ps", CmdOutput::failed(1, "identity unavailable"));
    mock.expect_run("ps -A", CmdOutput::success("7100 7100 S\n"));
    mock.expect_run("ps -A", CmdOutput::success("7100 7100 S\n"));
    assert!(record::start(
        &mut mock,
        &mut record,
        &root,
        record::RecordTarget::Ios("U")
    )
    .is_err());
    assert!(mock.calls.iter().all(|spec| spec.program != "/bin/kill"));
    let mut saved = RunRecord::load(&root, &record.run_id).unwrap();
    assert_eq!(saved.resources.recorder.as_ref().unwrap().pid, Some(7100));
    mock.expect_run("ps -A", CmdOutput::success("7100 7100 S\n"));
    mock.expect_run("ps -A", CmdOutput::success("7100 7100 S\n"));
    assert!(matches!(
        record::stop(&mut mock, &mut saved, &root),
        Outcome::Unresolved(_)
    ));
    assert!(saved.resources.recorder.is_some());
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
    assert_eq!(record::stop(&mut mock, &mut saved, &root), Outcome::Removed);
    assert!(RunRecord::load(&root, &record.run_id)
        .unwrap()
        .resources
        .recorder
        .is_none());
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn failed_persistence_and_abort_keep_the_proven_recorder_for_teardown() {
    let (root, mut record) = walking_record();
    let mut mock = MockRunner::new();
    mock.expect_spawn_with_log(
        "recordVideo",
        Spawned {
            pid: 7100,
            pgid: 7100,
        },
        "",
    );
    script_identity(&mut mock);
    mock.expect_run("ps -A", CmdOutput::success("7100 7100 S\n"));
    mock.expect_run("ps", CmdOutput::success(&format!("{LSTART}\n")));
    mock.expect_run("ps", CmdOutput::success("S\n"));
    mock.expect_run("lstart=", CmdOutput::success(LSTART));
    mock.expect_run("stat=", CmdOutput::success("S"));
    mock.expect_run("/bin/kill -TERM", CmdOutput::failed(1, "signal failed"));
    mock.expect_run("lstart=", CmdOutput::success(LSTART));
    mock.expect_run("stat=", CmdOutput::success("S"));
    mock.expect_run("/bin/kill -KILL", CmdOutput::failed(1, "signal failed"));
    mock.expect_run("ps -A", CmdOutput::success("7100 7100 S\n"));
    let mut runner = GitRemoves(mock, Some(RunRecord::path(&root, &record.run_id)));
    assert!(record::start(
        &mut runner,
        &mut record,
        &root,
        record::RecordTarget::Ios("U")
    )
    .is_err());
    let mut saved = RunRecord::load(&root, &record.run_id).unwrap();
    assert!(saved.resources.recorder.as_ref().unwrap().birth.is_some());
    runner
        .0
        .expect_run("ps", CmdOutput::success(&format!("{LSTART}\n")));
    runner.0.expect_run("ps", CmdOutput::success("S\n"));
    runner
        .0
        .expect_run("/bin/kill -INT 7100", CmdOutput::success(""));
    runner.0.expect_run("ps", CmdOutput::failed(1, ""));
    runner.0.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
    assert_eq!(
        record::stop(&mut runner, &mut saved, &root),
        Outcome::Removed
    );
    assert!(RunRecord::load(&root, &record.run_id)
        .unwrap()
        .resources
        .recorder
        .is_none());
    assert_eq!(runner.0.remaining(), 0);
}

#[test]
fn dead_owner_worktrees_wait_for_each_producer_then_retry_removal() {
    for producer in ["build", "core", "metro"] {
        let (root, mut record, wt) = pr_run_record();
        record.resources.recorder = None;
        match producer {
            "build" => {
                record.resources.begin_build().unwrap();
                record.resources.record_build_spawned(5000, None).unwrap();
            }
            "core" => {
                record.resources.core = Some(qaren::runrecord::CoreResource {
                    pgid: 5000,
                    identity: None,
                })
            }
            "metro" => {
                record.resources.metro = Some(qaren::runrecord::MetroResource {
                    spawned: Spawned {
                        pid: 5000,
                        pgid: 5000,
                    },
                    identity: Some(common::identity(5000, LSTART)),
                    port: 8791,
                    endpoint: "http://localhost:8791".into(),
                    log: root.join("metro.log"),
                })
            }
            _ => unreachable!(),
        }
        record.save(&root).unwrap();
        let mut mock = MockRunner::new();
        if producer == "core" {
            mock.expect_run("ps -p 999", CmdOutput::failed(1, ""));
        }
        if producer == "metro" {
            mock.expect_run("ps -p 5000", CmdOutput::failed(1, ""));
            mock.expect_run("lsof", CmdOutput::failed(2, "inventory unavailable"));
        } else {
            mock.expect_run("ps -A", CmdOutput::failed(1, "inventory unavailable"));
        }
        mock.expect_run("ps -p 999", CmdOutput::failed(1, ""));
        let mut runner = GitRemoves(mock, None);
        let receipt = qaren::commands::cleanup::cleanup(&mut runner, &root, &record.run_id);
        assert!(
            receipt.cleanup["pr_worktree"].contains("retained"),
            "{producer}"
        );
        assert!(wt.exists());
        assert!(RunRecord::load(&root, &record.run_id)
            .unwrap()
            .resources
            .pr_worktree
            .is_some());
        assert!(!runner
            .0
            .calls
            .iter()
            .any(|c| c.label == "git-worktree-remove"));
        assert_eq!(runner.0.remaining(), 0);
        let mut mock = MockRunner::new();
        if producer == "core" {
            mock.expect_run("ps -p 999", CmdOutput::failed(1, ""));
        }
        if producer == "metro" {
            mock.expect_run("ps -p 5000", CmdOutput::failed(1, ""));
            mock.expect_run("lsof", CmdOutput::failed(1, ""));
            mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
        } else {
            mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
        }
        mock.expect_run("ps -p 999", CmdOutput::failed(1, ""));
        mock.expect_run("du -sk", CmdOutput::success("4\n"));
        mock.expect_run("worktree remove --force", CmdOutput::success(""));
        let mut runner = GitRemoves(mock, None);
        let receipt = qaren::commands::cleanup::cleanup(&mut runner, &root, &record.run_id);
        assert_eq!(
            receipt.cleanup["pr_worktree"], "removed (reclaimed 4096 bytes)",
            "{producer}"
        );
        assert!(!wt.exists());
        assert!(RunRecord::load(&root, &record.run_id)
            .unwrap()
            .resources
            .pr_worktree
            .is_none());
        assert_eq!(runner.0.remaining(), 0);
    }
}

#[test]
fn unbound_metro_groups_retain_worktrees_and_leases_until_positive_absence() {
    for signaled in [false, true] {
        for inventory in [
            CmdOutput::success("1 1 S\n5001 5000 S\n"),
            CmdOutput::failed(1, "inventory denied"),
            CmdOutput::success("malformed\n"),
        ] {
            let (root, mut record, wt) = pr_run_record();
            record.resources.recorder = None;
            record.resources.metro = Some(qaren::runrecord::MetroResource {
                spawned: Spawned {
                    pid: 5000,
                    pgid: 5000,
                },
                identity: Some(common::identity(5000, LSTART)),
                port: 8791,
                endpoint: "http://localhost:8791".into(),
                log: root.join("metro.log"),
            });
            record.resources.lease = Some(
                qaren::lease::acquire(
                    &mut MockRunner::new(),
                    &root.join("locks"),
                    qaren::scenario::Platform::Ios,
                    "fixture-device",
                    &record.run_id,
                    None,
                )
                .unwrap(),
            );
            let lock = record.resources.lease.as_ref().unwrap().lock_dir.clone();
            record.save(&root).unwrap();
            for attempt in 0..2 {
                let mut mock = MockRunner::new();
                mock.expect_run("ps -p 999", CmdOutput::failed(1, ""));
                if signaled && attempt == 0 {
                    mock.expect_run("ps -p 5000", CmdOutput::success(&format!("{LSTART}\n")));
                    mock.expect_run("ps -p 5000", CmdOutput::success("S\n"));
                    mock.expect_run("lsof", CmdOutput::failed(1, ""));
                    mock.expect_run("lstart=", CmdOutput::success(LSTART));
                    mock.expect_run("stat=", CmdOutput::success("S"));
                    mock.expect_run("/bin/kill", CmdOutput::success(""));
                    mock.expect_run("lstart=", CmdOutput::success(LSTART));
                    mock.expect_run("stat=", CmdOutput::success("S"));
                    mock.expect_run("/bin/kill", CmdOutput::success(""));
                }
                mock.expect_run("ps -p 5000", CmdOutput::failed(1, ""));
                mock.expect_run("lsof", CmdOutput::failed(1, ""));
                mock.expect_run("ps -A", inventory.clone());
                mock.expect_run("ps -p 999", CmdOutput::failed(1, ""));
                let mut runner = GitRemoves(mock, None);
                let receipt = qaren::commands::cleanup::cleanup(&mut runner, &root, &record.run_id);
                assert!(receipt.cleanup["metro"].starts_with("unresolved"));
                assert!(receipt.cleanup["pr_worktree"].contains("retained"));
                assert!(receipt.cleanup["device_lease"].contains("retained"));
                assert!(wt.exists());
                assert!(lock.exists());
                let saved = RunRecord::load(&root, &record.run_id).unwrap();
                assert_eq!(saved.resources.metro.unwrap().identity.unwrap().pid, 5000);
                assert!(saved.resources.pr_worktree.is_some());
                assert!(saved.resources.lease.is_some());
                assert_eq!(runner.0.remaining(), 0);
            }
            let mut mock = MockRunner::new();
            mock.expect_run("ps -p 999", CmdOutput::failed(1, ""));
            mock.expect_run("ps -p 5000", CmdOutput::failed(1, ""));
            mock.expect_run("lsof", CmdOutput::failed(1, ""));
            mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
            mock.expect_run("ps -p 999", CmdOutput::failed(1, ""));
            mock.expect_run("du -sk", CmdOutput::success("4\n"));
            mock.expect_run("worktree remove --force", CmdOutput::success(""));
            let mut runner = GitRemoves(mock, None);
            let receipt = qaren::commands::cleanup::cleanup(&mut runner, &root, &record.run_id);
            assert_eq!(receipt.cleanup["metro"], "absent");
            assert_eq!(
                receipt.cleanup["pr_worktree"],
                "removed (reclaimed 4096 bytes)"
            );
            assert_eq!(receipt.cleanup["device_lease"], "removed");
            assert!(!wt.exists());
            assert!(!lock.exists());
            assert_eq!(runner.0.remaining(), 0);
        }
    }
}

#[test]
fn cancellation_during_recorder_readiness_stops_and_retires_the_recorder() {
    let (root, mut record) = walking_record();
    let mut mock = MockRunner::new();
    mock.expect_spawn_with_log(
        "recordVideo",
        Spawned {
            pid: 7100,
            pgid: 7100,
        },
        "booting\n",
    );
    script_identity(&mut mock);
    mock.cancel_after = Some(("-o command=".into(), "received SIGTERM".into()));
    mock.expect_run("ps", CmdOutput::success(LSTART));
    mock.expect_run("ps", CmdOutput::success("S"));
    mock.expect_run("/bin/kill -INT 7100", CmdOutput::success(""));
    mock.expect_run("ps", CmdOutput::failed(1, ""));
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
    let status = record::start(
        &mut mock,
        &mut record,
        &root,
        record::RecordTarget::Ios("U"),
    )
    .unwrap_err();
    assert!(
        matches!(status, VideoStatus::Unavailable { detail: reason, .. } if reason.contains("SIGTERM"))
    );
    assert!(record.resources.recorder.is_none());
    assert!(RunRecord::load(&root, &record.run_id)
        .unwrap()
        .resources
        .recorder
        .is_none());
    assert_eq!(mock.remaining(), 0);
}

fn android_walking_record() -> (common::TempRepo, RunRecord) {
    use qaren::runrecord::BorrowedEmulatorResource;
    let (root, mut record) = walking_record();
    record.scenario.platform = qaren::scenario::Platform::Android;
    record.resources.adb_path = Some("/sdk/platform-tools/adb".into());
    record.resources.adb_local_serial = Some("emulator-5600".into());
    record.resources.android_emulator = Some(BorrowedEmulatorResource {
        serial: "emulator-5600".into(),
        avd: "recorder-test".into(),
        server_port: 5155,
        api_level: 37,
        abi: "x86_64".into(),
    });
    let media = RunRecord::run_dir(&root, &record.run_id).join("media");
    std::fs::create_dir_all(&media).unwrap();
    // Bytes supplied by the scripted successful pull; no completion evidence exists yet.
    std::fs::write(media.join("raw.mp4"), "complete recording").unwrap();
    record.resources.device_borrowed = true;
    record.resources.lease = Some(
        qaren::lease::acquire(
            &mut MockRunner::new(),
            &root.join("locks"),
            qaren::scenario::Platform::Android,
            "emulator-5600",
            &record.run_id,
            None,
        )
        .unwrap(),
    );
    record.save(&root).unwrap();
    (root, record)
}

fn android_recording_record() -> (common::TempRepo, RunRecord) {
    let (root, mut record) = android_walking_record();
    record.resources.recorder = Some(RecorderResource {
        pid: Some(7100),
        birth: Some(common::identity(7100, LSTART)),
        pulled_sha256: None,
        kind: RecorderKind::AndroidEmulator,
        device: "emulator-5600".into(),
        output: PathBuf::from(format!("/data/local/tmp/qaren-{}.mp4", record.run_id)),
    });
    record.save(&root).unwrap();
    (root, record)
}

#[test]
fn android_stop_records_kill_fallback_and_proves_absence_before_pulling() {
    let (root, mut record) = android_recording_record();
    let mut mock = MockRunner::new();
    mock.advance_on = Some(("shell pgrep -f".into(), 30_000));
    mock.adb_servers.push((5155, 41));
    mock.expect_run(
        "adb version",
        CmdOutput::success("Android Debug Bridge version 1.0.41"),
    );
    mock.expect_run("shell pkill -INT -f", CmdOutput::success(""));
    mock.expect_run("shell pgrep -f", CmdOutput::success("42\n"));
    mock.expect_run("shell pkill -KILL -f", CmdOutput::success(""));
    mock.expect_run("shell pgrep -f", CmdOutput::failed(1, ""));
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
    mock.expect_run("pull", CmdOutput::success(""));
    mock.expect_run("shell rm -f", CmdOutput::success(""));

    assert_eq!(
        record::stop(&mut mock, &mut record, &root),
        Outcome::Removed
    );
    let persisted = RunRecord::load(&root, &record.run_id).unwrap();
    assert!(persisted
        .history
        .iter()
        .any(|row| row.note.as_str().contains("finalized abnormally")));
    assert!(persisted.resources.recorder.is_none());
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn android_stop_keeps_device_media_and_resource_when_pull_fails_then_recovers() {
    let (root, mut record) = android_recording_record();
    let device_path = record.resources.recorder.as_ref().unwrap().output.clone();
    let mut mock = MockRunner::new();
    mock.adb_servers.push((5155, 41));
    mock.expect_run(
        "adb version",
        CmdOutput::success("Android Debug Bridge version 1.0.41"),
    );
    mock.expect_run("shell pkill -INT -f", CmdOutput::success(""));
    mock.expect_run("shell pgrep -f", CmdOutput::failed(1, ""));
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
    mock.expect_run("pull", CmdOutput::failed(1, "Permission denied"));
    mock.expect_run("shell [ -e", CmdOutput::success(""));
    assert_eq!(
        record::stop(&mut mock, &mut record, &root),
        Outcome::Unresolved(format!(
            "pull failed; media kept on device at {}",
            device_path.display()
        ))
    );
    assert!(record.resources.recorder.is_some());
    assert!(RunRecord::load(&root, &record.run_id)
        .unwrap()
        .resources
        .recorder
        .is_some());
    assert!(!mock.calls.iter().any(|call| call.label == "adb-rm"));
    assert_eq!(mock.remaining(), 0);

    let mut recovered = RunRecord::load(&root, &record.run_id).unwrap();
    let mut retry = MockRunner::new();
    retry.adb_servers.push((5155, 41));
    retry.expect_run(
        "adb version",
        CmdOutput::success("Android Debug Bridge version 1.0.41"),
    );
    retry.expect_run("shell pkill -INT -f", CmdOutput::failed(1, ""));
    retry.expect_run("shell pgrep -f", CmdOutput::failed(1, ""));
    retry.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
    retry.expect_run("pull", CmdOutput::success(""));
    retry.expect_run("shell rm -f", CmdOutput::success(""));
    assert_eq!(
        record::stop(&mut retry, &mut recovered, &root),
        Outcome::Removed
    );
    assert!(RunRecord::load(&root, &record.run_id)
        .unwrap()
        .resources
        .recorder
        .is_none());
    assert!(retry.calls[4]
        .args
        .last()
        .unwrap()
        .ends_with("media/raw.mp4"));
    for call in mock
        .calls
        .iter()
        .chain(&retry.calls)
        .filter(|call| call.program.ends_with("/adb") && call.label != "adb-version")
    {
        assert_eq!(&call.args[..2], &["-s", "emulator-5600"]);
        assert!(call
            .env
            .contains(&("ADB_SERVER_SOCKET".into(), "tcp:127.0.0.1:5155".into())));
    }
    assert_eq!(retry.remaining(), 0);
}

#[test]
fn android_stop_retires_only_after_device_rm_succeeds() {
    let (root, mut record) = android_recording_record();
    let mut mock = MockRunner::new();
    mock.adb_servers.push((5155, 41));
    mock.expect_run(
        "adb version",
        CmdOutput::success("Android Debug Bridge version 1.0.41"),
    );
    mock.expect_run("shell pkill -INT -f", CmdOutput::success(""));
    mock.expect_run("shell pgrep -f", CmdOutput::failed(1, ""));
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
    mock.expect_run("pull", CmdOutput::success(""));
    mock.expect_run("shell rm -f", CmdOutput::failed(1, "Permission denied"));
    assert!(
        matches!(record::stop(&mut mock,&mut record,&root),Outcome::Unresolved(reason) if reason.contains("device rm failed"))
    );
    assert!(RunRecord::load(&root, &record.run_id)
        .unwrap()
        .resources
        .recorder
        .is_some());
    assert_eq!(mock.remaining(), 0);
}

#[test]
fn android_start_without_a_path_pgrep_hit_is_unavailable_and_stops() {
    let (root, mut record) = android_walking_record();
    let mut mock = MockRunner::new();
    mock.advance_on = Some(("shell pgrep -f".into(), 10_000));
    mock.expect_run("shell rm -f", CmdOutput::success(""));
    mock.expect_spawn(
        "screenrecord --time-limit 0 --bit-rate 4000000",
        Spawned {
            pid: 7100,
            pgid: 7100,
        },
    );
    mock.expect_run("ps", CmdOutput::success(LSTART));
    mock.expect_run("ps", CmdOutput::success("adb shell screenrecord"));
    mock.expect_run("shell pgrep -f", CmdOutput::failed(1, ""));
    mock.adb_servers.push((5155, 41));
    mock.expect_run(
        "adb version",
        CmdOutput::success("Android Debug Bridge version 1.0.41"),
    );
    mock.expect_run("shell pkill -INT -f", CmdOutput::failed(1, ""));
    mock.expect_run("shell pgrep -f", CmdOutput::failed(1, ""));
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
    mock.expect_run("pull", CmdOutput::failed(1, "no file"));
    mock.expect_run("shell [ -e", CmdOutput::success("absent\n"));
    mock.expect_run("shell rm -f", CmdOutput::success(""));
    let status = record::start(
        &mut mock,
        &mut record,
        &root,
        record::RecordTarget::Android {
            adb: std::path::Path::new("/sdk/platform-tools/adb"),
            port: 5155,
            serial: "emulator-5600",
        },
    )
    .unwrap_err();
    assert!(
        matches!(status,VideoStatus::Unavailable { detail: reason, .. } if reason == "recorder did not start (stop: removed)")
    );
    assert!(record.resources.recorder.is_none());
    let named = common::resources_at_start(&mock, 7100).recorder.unwrap();
    assert_eq!((named.pid, named.birth.unwrap().pid), (Some(7100), 7100));
    assert_eq!(mock.calls[1].timeout_seconds, 0);
    assert_eq!(mock.remaining(), 0);
}

// It never ran, so nothing on the device is asked, stopped or pulled for it.
#[test]
fn an_android_recorder_without_a_proven_identity_is_never_let_run() {
    let (root, mut record) = android_walking_record();
    let mut mock = MockRunner::new();
    mock.expect_run("shell rm -f", CmdOutput::success(""));
    let spawned = Spawned {
        pid: 7100,
        pgid: 7100,
    };
    mock.expect_spawn("screenrecord", spawned);
    mock.expect_run("ps", CmdOutput::failed(1, ""));
    mock.expect_run("ps", CmdOutput::failed(1, ""));
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
    let target = record::RecordTarget::Android {
        adb: std::path::Path::new("/sdk/platform-tools/adb"),
        port: 5155,
        serial: "emulator-5600",
    };
    let status = record::start(&mut mock, &mut record, &root, target).unwrap_err();
    assert_eq!(
        status,
        VideoStatus::unavailable("recorder identity was not persisted".into())
    );
    assert!(mock.started_held.is_empty());
    let saved = RunRecord::load(&root, &record.run_id).unwrap();
    assert!(saved.resources.recorder.is_none());
    assert_eq!(mock.remaining(), 0);
}

// The record names a recorder before it runs, so cleanup can meet one that never wrote its file.
#[test]
fn a_failed_pull_retires_the_recorder_only_when_the_device_says_there_is_no_file() {
    let cut_off = CmdOutput {
        exit_code: Some(1),
        ..CmdOutput::success("absent\n")
    };
    for (answer, retired) in [
        (CmdOutput::success("absent\n"), true),
        (CmdOutput::success(""), false),
        (CmdOutput::failed(1, "adb: device offline"), false),
        (cut_off, false),
    ] {
        let (root, mut record) = android_recording_record();
        let mut mock = MockRunner::new();
        mock.adb_servers.push((5155, 41));
        mock.expect_run(
            "adb version",
            CmdOutput::success("Android Debug Bridge version 1.0.41"),
        );
        mock.expect_run("shell pkill -INT -f", CmdOutput::failed(1, ""));
        mock.expect_run("shell pgrep -f", CmdOutput::failed(1, ""));
        mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
        mock.expect_run("pull", CmdOutput::failed(1, "no file"));
        mock.expect_run("shell [ -e", answer);
        if retired {
            mock.expect_run("shell rm -f", CmdOutput::success(""));
        }
        let outcome = record::stop(&mut mock, &mut record, &root);
        assert_eq!(outcome == Outcome::Removed, retired, "{outcome:?}");
        let saved = RunRecord::load(&root, &record.run_id).unwrap();
        assert_eq!(saved.resources.recorder.is_none(), retired);
        assert_eq!(mock.remaining(), 0);
    }
}

#[test]
fn android_stop_refuses_unknown_device_state_and_failed_signals_without_pull_or_rm() {
    for failure in ["INT", "pgrep", "KILL", "after-KILL"] {
        let (root, mut record) = android_recording_record();
        let mut mock = MockRunner::new();
        mock.advance_on = Some(("shell pgrep -f".into(), 30_000));
        mock.adb_servers.push((5155, 41));
        mock.expect_run(
            "adb version",
            CmdOutput::success("Android Debug Bridge version 1.0.41"),
        );
        mock.expect_run(
            "shell pkill -INT -f",
            if failure == "INT" {
                CmdOutput::failed(2, "denied")
            } else {
                CmdOutput::success("")
            },
        );
        if failure != "INT" {
            mock.expect_run(
                "shell pgrep -f",
                if failure == "pgrep" {
                    CmdOutput::failed(2, "unknown")
                } else {
                    CmdOutput::success("42")
                },
            );
            if failure != "pgrep" {
                mock.expect_run(
                    "shell pkill -KILL -f",
                    if failure == "KILL" {
                        CmdOutput::failed(2, "denied")
                    } else {
                        CmdOutput::success("")
                    },
                );
                if failure == "after-KILL" {
                    mock.expect_run("shell pgrep -f", CmdOutput::success("42"));
                }
            }
        }
        assert!(
            matches!(
                record::stop(&mut mock, &mut record, &root),
                Outcome::Unresolved(_)
            ),
            "{failure}"
        );
        assert!(
            RunRecord::load(&root, &record.run_id)
                .unwrap()
                .resources
                .recorder
                .is_some(),
            "{failure}"
        );
        assert!(
            !mock
                .calls
                .iter()
                .any(|call| matches!(call.label.as_str(), "adb-pull" | "adb-rm")),
            "{failure}"
        );
        assert_eq!(mock.remaining(), 0, "{failure}");
    }
}

#[test]
fn android_stop_keeps_device_media_until_successful_pull_evidence_is_persisted() {
    let (root, mut record) = android_recording_record();
    let run_dir = RunRecord::run_dir(&root, &record.run_id);
    let failed_save = run_dir.join(format!(".run.json.tmp.{}", std::process::id()));
    std::fs::create_dir(&failed_save).unwrap();
    let mut mock = MockRunner::new();
    mock.adb_servers.push((5155, 41));
    mock.expect_run(
        "adb version",
        CmdOutput::success("Android Debug Bridge version 1.0.41"),
    );
    mock.expect_run("shell pkill -INT", CmdOutput::success(""));
    mock.expect_run("shell pgrep", CmdOutput::failed(1, ""));
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
    mock.expect_run("pull", CmdOutput::success(""));
    let outcome = record::stop(&mut mock, &mut record, &root);
    assert!(
        matches!(outcome, Outcome::Unresolved(reason) if reason.contains("pull evidence was not persisted"))
    );
    assert!(!mock.calls.iter().any(|c| c.label == "adb-rm"));
    assert!(record
        .resources
        .recorder
        .as_ref()
        .unwrap()
        .pulled_sha256
        .is_none());
    assert!(RunRecord::load(&root, &record.run_id)
        .unwrap()
        .resources
        .recorder
        .unwrap()
        .pulled_sha256
        .is_none());
    assert_eq!(mock.remaining(), 0);
    std::fs::remove_dir(failed_save).unwrap();

    // The local bytes alone cannot stand in for the failed evidence save.
    mock.expect_run(
        "adb version",
        CmdOutput::success("Android Debug Bridge version 1.0.41"),
    );
    mock.expect_run("shell pkill -INT", CmdOutput::failed(1, ""));
    mock.expect_run("shell pgrep", CmdOutput::failed(1, ""));
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
    mock.expect_run("pull", CmdOutput::success(""));
    mock.expect_run("shell rm", CmdOutput::success(""));
    assert_eq!(
        record::stop(&mut mock, &mut record, &root),
        Outcome::Removed
    );
    assert_eq!(mock.remaining(), 0);
}
