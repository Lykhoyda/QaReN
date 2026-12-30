use super::continuity::{plan_screenshot, publishable, screenshot_path, video_dimensions};
use super::{
    encode_published, media_dir, published_video_path, video_path, VideoReason, VideoStatus,
};
use crate::core::{Ledger, ListedReads, Row};
use crate::exec::{CmdSpec, Runner};
use std::path::Path;

// Mean brightness difference of the most different block. Ten kept iOS runs read 2 to 5 when the video
// ended on the last picture's screen, 24 for a blinking text cursor and 109 for one changed line of text.
const SAME_SCREEN: f64 = 12.0;

// Brightness only, because the simulator's video and its screenshots differ in colour. Both sides name one
// colour matrix, because older ffmpeg versions otherwise give the same solid colour two brightness values:
// with 4.4, those ten runs' complete videos read 18 or 19. The middle of the top edge is left out, because the
// video draws the Dynamic Island there and a screenshot does not.
const COMPARED: &str = "scale=480:960:flags=area:out_color_matrix=bt709:out_range=tv,format=yuv420p,drawbox=x=iw/3:y=0:w=iw/3:h=ih/14:color=black:t=fill";

// A failing step's picture that is kept back as an attachment stays out of the clip too. A list the core did not confirm
// needs no rule here: it leaves no clip.
fn may_show(row: &Row, ledger: &Ledger) -> bool {
    plan_screenshot(row, ledger)
        && !(row.outcome == "fail"
            && ledger
                .listed
                .as_ref()
                .is_some_and(ListedReads::holds_failing_picture))
}

/// Closes the published copy with the last plan line's own picture unless the copy already ends on that
/// screen: the simulator's recorder drops frames on a busy computer, and the copy ends slightly before the
/// last row. Returns the receipt line when a picture was needed.
pub fn end_on_last_picture(
    runner: &mut dyn Runner,
    run_dir: &Path,
    ledger: &Ledger,
) -> Option<String> {
    if !publishable(ledger) {
        return None;
    }
    // Never an earlier line's picture: it would show an earlier screen as the final one.
    let row = ledger
        .steps
        .iter()
        .rfind(|row| row.line > 0 && ledger.blocks.iter().any(|b| b.key == row.block))
        .filter(|row| may_show(row, ledger))?;
    let picture = screenshot_path(run_dir, row.screenshot.as_deref()?)?;
    if largest_difference(runner, &published_video_path(run_dir), &picture)
        .is_some_and(|difference| difference < SAME_SCREEN)
    {
        return None;
    }
    let line = row.line;
    Some(if close_with(runner, run_dir, &picture) {
        format!("the last recorded frame was not proven to show line {line}'s screen; the clip closes with 1 s of that line's picture")
    } else {
        format!("the last recorded frame was not proven to show line {line}'s screen, and QaReN could not add that line's picture")
    })
}

/// Publishes one second of the first plan line's own picture taken wholly after `from_ms`, when the recorder
/// wrote no frame there. Both moments are wall-clock ms; a row's time counts from `row_origin_ms`. Returns the
/// line and the clip's status, or nothing when no line kept such a picture or the ledger withholds the video.
pub fn show_first_picture_after(
    runner: &mut dyn Runner,
    run_dir: &Path,
    ledger: &Ledger,
    row_origin_ms: u64,
    from_ms: u64,
) -> Option<(u64, VideoStatus)> {
    if !publishable(ledger) {
        return None;
    }
    let (line, picture) = ledger
        .steps
        .iter()
        .filter(|row| may_show(row, ledger))
        .filter(|row| {
            row.timing
                .as_ref()
                .and_then(|timing| row.t.checked_sub(timing.total))
                .and_then(|started| row_origin_ms.checked_add(started))
                .is_some_and(|started| started >= from_ms)
        })
        .find_map(|row| {
            Some((
                row.line,
                screenshot_path(run_dir, row.screenshot.as_deref()?)?,
            ))
        })?;
    let Some((width, height)) = video_dimensions(runner, &video_path(run_dir)) else {
        return Some((
            line,
            VideoStatus::unavailable(VideoReason::TrimFailed.public_detail().into()),
        ));
    };
    let video = encode_published(
        runner,
        &published_video_path(run_dir),
        &one_second_of(&picture.to_string_lossy()),
        ["-vf", &fitted(width, height)],
    );
    Some((line, video))
}

