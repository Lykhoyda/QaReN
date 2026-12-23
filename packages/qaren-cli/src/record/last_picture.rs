use super::continuity::{plan_screenshot, publishable, screenshot_path, video_dimensions};
use super::{encode_published, media_dir, published_video_path, VideoStatus};
use crate::core::Ledger;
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
        .filter(|row| plan_screenshot(row, ledger))?;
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
        "[0:v]setsar=1[clip];[1:v]scale={width}:{height}:force_original_aspect_ratio=decrease:out_color_matrix=bt709:out_range=tv,pad={width}:{height}:(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p[end];[clip][end]concat=n=2:v=1:a=0"
    );
    let closed = encode_published(
        runner,
        &out,
        &[
            "-i",
            &video.to_string_lossy(),
            "-loop",
            "1",
            "-framerate",
            "30",
            "-t",
            "1",
            "-i",
            &picture.to_string_lossy(),
        ],
        ["-filter_complex", &filter],
    ) == VideoStatus::Available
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

    // Source: the video of a passing run ends on the final step's own picture, and withheld pictures never
    // reach a published file. The fixture's line 7 keeps a picture in every case.
    #[test]
    fn no_other_picture_stands_in_for_a_last_line_without_a_kept_one() {
        type Change = fn(&mut Ledger);
        let cases: [(&str, Change); 5] = [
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