fn one_second_of(picture: &str) -> [&str; 8] {
    ["-loop", "1", "-framerate", "30", "-t", "1", "-i", picture]
}

fn fitted(width: u32, height: u32) -> String {
    format!("scale={width}:{height}:force_original_aspect_ratio=decrease:out_color_matrix=bt709:out_range=tv,pad={width}:{height}:(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p")
}

fn largest_difference(runner: &mut dyn Runner, video: &Path, picture: &Path) -> Option<f64> {
    let filter = format!(
        "[0:v]{COMPARED}[a];[1:v]{COMPARED}[b];[a][b]blend=all_mode=difference,scale=80:160:flags=area,signalstats,metadata=mode=print:key=lavfi.signalstats.YMAX:file=-"
    );
    let output = runner.run(&CmdSpec::new(
        "ffmpeg-last-picture",
        "ffmpeg",
        &[
            "-v",
            "error",
            "-sseof",
            "-0.1",
            "-i",
            &video.to_string_lossy(),
            "-i",
            &picture.to_string_lossy(),
            "-filter_complex",
            &filter,
            "-an",
            "-f",
            "null",
            "-",
        ],
        60,
    ));
    if !output.ok() {
        return None;
    }
    output
        .stdout
        .lines()
        .filter_map(|line| line.strip_prefix("lavfi.signalstats.YMAX="))
        .next_back()?
        .parse()
        .ok()
}

fn close_with(runner: &mut dyn Runner, run_dir: &Path, picture: &Path) -> bool {
    let video = published_video_path(run_dir);
    let Some((width, height)) = video_dimensions(runner, &video) else {
        return false;
    };
    let out = media_dir(run_dir).join("video-closed.mp4");
    let filter = format!(
        "[0:v]setsar=1[clip];[1:v]{}[end];[clip][end]concat=n=2:v=1:a=0",
        fitted(width, height)
    );
    let (video_name, picture) = (video.to_string_lossy(), picture.to_string_lossy());
    let mut input = vec!["-i", video_name.as_ref()];
    input.extend(one_second_of(&picture));
    let closed = encode_published(runner, &out, &input, ["-filter_complex", &filter])
        == VideoStatus::Available
        && std::fs::rename(&out, &video).is_ok();
    if !closed {
        let _ = std::fs::remove_file(&out);
    }
    closed
}

#[cfg(test)]
mod tests {
    use super::super::continuity::tests::fixture;
    use super::*;
    use crate::core::WithholdCause;
    use crate::exec::{CmdOutput, MockRunner};
    use crate::record::VideoPublication;

    // Line 8 fails after a listed text or an unreadable toast showed during setup.
    fn fail_after_a_listed_setup(ledger: &mut Ledger) {
        ledger.steps[1].outcome = "fail".into();
        ledger.listed = serde_json::from_str(r#"{"texts":1,"before":true}"#).unwrap();
    }

    // Source: the video of a passing run ends on the final step's own picture, and withheld pictures never
    // reach a published file. The fixture's line 7 keeps a picture in every case.
    #[test]
    fn no_other_picture_stands_in_for_a_last_line_without_a_kept_one() {
        type Change = fn(&mut Ledger);
        let cases: [(&str, Change); 6] = [
            ("failing picture kept back", fail_after_a_listed_setup),
            ("withheld picture", |ledger| {
                ledger.steps[1].screenshot_withheld = Some(WithholdCause::RuntimeInput)
            }),
            ("no picture", |ledger| ledger.steps[1].screenshot = None),
            ("refused line", |ledger| {
                ledger.steps[1].outcome = "refused".into()
            }),
            ("missing file", |ledger| {
                ledger.steps[1].screenshot = Some("screenshots/gone.png".into())
            }),
            ("withheld video", |ledger| {
                ledger.video_publication = Some(VideoPublication::Unknown)
            }),
        ];
        for (name, change) in cases {
            let (dir, mut ledger) = fixture();
            change(&mut ledger);
            let mut runner = MockRunner::new();
            assert_eq!(
                end_on_last_picture(&mut runner, &dir, &ledger),
                None,
                "{name}"
            );
            assert!(runner.calls.is_empty(), "{name}: {:?}", runner.calls);
        }
    }

    // Source: a clip after a login never shows a screen from before the login ended, and it opens on the first screen
    // after it. The fixture's lines 7 and 8 start 6,500 and 8,500 ms after the rows' origin.
    #[test]
    fn the_first_picture_was_taken_wholly_after_the_login() {
        type Change = fn(&mut Ledger);
        let unchanged: Change = |_| {};
        for (name, login_ended, change, line) in [
            ("both after", 6_000, unchanged, Some(7)),
            ("line starts as the login ends", 6_500, unchanged, Some(7)),
            (
                "line under way as the login ends",
                6_501,
                unchanged,
                Some(8),
            ),
            ("both before", 8_501, unchanged, None),
            (
                "start unknown",
                6_000,
                |ledger| ledger.steps[0].timing = None,
                Some(8),
            ),
            (
                "only a failing picture that is kept back",
                6_501,
                fail_after_a_listed_setup,
                None,
            ),
            (
                "passing picture before one that is kept back",
                6_500,
                fail_after_a_listed_setup,
                Some(7),
            ),
            (
                "failing picture and nothing listed",
                6_501,
                |ledger| ledger.steps[1].outcome = "fail".into(),
                Some(8),
            ),
            (
                "missing file",
                6_000,
                |ledger| ledger.steps[0].screenshot = Some("screenshots/gone.png".into()),
                Some(8),
            ),
            (
                "withheld picture",
                6_000,
                |ledger| ledger.steps[0].screenshot_withheld = Some(WithholdCause::RuntimeInput),
                Some(8),
            ),
            (
                "login row",
                6_000,
                |ledger| ledger.steps[0].block = "login".into(),
                Some(8),
            ),
            (
                "withheld video",
                6_000,
                |ledger| ledger.video_publication = Some(VideoPublication::Unknown),
                None,
            ),
        ] {
            let (dir, mut ledger) = fixture();
            change(&mut ledger);
            let mut runner = MockRunner::new();
            if let Some(line) = line {
                runner.expect_run("video.mp4", CmdOutput::success("1206x2622\n"));
                let picture = if line == 7 {
                    "screenshots/a.png"
                } else {
                    "screenshots/b.png"
                };
                runner.expect_run(picture, CmdOutput::success(""));
                runner.expect_run("ffprobe", CmdOutput::success("1.0\n"));
            }
            assert_eq!(
                show_first_picture_after(
                    &mut runner,
                    &dir,
                    &ledger,
                    1_000_000,
                    1_000_000 + login_ended
                ),
                line.map(|line| (line, VideoStatus::Available)),
                "{name}"
            );
            assert_eq!(runner.remaining(), 0, "{name}");
            assert!(line.is_some() || runner.calls.is_empty(), "{name}");
        }
    }

    // A login row can follow the plan's rows in the ledger; its screen is not the walk's final one.
    #[test]
    fn a_row_outside_the_plan_is_not_the_last_line() {
        let (dir, mut ledger) = fixture();
        let mut login = ledger.steps[0].clone();
        login.block = "login".into();
        ledger.steps.push(login);
        let mut runner = MockRunner::new();
        runner.expect_run(
            "screenshots/b.png",
            CmdOutput::success("lavfi.signalstats.YMAX=5\n"),
        );
        assert_eq!(end_on_last_picture(&mut runner, &dir, &ledger), None);
        assert_eq!(runner.remaining(), 0);
    }

    #[test]
    fn a_picture_that_cannot_be_added_leaves_the_clip_and_says_so() {
        let (dir, ledger) = fixture();
        let clip = published_video_path(&dir);
        std::fs::write(&clip, "clip").unwrap();
        let mut runner = MockRunner::new();
        runner.expect_run("signalstats", CmdOutput::failed(1, "unreadable"));
        runner.expect_run("ffprobe", CmdOutput::success("1206x2622\n"));
        runner.expect_run("concat", CmdOutput::failed(1, "disk full"));
        assert_eq!(
            end_on_last_picture(&mut runner, &dir, &ledger).as_deref(),
            Some("the last recorded frame was not proven to show line 8's screen, and QaReN could not add that line's picture")
        );
        assert_eq!(std::fs::read_to_string(&clip).unwrap(), "clip");
        assert_eq!(runner.remaining(), 0);
    }
}
