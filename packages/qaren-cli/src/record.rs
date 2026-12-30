use crate::adapters::android;
use crate::commands::cleanup::{cleanup_process_group, Outcome};
use crate::exec::{CmdSpec, Runner, Spawned};
use crate::runrecord::{
    capture_pid_identity, probe_pid_identity, PidLiveness, RecorderKind, RecorderResource,
    RunRecord,
};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::time::Duration;

mod continuity;
mod last_picture;
pub use continuity::{detect_continuity, VideoStall};
pub use last_picture::{end_on_last_picture, show_first_picture_after};

const START_WAIT_MS: u64 = 10_000;
const IOS_START_ATTEMPTS: u32 = 2;
const STOP_WAIT_MS: u64 = 30_000;
const POLL_MS: u64 = 250;
pub const MAX_VIDEO_BYTES: u64 = 100 * 1024 * 1024;
const FFMPEG_SECONDS: u64 = 900;

// Closed recording/publication findings; legacy detail text is retained independently.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum VideoReason {
    NotRecorded,
    RecorderFailed,
    CopyFailed,
    FfmpegMissing,
    EncodeFailed,
    NoPlayableDuration,
    Cancelled,
    RuntimeInputWithheld,
    PrivateHistoryWithheld,
    RequestFixtureWithheld,
    Interrupted,
    WalkRefused,
    NoAdmittedFrame,
    NoWindow,
    NoFrameAfterLogin,
    TrimFailed,
    AndroidUnsupported,
    PublishedCopyMissing,
    Other,
}

impl VideoReason {
    fn from_detail(detail: &str) -> Self {
        match detail {
            "the calling process exited"
            | "received SIGTERM"
            | "received SIGINT"
            | "received SIGHUP" => Self::Cancelled,
            _ if detail.starts_with("received signal ") && detail[16..].parse::<i32>().is_ok() => {
                Self::Cancelled
            }
            "no capture was written" => Self::NotRecorded,
            "ffmpeg" => Self::FfmpegMissing,
            "encode failed" => Self::EncodeFailed,
            "ffprobe found no playable duration" => Self::NoPlayableDuration,
            "runtime inputs withhold recording" => Self::RuntimeInputWithheld,
            "inherited private history withholds recording" => Self::PrivateHistoryWithheld,
            "request fixtures withhold recording" => Self::RequestFixtureWithheld,
            "app continuity was interrupted after admission" => Self::Interrupted,
            "the walk was refused, and a refused walk gets no video" => Self::WalkRefused,
            "no admitted app frame was recorded" => Self::NoAdmittedFrame,
            "no positive publication window was recorded" => Self::NoWindow,
            "no frame was found between the login and the last line" => Self::NoFrameAfterLogin,
            "the admitted part of the recording could not be prepared" => Self::TrimFailed,
            "Android API <34 stops screen recording at 180 s" => Self::AndroidUnsupported,
            "published recording is unavailable" => Self::PublishedCopyMissing,
            "media directory"
            | "run record not persisted"
            | "recorder did not spawn"
            | "recorder identity was not persisted"
            | "could not clear recorder device file"
            | "the recorder did not stop cleanly"
            | "the recording was copied from the device, but the first attempt at its cleanup failed" => {
                Self::RecorderFailed
            }
            "the first attempt to copy the recording from the device failed" => Self::CopyFailed,
            _ if detail.starts_with("recording did not start ")
                || detail.starts_with("recorder did not start (stop: ")
                || detail.starts_with("recorder identity was not persisted (stop: ") =>
            {
                Self::RecorderFailed
            }
            _ => Self::Other,
        }
    }

    // Decided before the walk, so there is no recording that a crash or a privacy verdict could have ruled out.
    pub(crate) fn withheld_recording(self) -> bool {
        matches!(
            self,
            Self::RuntimeInputWithheld
                | Self::PrivateHistoryWithheld
                | Self::RequestFixtureWithheld
        )
    }

    // What a public body says for this reason; free-form recorder detail stays local.
    pub fn public_detail(self) -> &'static str {
        match self {
            Self::NotRecorded => "no capture was written",
            Self::RecorderFailed => "the recorder failed",
            Self::CopyFailed => "the first attempt to copy the recording from the device failed",
            Self::FfmpegMissing => "ffmpeg",
            Self::EncodeFailed => "encode failed",
            Self::NoPlayableDuration => "ffprobe found no playable duration",
            Self::Cancelled => "the run was cancelled",
            Self::RuntimeInputWithheld => "runtime inputs withhold recording",
            Self::PrivateHistoryWithheld => "inherited private history withholds recording",
            Self::RequestFixtureWithheld => "request fixtures withhold recording",
            Self::Interrupted => "app continuity was interrupted after admission",
            Self::WalkRefused => "the walk was refused, and a refused walk gets no video",
            Self::NoAdmittedFrame => "no admitted app frame was recorded",
            Self::NoWindow => "no positive publication window was recorded",
            Self::NoFrameAfterLogin => "no frame was found between the login and the last line",
            Self::TrimFailed => "the admitted part of the recording could not be prepared",
            Self::AndroidUnsupported => "Android API <34 stops screen recording at 180 s",
            Self::PublishedCopyMissing => "published recording is unavailable",
            Self::Other => "the recorder did not produce a publishable video",
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::NotRecorded => "not-recorded",
            Self::RecorderFailed => "recorder-failed",
            Self::CopyFailed => "copy-failed",
            Self::FfmpegMissing => "ffmpeg-missing",
            Self::EncodeFailed => "encode-failed",
            Self::NoPlayableDuration => "no-playable-duration",
            Self::Cancelled => "cancelled",
            Self::RuntimeInputWithheld => "runtime-input-withheld",
            Self::PrivateHistoryWithheld => "private-history-withheld",
            Self::RequestFixtureWithheld => "request-fixture-withheld",
            Self::Interrupted => "interrupted",
            Self::WalkRefused => "walk-refused",
            Self::NoAdmittedFrame => "no-admitted-frame",
            Self::NoWindow => "no-window",
            Self::NoFrameAfterLogin => "no-frame-after-login",
            Self::TrimFailed => "trim-failed",
            Self::AndroidUnsupported => "android-unsupported",
            Self::PublishedCopyMissing => "published-copy-missing",
            Self::Other => "other",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum VideoStatus {
    Available,
    Unavailable { code: VideoReason, detail: String },
    TooLarge,
}

impl VideoStatus {
    pub fn unavailable(detail: String) -> Self {
        Self::Unavailable {
            code: VideoReason::from_detail(&detail),
            detail,
        }
    }

    pub fn reason(&self) -> Option<VideoReason> {
        match self {
            Self::Unavailable { code, .. } => Some(*code),
            Self::Available | Self::TooLarge => None,
        }
    }
}

impl std::fmt::Display for VideoStatus {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            VideoStatus::Available => f.write_str("available"),
            VideoStatus::Unavailable { detail: reason, .. } => write!(f, "unavailable({reason})"),
            VideoStatus::TooLarge => f.write_str("too-large"),
        }
    }
}

impl std::str::FromStr for VideoStatus {
    type Err = String;
    fn from_str(s: &str) -> Result<Self, String> {
        match s {
            "available" => Ok(VideoStatus::Available),
            "too-large" => Ok(VideoStatus::TooLarge),
            other => other
                .strip_prefix("unavailable(")
                .and_then(|r| r.strip_suffix(')'))
                .map(|r| VideoStatus::unavailable(r.to_string()))
                .ok_or_else(|| format!("unknown video status {other}")),
        }
    }
}

impl Serialize for VideoStatus {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str(&self.to_string())
    }
}

impl<'de> Deserialize<'de> for VideoStatus {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        String::deserialize(d)?
            .parse()
            .map_err(serde::de::Error::custom)
    }
}

// Reached only with --record or where it changes nothing, so no step may advise passing it.
pub fn video_next_step(status: &VideoStatus) -> Option<&'static str> {
    match status {
        VideoStatus::Available => None,
        VideoStatus::TooLarge => {
            Some("shorten or split the plan; an encoded video file may not exceed 100 MB")
        }
        VideoStatus::Unavailable { detail: reason, .. } if reason == "ffmpeg" || reason.starts_with("ffprobe") => {
            Some("install ffmpeg and ffprobe, then run the check again; the raw capture is kept in media/")
        }
        VideoStatus::Unavailable { detail: reason, .. } if reason == "runtime inputs withhold recording" => {
            Some("Recording a run with runtime inputs requires non-strict rules, a TEST-PII-only inventory, and private output mode off. A standard run uses non-strict rules with no video key or with video: non-strict. Keep real secrets classified as SECRET.")
        }
        VideoStatus::Unavailable { detail: reason, .. } if reason == "inherited private history withholds recording" => {
            Some("A check continuing from a run that typed or saw private text records no video. Record the journey in one check, without --continue-from.")
        }
        VideoStatus::Unavailable { code: VideoReason::RequestFixtureWithheld, .. } => {
            Some("Use a separate run without request fixtures for visual evidence.")
        }
        VideoStatus::Unavailable { detail: reason, .. } if reason.starts_with("Android API <34") => {
            Some("use an emulator with API 34 or later to record")
        }
        VideoStatus::Unavailable { code: VideoReason::NoFrameAfterLogin, .. } => {
            Some("the recorder writes a frame only when the screen changes, so add a step after the login that changes the screen, such as a tap or a scroll, then run the check again")
        }
        VideoStatus::Unavailable { code: VideoReason::WalkRefused, .. } => None,
        VideoStatus::Unavailable { code: VideoReason::Cancelled, .. } => Some("run the check again"),
        VideoStatus::Unavailable { .. } => Some("run the check again; the run's verdict is not affected"),
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum VideoPublication {
    Eligible,
    WithheldFill,
    WithheldPrivacy,
    #[default]
    #[serde(other)]
    Unknown,
}

impl VideoPublication {
    pub fn withholding_reason(&self) -> Option<&'static str> {
        match self {
            Self::Eligible => None,
            Self::WithheldFill => {
                Some("the plan has a fill or type step, or a login replay typed into a field")
            }
            Self::WithheldPrivacy => Some("screenshot privacy disallowed capture during the walk"),
            Self::Unknown => Some("video publication eligibility is missing or unknown"),
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum VideoPolicy {
    Strict,
    NonStrict,
    // The config has no `video` key: dev mode, so non-strict rules apply.
    DefaultNonStrict,
    // Recorded by versions before the dev-mode default, whose runs used strict rules; new standard CLI runs do not record this word.
    #[default]
    Undeclared,
    #[serde(other)]
    Unknown,
}

impl VideoPolicy {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Strict => "strict",
            Self::NonStrict => "non-strict",
            Self::DefaultNonStrict => "default-non-strict",
            Self::Undeclared => "undeclared",
            Self::Unknown => "unknown",
        }
    }

    // The rules a run follows: the dev-mode default follows non-strict; a legacy undeclared record, strict.
    pub fn rules(self) -> Self {
        match self {
            Self::DefaultNonStrict => Self::NonStrict,
            Self::Undeclared => Self::Strict,
            other => other,
        }
    }

    pub fn publication(
        self,
        strict: &VideoPublication,
        non_strict: Option<&NonStrictPublication>,
    ) -> VideoPublication {
        if self == Self::Unknown || *strict == VideoPublication::Unknown {
            return VideoPublication::Unknown;
        }
        if self.rules() != Self::NonStrict {
            return strict.clone();
        }
        match non_strict {
            Some(NonStrictPublication::Eligible) => VideoPublication::Eligible,
            Some(NonStrictPublication::WithheldSecret) => VideoPublication::WithheldPrivacy,
            None => VideoPublication::Unknown,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum NonStrictPublication {
    Eligible,
    WithheldSecret,
}

fn media_dir(run_dir: &Path) -> PathBuf {
    run_dir.join("media")
}

pub(crate) fn raw_capture(media: &Path) -> PathBuf {
    let mp4 = media.join("raw.mp4");
    if mp4.exists() {
        mp4
    } else {
        media.join("raw.mov")
    }
}

/// Where the recording is when its run ended before the video was finalized.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RawCapture {
    InMedia,
    OnDevice,
    NotWritten,
}

/// Settled only once the recorder was stopped, or its stop was given up. A failed pull can leave part of a file in
/// media/, so an Android recording counts as there only after the pull is proven complete.
pub fn locate_raw_capture(record: &RunRecord, run_dir: &Path) -> RawCapture {
    let unpulled = record.resources.recorder.as_ref().is_some_and(|recorder| {
        recorder.kind == RecorderKind::AndroidEmulator && recorder.pulled_sha256.is_none()
    });
    if unpulled {
        RawCapture::OnDevice
    } else if size_of(&raw_capture(&media_dir(run_dir))) > 0 {
        RawCapture::InMedia
    } else {
        RawCapture::NotWritten
    }
}

pub fn video_path(run_dir: &Path) -> PathBuf {
    media_dir(run_dir).join("video.mp4")
}

// Only this trimmed copy is uploaded; video.mp4 retains the complete local recording.
pub fn published_video_path(run_dir: &Path) -> PathBuf {
    media_dir(run_dir).join("video-published.mp4")
}

fn segment_log(run_dir: &Path) -> PathBuf {
    run_dir.join("logs").join("recorder.log")
}

// One marker per attempt, so a late line from a stopped attempt cannot start the next one.
fn recording_started_marker(run_dir: &Path, attempt: u32) -> PathBuf {
    run_dir
        .join("logs")
        .join(format!("recorder-{attempt}.started"))
}

enum NotStarted {
    Exited,
    Silent,
}

impl NotStarted {
    fn describe(&self) -> String {
        match self {
            Self::Exited => "the recorder exited before it reported recording".into(),
            Self::Silent => format!(
                "the recorder did not report recording within {}s",
                START_WAIT_MS / 1000
            ),
        }
    }
}

enum IosStart {
    Failed(VideoStatus),
    NotStarted(NotStarted, Outcome),
}

fn now_ms(runner: &dyn Runner) -> u64 {
    runner.monotonic_ms()
}

fn record_spec(udid: &str, raw: &Path) -> CmdSpec {
    CmdSpec::new(
        "simctl-record-video",
        "xcrun",
        &[
            "simctl",
            "io",
            udid,
            "recordVideo",
            "--codec",
            "h264",
            "--force",
            &raw.to_string_lossy(),
        ],
        0,
    )
}

pub enum RecordTarget<'a> {
    Ios(&'a str),
    Android {
        adb: &'a Path,
        port: u16,
        serial: &'a str,
    },
}

// ⑧: saved before the recorder runs; any failure leaves the run going without video.
// Ok is the wall-clock ms read before the attempt whose capture is kept, so a trim offset measured from it can
// only land later than the true admission frame. A retry replaces raw.mov, so the first attempt's origin
// would seek past the walk's start by however long that attempt took.
pub fn start(
    runner: &mut dyn Runner,
    record: &mut RunRecord,
    runs_root: &Path,
    target: RecordTarget<'_>,
) -> Result<u64, VideoStatus> {
    let udid = match target {
        RecordTarget::Ios(udid) => udid,
        RecordTarget::Android { adb, port, serial } => {
            let from = runner.now_epoch_ms();
            return start_android(runner, record, runs_root, adb, port, serial).map(|()| from);
        }
    };
    let mut attempt = 1;
    loop {
        let from = runner.now_epoch_ms();
        let (cause, outcome) = match start_ios(runner, record, runs_root, udid, attempt) {
            Ok(()) => return Ok(from),
            Err(IosStart::Failed(status)) => return Err(status),
            Err(IosStart::NotStarted(cause, outcome)) => (cause, outcome),
        };
        // A retry needs the first recorder proven gone; one still held stays for teardown.
        if attempt < IOS_START_ATTEMPTS && outcome.clean() {
            record.push_history(
                crate::timefmt::iso8601_utc(runner.now_epoch_ms()),
                &format!(
                    "iOS recorder start {attempt}: {}; starting it once more",
                    cause.describe()
                ),
            );
            let _ = record.save(runs_root);
            attempt += 1;
            continue;
        }
        let plural = if attempt == 1 { "" } else { "s" };
        return Err(VideoStatus::unavailable(format!(
            "recording did not start after {attempt} attempt{plural}: {} (stop: {})",
            cause.describe(),
            outcome.render()
        )));
    }
}

// The recorder runs only once run.json names it: a qaren killed earlier leaves none, and one killed later leaves one
// that cleanup can end. A recorder that never ran has no media, so a failure here only ends its group.
fn start_recorded(
    runner: &mut dyn Runner,
    record: &mut RunRecord,
    runs_root: &Path,
    spec: CmdSpec,
    kind: RecorderKind,
    device: &str,
    output: PathBuf,
) -> Result<i32, VideoStatus> {
    let log = segment_log(&RunRecord::run_dir(runs_root, &record.run_id));
    let Ok(Spawned { pid, pgid }) = runner.spawn_group(&spec.held(), &log) else {
        return Err(VideoStatus::unavailable("recorder did not spawn".into()));
    };
    let birth = capture_pid_identity(runner, pid);
    record.resources.recorder = Some(RecorderResource {
        pid: Some(pid),
        birth: birth.clone(),
        pulled_sha256: None,
        kind,
        device: device.into(),
        output,
    });
    if birth.is_some() && record.save(runs_root).is_ok() && runner.start_held(pid).is_ok() {
        return Ok(pid);
    }
    if cleanup_process_group(runner, birth.as_ref(), pgid, None).clean() {
        record.resources.recorder = None;
    }
    let _ = record.save(runs_root);
    Err(VideoStatus::unavailable(
        "recorder identity was not persisted".into(),
    ))
}

fn start_ios(
    runner: &mut dyn Runner,
    record: &mut RunRecord,
    runs_root: &Path,
    udid: &str,
    attempt: u32,
) -> Result<(), IosStart> {
    if let Some(reason) = runner.cancellation() {
        return Err(IosStart::Failed(VideoStatus::Unavailable {
            code: VideoReason::Cancelled,
            detail: reason,
        }));
    }
    let run_dir = RunRecord::run_dir(runs_root, &record.run_id);
    let unavailable = |why: &str| IosStart::Failed(VideoStatus::unavailable(why.to_string()));
    std::fs::create_dir_all(media_dir(&run_dir)).map_err(|_| unavailable("media directory"))?;
    let raw = media_dir(&run_dir).join("raw.mov");
    // An earlier attempt's capture holds only pre-walk frames.
    let _ = std::fs::remove_file(&raw);
    let marker = recording_started_marker(&run_dir, attempt);
    let _ = std::fs::remove_file(&marker);
    let spec = record_spec(udid, &raw).recording_started_marker(&marker);
    let kind = RecorderKind::IosSimulator;
    let pid = start_recorded(runner, record, runs_root, spec, kind, udid, raw)
        .map_err(IosStart::Failed)?;
    let deadline = now_ms(runner) + START_WAIT_MS;
    let cause = loop {
        if let Some(reason) = runner.cancellation() {
            stop(runner, record, runs_root);
            return Err(IosStart::Failed(VideoStatus::Unavailable {
                code: VideoReason::Cancelled,
                detail: reason,
            }));
        }
        // The drain's marker, never the log: a run with runtime inputs withholds the log's lines.
        if marker.is_file() {
            return Ok(());
        }
        if runner.child_exited(pid) {
            break NotStarted::Exited;
        }
        if now_ms(runner) >= deadline {
            break NotStarted::Silent;
        }
        runner.sleep(Duration::from_millis(POLL_MS));
    };
    let outcome = stop(runner, record, runs_root);
    Err(IosStart::NotStarted(cause, outcome))
}

fn start_android(
    runner: &mut dyn Runner,
    record: &mut RunRecord,
    runs_root: &Path,
    adb: &Path,
    port: u16,
    serial: &str,
) -> Result<(), VideoStatus> {
    let unavailable = |why: &str| VideoStatus::unavailable(why.to_string());
    if let Some(reason) = runner.cancellation() {
        return Err(VideoStatus::Unavailable {
            code: VideoReason::Cancelled,
            detail: reason,
        });
    }
    let run_dir = RunRecord::run_dir(runs_root, &record.run_id);
    std::fs::create_dir_all(media_dir(&run_dir)).map_err(|_| unavailable("media directory"))?;
    let output = PathBuf::from(format!("/data/local/tmp/qaren-{}.mp4", record.run_id));
    if !runner
        .run(&android::rm_spec(adb, port, serial, &output))
        .ok()
    {
        return Err(unavailable("could not clear recorder device file"));
    }
    let spec = android::screenrecord_spec(adb, port, serial, &output);
    let kind = RecorderKind::AndroidEmulator;
    start_recorded(
        runner,
        record,
        runs_root,
        spec,
        kind,
        serial,
        output.clone(),
    )?;
    let deadline = now_ms(runner) + START_WAIT_MS;
    loop {
        if let Some(reason) = runner.cancellation() {
            stop(runner, record, runs_root);
            return Err(VideoStatus::Unavailable {
                code: VideoReason::Cancelled,
                detail: reason,
            });
        }
        if runner
            .run(&android::device_pgrep_spec(adb, port, serial, &output))
            .ok()
        {
            return Ok(());
        }
        if now_ms(runner) >= deadline {
            break;
        }
        runner.sleep(Duration::from_millis(POLL_MS));
    }
    let outcome = stop(runner, record, runs_root);
    Err(unavailable(&format!(
        "recorder did not start (stop: {})",
        outcome.render()
    )))
}

// The step that an unclean stop did not get past.
enum StopStep {
    EndRecorder,
    CopyRecording,
    RetireRecorder,
}

fn stop_android(
    runner: &mut dyn Runner,
    record: &mut RunRecord,
    runs_root: &Path,
    recorder: &RecorderResource,
    step: &mut StopStep,
) -> Outcome {
    if let Err(reason) = record.require_android_cleanup_ownership() {
        return Outcome::Refused(reason.into());
    }
    let Some((adb, serial, port)) = record.resources.adb_endpoint() else {
        return Outcome::Unresolved("recorder adb endpoint is missing".into());
    };
    if serial != recorder.device {
        return Outcome::Unresolved("recorder device differs from the run's adb endpoint".into());
    }
    if let Err(reason) = android::borrowed_server_compatible(runner, &adb, port) {
        return Outcome::Unresolved(reason);
    }
    let interrupted = runner.run(&android::device_pkill_spec(
        &adb,
        port,
        &serial,
        "INT",
        &recorder.output,
    ));
    if interrupted.timed_out || !matches!(interrupted.exit_code, Some(0 | 1)) {
        return Outcome::Unresolved("recorder INT failed".into());
    }
    let gone = match wait_android_gone(runner, &adb, port, &serial, &recorder.output) {
        Ok(gone) => gone,
        Err(reason) => return Outcome::Unresolved(reason),
    };
    if !gone {
        record.push_history(crate::timefmt::iso8601_utc(runner.now_epoch_ms()), "Android recorder exceeded INT stop budget; KILL fallback required (media finalized abnormally)");
        if record.save(runs_root).is_err() {
            return Outcome::Unresolved("recorder KILL fallback was not persisted".into());
        }
        let killed = runner.run(&android::device_pkill_spec(
            &adb,
            port,
            &serial,
            "KILL",
            &recorder.output,
        ));
        if killed.timed_out || !matches!(killed.exit_code, Some(0 | 1)) {
            return Outcome::Unresolved("recorder KILL failed".into());
        }
        match wait_android_gone(runner, &adb, port, &serial, &recorder.output) {
            Ok(true) => {}
            Ok(false) => return Outcome::Unresolved("device recorder remains after KILL".into()),
            Err(reason) => return Outcome::Unresolved(reason),
        }
    }
    if let Some(pid) = recorder.pid {
        let outcome = cleanup_process_group(runner, recorder.birth.as_ref(), pid, None);
        if !outcome.clean() {
            return outcome;
        }
    }
    *step = StopStep::CopyRecording;
    let raw = media_dir(&RunRecord::run_dir(runs_root, &record.run_id)).join("raw.mp4");
    if std::fs::create_dir_all(raw.parent().unwrap()).is_err() {
        return Outcome::Unresolved("recorder media directory unavailable".into());
    }
    let pulled = recorder
        .pulled_sha256
        .as_ref()
        .is_some_and(|expected| capture_sha256(&raw).is_ok_and(|actual| actual == *expected));
    if pulled {
        *step = StopStep::RetireRecorder;
    } else {
        if runner
            .run(&android::pull_spec(
                &adb,
                port,
                &serial,
                &recorder.output,
                &raw,
            ))
            .ok()
        {
            let Ok(digest) = capture_sha256(&raw) else {
                return Outcome::Unresolved(
                    "pulled recorder media is unreadable; media kept on device".into(),
                );
            };
            *step = StopStep::RetireRecorder;
            record.resources.recorder.as_mut().unwrap().pulled_sha256 = Some(digest);
            if record.save(runs_root).is_err() {
                record.resources.recorder = Some(recorder.clone());
                return Outcome::Unresolved(
                    "recorder pull evidence was not persisted; media kept on device".into(),
                );
            }
        } else {
            // The record names a recorder before it runs: one that never ran left no file to pull.
            let probe = runner.run(&android::device_absent_spec(
                &adb,
                port,
                &serial,
                &recorder.output,
            ));
            if !probe.ok() || probe.stdout.trim() != "absent" {
                return Outcome::Unresolved(format!(
                    "pull failed; media kept on device at {}",
                    recorder.output.display()
                ));
            }
        }
    }
    if !runner
        .run(&android::rm_spec(&adb, port, &serial, &recorder.output))
        .ok()
    {
        return Outcome::Unresolved(format!(
            "device rm failed; media kept on device at {}",
            recorder.output.display()
        ));
    }
    let resource = record.resources.recorder.take();
    if record.save(runs_root).is_err() {
        record.resources.recorder = resource;
        return Outcome::Unresolved("recorder retirement was not persisted".into());
    }
    Outcome::Removed
}

// Stream unbounded recordings rather than loading the entire video into memory.
fn capture_sha256(raw: &Path) -> std::io::Result<String> {
    use sha2::{Digest, Sha256};
    use std::io::Read;
    let mut file = std::fs::File::open(raw)?;
    let mut digest = Sha256::new();
    let mut buffer = [0u8; 64 * 1024];
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        digest.update(&buffer[..read]);
    }
    file.sync_all()?;
    Ok(format!("{:x}", digest.finalize()))
}

fn wait_android_gone(
    runner: &mut dyn Runner,
    adb: &Path,
    port: u16,
    serial: &str,
    output: &Path,
) -> Result<bool, String> {
    let deadline = now_ms(runner) + STOP_WAIT_MS;
    loop {
        let probe = runner.run(&android::device_pgrep_spec(adb, port, serial, output));
        match (probe.timed_out, probe.exit_code) {
            (false, Some(1)) => return Ok(true),
            (false, Some(0)) => {}
            _ => return Err("recorder stop pgrep failed; device state unknown".into()),
        }
        if now_ms(runner) >= deadline {
            return Ok(false);
        }
        runner.sleep(Duration::from_millis(POLL_MS));
    }
}

fn wait_gone(runner: &mut dyn Runner, birth: &crate::runrecord::PidIdentity, budget_ms: u64) {
    let deadline = now_ms(runner) + budget_ms;
    loop {
        if matches!(
            probe_pid_identity(runner, birth),
            PidLiveness::Dead | PidLiveness::AliveForeign
        ) {
            return;
        }
        if now_ms(runner) >= deadline {
            return;
        }
        runner.sleep(Duration::from_millis(POLL_MS));
    }
}

pub fn stop(runner: &mut dyn Runner, record: &mut RunRecord, runs_root: &Path) -> Outcome {
    stop_after_walk(runner, record, runs_root).0
}

/// Also says why the recording gives no video, when the stop was not clean. The teardown asks once more and can then
/// succeed, so the reason names the first attempt.
pub fn stop_after_walk(
    runner: &mut dyn Runner,
    record: &mut RunRecord,
    runs_root: &Path,
) -> (Outcome, Option<VideoStatus>) {
    let mut step = StopStep::EndRecorder;
    let outcome = stop_recorder(runner, record, runs_root, &mut step);
    let why = match step {
        StopStep::EndRecorder => "the recorder did not stop cleanly",
        StopStep::CopyRecording => "the first attempt to copy the recording from the device failed",
        StopStep::RetireRecorder => {
            "the recording was copied from the device, but the first attempt at its cleanup failed"
        }
    };
    let video = (!outcome.clean()).then(|| VideoStatus::unavailable(why.into()));
    (outcome, video)
}

// ⑫: SIGINT so the container is finalized; the group is killed only if it will not exit.
fn stop_recorder(
    runner: &mut dyn Runner,
    record: &mut RunRecord,
    runs_root: &Path,
    step: &mut StopStep,
) -> Outcome {
    let mut cleanup_runner = crate::exec::CleanupRunner(runner);
    let runner: &mut dyn Runner = &mut cleanup_runner;
    let Some(recorder) = record.resources.recorder.clone() else {
        return Outcome::Absent;
    };
    if recorder.kind == RecorderKind::AndroidEmulator {
        return stop_android(runner, record, runs_root, &recorder, step);
    }
    let Some(pid) = recorder.pid else {
        return Outcome::Unresolved("recorder spawn identity is unproven".into());
    };
    if recorder.birth.as_ref().is_some_and(|birth| {
        birth.pid == pid && probe_pid_identity(runner, birth) == PidLiveness::AliveMatching
    }) {
        runner.run(&CmdSpec::new(
            "recorder-interrupt",
            "/bin/kill",
            &["-INT", &pid.to_string()],
            10,
        ));
    }
    if let Some(birth) = recorder.birth.as_ref() {
        wait_gone(runner, birth, STOP_WAIT_MS);
    }
    let outcome = match cleanup_process_group(runner, recorder.birth.as_ref(), pid, None) {
        Outcome::Absent => Outcome::Removed,
        other => other,
    };
    if outcome.clean() {
        record.resources.recorder = None;
        let _ = record.save(runs_root);
    }
    outcome
}

// The fps filter builds the 30 fps output from presentation times; "-r 30" held simulator frames for seconds.
const CONSTANT_RATE: &str = "fps=30";
// A raw capture can store its last frame with a display time shorter than one output slot. Rounding to the
// nearest slot can then give that frame's start and end the same slot, which drops the last screen change;
// a start rounded down and an end rounded up always leave it one slot.
const RAW_RATE: &str = "fps=30:round=down:eof_action=pass";
const SLOTS_PER_SECOND: u64 = 30;
const FRAME_MS: u64 = 34;
/// A clip after a login replay, or after a listed text from before the plan, is held to this length: a window
/// shorter than one output slot holds no frame.
pub const SHORTEST_LOGIN_CLIP_MS: u64 = 1_000;

fn ffmpeg_encode(
    runner: &mut dyn Runner,
    input: &[&str],
    out: &Path,
    bitrate: Option<u64>,
    filter: [&str; 2],
) -> bool {
    let mut args: Vec<String> = vec!["-y".into(), "-v".into(), "error".into()];
    args.extend(input.iter().map(|a| a.to_string()));
    args.extend(
        [
            "-c:v",
            "libx264",
            filter[0],
            filter[1],
            "-pix_fmt",
            "yuv420p",
            "-movflags",
            "+faststart",
            "-an",
        ]
        .map(String::from),
    );
    if let Some(bps) = bitrate {
        args.extend(["-b:v".to_string(), bps.to_string()]);
    }
    args.push(out.to_string_lossy().into_owned());
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    runner
        .run(&CmdSpec::new(
            "ffmpeg-encode",
            "ffmpeg",
            &args,
            FFMPEG_SECONDS,
        ))
        .ok()
}

fn probe_duration_ms(runner: &mut dyn Runner, video: &Path) -> Option<u64> {
    let output = runner.run(&CmdSpec::new(
        "ffprobe-duration",
        "ffprobe",
        &[
            "-v",
            "error",
            "-show_entries",
            "format=duration",
            "-of",
            "default=noprint_wrappers=1:nokey=1",
            &video.to_string_lossy(),
        ],
        60,
    ));
    let seconds: f64 = output.ok().then(|| output.stdout.trim().parse().ok())??;
    (seconds > 0.0).then_some((seconds * 1000.0) as u64)
}

fn size_of(path: &Path) -> u64 {
    std::fs::metadata(path).map(|m| m.len()).unwrap_or(0)
}

pub fn finalize(runner: &mut dyn Runner, run_dir: &Path) -> VideoStatus {
    let unavailable = |why: &str| VideoStatus::unavailable(why.to_string());
    if !runner
        .run(&CmdSpec::new("which", "which", &["ffmpeg"], 10))
        .ok()
    {
        return unavailable("ffmpeg");
    }
    let media = media_dir(run_dir);
    let video = video_path(run_dir);
    let raw = raw_capture(&media);
    if size_of(&raw) == 0 {
        return unavailable("no capture was written");
    }
    // simctl writes decode times seconds before the presentation times and sometimes repeats a
    // presentation time; the decoder then stamps later frames with decode times, moving them
    // seconds earlier than recorded and every recording-offset trim onto the wrong moment.
    let input = [
        "-fflags".to_string(),
        "+igndts".to_string(),
        "-i".to_string(),
        raw.to_string_lossy().into_owned(),
    ];
    let input: Vec<&str> = input.iter().map(String::as_str).collect();
    if !ffmpeg_encode(runner, &input, &video, None, ["-vf", RAW_RATE]) {
        return unavailable("encode failed");
    }
    let Some(duration_ms) = probe_duration_ms(runner, &video) else {
        return unavailable("ffprobe found no playable duration");
    };
    if size_of(&video) <= MAX_VIDEO_BYTES {
        return VideoStatus::Available;
    }
    // One re-encode sized to fit, with headroom for the container.
    let bitrate = MAX_VIDEO_BYTES * 8 * 9 / 10 * 1000 / duration_ms.max(1);
    let smaller = media.join("video-small.mp4");
    let source = video.to_string_lossy().into_owned();
    if ffmpeg_encode(
        runner,
        &["-i", &source],
        &smaller,
        Some(bitrate),
        ["-vf", CONSTANT_RATE],
    ) && probe_duration_ms(runner, &smaller).is_some()
        && size_of(&smaller) <= MAX_VIDEO_BYTES
        && std::fs::rename(&smaller, &video).is_ok()
    {
        return VideoStatus::Available;
    }
    let _ = std::fs::remove_file(&smaller);
    VideoStatus::TooLarge
}

// No frame before admission (launcher, server picker, relaunch) or after the last row (runner teardown) may
// reach the uploaded copy; the one exception for admission is the frame hold_last_frame shows.
// The recorder writes a frame only when the screen changes, so a recording that ends inside the window
// is held on its last frame to the last row.
pub fn publication_copy(
    runner: &mut dyn Runner,
    run_dir: &Path,
    start_offset_ms: Option<u64>,
    end_offset_ms: Option<u64>,
    publication_interrupted: bool,
) -> VideoStatus {
    let out = published_video_path(run_dir);
    let _ = std::fs::remove_file(&out);
    if publication_interrupted {
        return VideoStatus::unavailable("app continuity was interrupted after admission".into());
    }
    let Some(offset) = start_offset_ms else {
        return VideoStatus::unavailable("no admitted app frame was recorded".into());
    };
    let Some(duration) = end_offset_ms
        .and_then(|end| end.checked_sub(offset))
        .filter(|duration| *duration > 0)
    else {
        return VideoStatus::unavailable("no positive publication window was recorded".into());
    };
    let source = video_path(run_dir).to_string_lossy().into_owned();
    let input = [
        "-ss",
        &seconds(offset),
        "-i",
        &source,
        "-t",
        &seconds(duration),
    ];
    encode_published(runner, &out, &input, ["-vf", &held_for(duration)])
}

fn seconds(ms: u64) -> String {
    format!("{}.{:03}", ms / 1000, ms % 1000)
}

fn held_for(ms: u64) -> String {
    format!(
        "tpad=stop_mode=clone:stop_duration={},{CONSTANT_RATE}",
        seconds(ms)
    )
}

fn encode_published(
    runner: &mut dyn Runner,
    out: &Path,
    input: &[&str],
    filter: [&str; 2],
) -> VideoStatus {
    if !ffmpeg_encode(runner, input, out, None, filter) || probe_duration_ms(runner, out).is_none()
    {
        let _ = std::fs::remove_file(out);
        return VideoStatus::unavailable(
            "the admitted part of the recording could not be prepared".into(),
        );
    }
    if size_of(out) > MAX_VIDEO_BYTES {
        let _ = std::fs::remove_file(out);
        return VideoStatus::TooLarge;
    }
    VideoStatus::Available
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FirstFrame {
    At(u64),
    NotRecorded,
    Unreadable,
}

// When the first frame inside the range was recorded, both measured from the recording's start. Ask the raw
// capture: the encoded copy repeats a frame until the next one, so a login frame reaches past the login's end
// there whenever the recorder paused or stored a long display time for its last frame. ffmpeg starts the encoded
// copy's clock at the file's own start time, and an edit list can hide a packet ("D"), which the copy never shows.
pub fn first_frame_between(
    runner: &mut dyn Runner,
    run_dir: &Path,
    from_ms: u64,
    end_ms: u64,
) -> FirstFrame {
    let Some(times) = frame_times(runner, run_dir) else {
        return FirstFrame::Unreadable;
    };
    times
        .into_iter()
        .filter(|at| (from_ms..end_ms).contains(at))
        .min()
        .map_or(FirstFrame::NotRecorded, FirstFrame::At)
}

fn frame_times(runner: &mut dyn Runner, run_dir: &Path) -> Option<Vec<u64>> {
    let output = runner.run(&CmdSpec::new(
        "ffprobe-frames",
        "ffprobe",
        &[
            "-v",
            "error",
            "-fflags",
            "+igndts",
            "-select_streams",
            "v:0",
            "-show_entries",
            "packet=pts_time,flags:format=start_time",
            "-of",
            "csv",
            &raw_capture(&media_dir(run_dir)).to_string_lossy(),
        ],
        60,
    ));
    let mut start = None;
    let mut times: Vec<f64> = Vec::new();
    for line in output.ok().then_some(output.stdout.as_str())?.lines() {
        let mut fields = line.trim().split(',');
        match (fields.next(), fields.next(), fields.next()) {
            (Some("packet"), Some(_), Some(flags)) if flags.contains('D') => {}
            (Some("packet"), Some(time), _) => times.push(time.parse().ok()?),
            (Some("format"), Some(time), _) => start = time.parse::<f64>().ok(),
            _ => {}
        }
    }
    let start = start?;
    Some(
        times
            .into_iter()
            .map(|time| ((time - start) * 1000.0) as u64)
            .collect(),
    )
}

// Where the recording ended, when a screen that stayed still ended it before the published window starts;
// a cut there holds no frame, and neither does one inside the last frame's own time.
pub fn recording_ended_before(
    runner: &mut dyn Runner,
    run_dir: &Path,
    start_offset_ms: u64,
) -> Option<u64> {
    probe_duration_ms(runner, &video_path(run_dir))
        .filter(|recorded| *recorded <= start_offset_ms + FRAME_MS)
}

// Shows the last recorded frame for the whole window. That frame can predate admission, so call it only
// after recording_ended_before, and after a login replay, or a listed text from before the plan, only when
// first_frame_between found a later frame.
pub fn hold_last_frame(
    runner: &mut dyn Runner,
    run_dir: &Path,
    start_offset_ms: u64,
    end_offset_ms: u64,
) -> VideoStatus {
    encode_published(
        runner,
        &published_video_path(run_dir),
        &[
            "-i",
            &video_path(run_dir).to_string_lossy(),
            "-ss",
            &seconds(start_offset_ms),
            "-t",
            &seconds(end_offset_ms.saturating_sub(start_offset_ms)),
        ],
        ["-vf", &held_for(end_offset_ms)],
    )
}

// Cuts a window shorter than SHORTEST_LOGIN_CLIP_MS and holds its last frame until the clip is that long. RAW_RATE
// puts a frame in the output slot that holds its own time, and a slot shows the last frame recorded before the slot
// ends. The cut therefore starts at the start's own slot, taken from the end of its millisecond so that it is never
// the slot before, which can still show what must not be seen. It ends with the last slot that is over by the last line,
// and always keeps its first slot.
pub fn shortest_login_clip(
    runner: &mut dyn Runner,
    run_dir: &Path,
    start_offset_ms: u64,
    end_offset_ms: u64,
) -> VideoStatus {
    let slot = |ms: u64| ms * SLOTS_PER_SECOND / 1000;
    let time = |slot: u64| seconds(slot * 1000 / SLOTS_PER_SECOND);
    let first = slot(start_offset_ms + 1);
    let end = time(slot(end_offset_ms).max(first + 1));
    encode_published(
        runner,
        &published_video_path(run_dir),
        &[
            "-i",
            &video_path(run_dir).to_string_lossy(),
            "-t",
            &seconds(SHORTEST_LOGIN_CLIP_MS),
        ],
        [
            "-vf",
            &format!(
                "tpad=stop_mode=clone:stop_duration={end},trim=start={}:end={end},setpts=PTS-STARTPTS,{}",
                time(first),
                held_for(SHORTEST_LOGIN_CLIP_MS),
            ),
        ],
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::exec::{CmdOutput, MockRunner, Spawned};

    pub(super) fn temp_run_dir() -> crate::test_tmp::TestDir {
        let dir = crate::test_tmp::TestDir::new("qaren-record");
        std::fs::create_dir_all(media_dir(&dir)).unwrap();
        dir
    }

    fn write_raw(run_dir: &Path, bytes: usize) {
        std::fs::write(media_dir(run_dir).join("raw.mov"), vec![0u8; bytes]).unwrap();
    }

    #[test]
    fn unavailable_details_keep_the_legacy_wire_form_and_closed_reason() {
        for (detail, code) in [
            ("no capture was written", VideoReason::NotRecorded),
            ("recorder did not spawn", VideoReason::RecorderFailed),
            (
                "recording did not start within 10s (stop: clean)",
                VideoReason::RecorderFailed,
            ),
            (
                "recording did not start after 2 attempts: the recorder exited before it reported recording (stop: removed)",
                VideoReason::RecorderFailed,
            ),
            (
                "the recorder did not stop cleanly",
                VideoReason::RecorderFailed,
            ),
            (
                "the recording was copied from the device, but the first attempt at its cleanup failed",
                VideoReason::RecorderFailed,
            ),
            (
                "the first attempt to copy the recording from the device failed",
                VideoReason::CopyFailed,
            ),
            ("ffmpeg", VideoReason::FfmpegMissing),
            ("encode failed", VideoReason::EncodeFailed),
            (
                "ffprobe found no playable duration",
                VideoReason::NoPlayableDuration,
            ),
            ("received SIGTERM", VideoReason::Cancelled),
            (
                "runtime inputs withhold recording",
                VideoReason::RuntimeInputWithheld,
            ),
            (
                "app continuity was interrupted after admission",
                VideoReason::Interrupted,
            ),
            (
                "the walk was refused, and a refused walk gets no video",
                VideoReason::WalkRefused,
            ),
            (
                "no admitted app frame was recorded",
                VideoReason::NoAdmittedFrame,
            ),
            (
                "no positive publication window was recorded",
                VideoReason::NoWindow,
            ),
            (
                "no frame was found between the login and the last line",
                VideoReason::NoFrameAfterLogin,
            ),
            (
                "the admitted part of the recording could not be prepared",
                VideoReason::TrimFailed,
            ),
            (
                "Android API <34 stops screen recording at 180 s",
                VideoReason::AndroidUnsupported,
            ),
            (
                "published recording is unavailable",
                VideoReason::PublishedCopyMissing,
            ),
            ("legacy arbitrary (explanation)", VideoReason::Other),
        ] {
            let text = format!("unavailable({detail})");
            let status: VideoStatus = text.parse().unwrap();
            assert_eq!(status.reason(), Some(code));
            assert_eq!(status.to_string(), text);
            assert_eq!(
                serde_json::from_value::<VideoStatus>(serde_json::json!(text)).unwrap(),
                status
            );
            assert_eq!(serde_json::to_value(code).unwrap(), code.as_str());
        }
    }

    #[test]
    fn unknown_strict_always_withholds_even_with_non_strict_permission() {
        assert_eq!(
            VideoPolicy::NonStrict.publication(
                &VideoPublication::Unknown,
                Some(&NonStrictPublication::Eligible)
            ),
            VideoPublication::Unknown
        );
    }

    #[test]
    fn an_ffprobe_failure_refuses_the_attachment() {
        let run_dir = temp_run_dir();
        write_raw(&run_dir, 10);
        let mut mock = MockRunner::new();
        mock.expect_run("which ffmpeg", CmdOutput::success("/opt/ffmpeg\n"));
        mock.expect_run("ffmpeg", CmdOutput::success(""));
        mock.expect_run("ffprobe", CmdOutput::failed(1, "moov atom not found"));
        assert!(matches!(
            finalize(&mut mock, &run_dir),
            VideoStatus::Unavailable { detail: r, .. } if r.contains("ffprobe")
        ));
    }

    #[test]
    fn finalize_accepts_android_raw_mp4() {
        let run_dir = temp_run_dir();
        let raw = run_dir.join("media/raw.mp4");
        std::fs::write(&raw, "android recording").unwrap();
        let mut runner = SizedEncodes {
            mock: MockRunner::new(),
            sizes: vec![10],
        };
        runner
            .mock
            .expect_run("which ffmpeg", CmdOutput::success("/opt/ffmpeg"));
        runner.mock.expect_run("ffmpeg", CmdOutput::success(""));
        runner
            .mock
            .expect_run("ffprobe", CmdOutput::success("240.0"));
        assert_eq!(finalize(&mut runner, &run_dir), VideoStatus::Available);
        assert!(runner.mock.calls[1]
            .args
            .contains(&raw.to_string_lossy().into_owned()));
        assert_eq!(runner.mock.remaining(), 0);
        std::fs::remove_dir_all(run_dir).unwrap();
    }

    #[test]
    fn each_missing_video_names_its_next_step() {
        let unavailable = |reason: &str| VideoStatus::unavailable(reason.into());
        assert_eq!(video_next_step(&VideoStatus::Available), None);
        assert_eq!(
            video_next_step(&VideoStatus::TooLarge),
            Some("shorten or split the plan; an encoded video file may not exceed 100 MB")
        );
        for reason in ["ffmpeg", "ffprobe found no playable duration"] {
            assert_eq!(
                video_next_step(&unavailable(reason)),
                Some("install ffmpeg and ffprobe, then run the check again; the raw capture is kept in media/")
            );
        }
        assert_eq!(
            video_next_step(&unavailable("runtime inputs withhold recording")),
            Some("Recording a run with runtime inputs requires non-strict rules, a TEST-PII-only inventory, and private output mode off. A standard run uses non-strict rules with no video key or with video: non-strict. Keep real secrets classified as SECRET.")
        );
        assert_eq!(
            video_next_step(&unavailable(
                "Android API <34 stops screen recording at 180 s"
            )),
            Some("use an emulator with API 34 or later to record")
        );
        assert_eq!(
            video_next_step(&unavailable("no frame was found between the login and the last line")),
            Some("the recorder writes a frame only when the screen changes, so add a step after the login that changes the screen, such as a tap or a scroll, then run the check again")
        );
        assert_eq!(
            video_next_step(&unavailable("recorder did not spawn")),
            Some("run the check again; the run's verdict is not affected")
        );
        assert_eq!(
            video_next_step(&unavailable("the walk was refused, and a refused walk gets no video")),
            None
        );
        // A cancellation ends the run as refused, so its step says nothing about the verdict.
        assert_eq!(video_next_step(&unavailable("received SIGTERM")), Some("run the check again"));
    }

    #[test]
    fn missing_ffmpeg_is_unavailable() {
        let run_dir = temp_run_dir();
        let mut mock = MockRunner::new();
        mock.expect_run("which ffmpeg", CmdOutput::failed(1, ""));
        assert_eq!(
            finalize(&mut mock, &run_dir),
            VideoStatus::unavailable("ffmpeg".into())
        );
    }

    // A runner whose encodes write files of scripted sizes.
    struct SizedEncodes {
        mock: MockRunner,
        sizes: Vec<u64>,
    }

    impl Runner for SizedEncodes {
        fn execute(&mut self, spec: &CmdSpec, interruptible: bool) -> CmdOutput {
            if spec.label == "ffmpeg-encode" {
                let out = PathBuf::from(spec.args.last().unwrap());
                let file = std::fs::File::create(&out).unwrap();
                file.set_len(self.sizes.remove(0)).unwrap();
            }
            self.mock.execute(spec, interruptible)
        }
        fn spawn_group_unchecked(
            &mut self,
            spec: &CmdSpec,
            log: &Path,
        ) -> std::io::Result<Spawned> {
            self.mock.spawn_group_unchecked(spec, log)
        }
        fn spawn_piped_unchecked(
            &mut self,
            spec: &CmdSpec,
            log: &Path,
        ) -> std::io::Result<crate::exec::PipedChild> {
            self.mock.spawn_piped_unchecked(spec, log)
        }
        fn sleep(&mut self, d: Duration) {
            self.mock.sleep(d)
        }
        fn now_epoch_ms(&self) -> u64 {
            self.mock.now_epoch_ms()
        }
        fn commands_executed(&self) -> u64 {
            self.mock.commands_executed()
        }
    }

    #[test]
    fn the_published_copy_starts_at_admission_and_the_local_recording_stays_complete() {
        let run_dir = temp_run_dir();
        std::fs::write(video_path(&run_dir), "complete").unwrap();
        let mut runner = SizedEncodes {
            mock: MockRunner::new(),
            sizes: vec![10],
        };
        runner.mock.expect_run("ffmpeg", CmdOutput::success(""));
        runner
            .mock
            .expect_run("ffprobe", CmdOutput::success("20.0\n"));
        assert_eq!(
            publication_copy(&mut runner, &run_dir, Some(12_345), Some(32_345), false),
            VideoStatus::Available
        );
        let args = &runner.mock.calls[0].args;
        let ss = args.iter().position(|a| a == "-ss").unwrap();
        assert_eq!(args[ss + 1], "12.345");
        assert_eq!(args[ss + 2], "-i");
        assert_eq!(args[ss + 3], video_path(&run_dir).to_string_lossy());
        assert_eq!(
            args.last().unwrap(),
            &published_video_path(&run_dir)
                .to_string_lossy()
                .into_owned()
        );
        assert!(published_video_path(&run_dir).is_file());
        assert_eq!(
            std::fs::read_to_string(video_path(&run_dir)).unwrap(),
            "complete"
        );
        let t = args.iter().position(|a| a == "-t").unwrap();
        assert_eq!(args[t + 1], "20.000");
        assert_eq!(runner.mock.remaining(), 0);
    }

    #[test]
    fn without_a_positive_window_no_copy_is_published() {
        for end in [None, Some(12_000), Some(12_345)] {
            let run_dir = temp_run_dir();
            std::fs::write(video_path(&run_dir), "complete").unwrap();
            std::fs::write(published_video_path(&run_dir), "stale").unwrap();
            let mut runner = MockRunner::new();
            assert_eq!(
                publication_copy(&mut runner, &run_dir, Some(12_345), end, false),
                VideoStatus::unavailable("no positive publication window was recorded".into()),
                "end: {end:?}"
            );
            assert!(runner.calls.is_empty());
            assert!(!published_video_path(&run_dir).exists());
            assert_eq!(
                std::fs::read_to_string(video_path(&run_dir)).unwrap(),
                "complete"
            );
            std::fs::remove_dir_all(run_dir).unwrap();
        }
    }

    #[test]
    fn the_published_copy_ends_at_the_last_row() {
        let run_dir = temp_run_dir();
        std::fs::write(video_path(&run_dir), "complete").unwrap();
        let mut runner = SizedEncodes {
            mock: MockRunner::new(),
            sizes: vec![10],
        };
        runner.mock.expect_run("ffmpeg", CmdOutput::success(""));
        runner
            .mock
            .expect_run("ffprobe", CmdOutput::success("7.0\n"));
        assert_eq!(
            publication_copy(&mut runner, &run_dir, Some(12_345), Some(20_000), false),
            VideoStatus::Available
        );
        let args = &runner.mock.calls[0].args;
        let i = args.iter().position(|a| a == "-i").unwrap();
        assert_eq!(args[i - 1], "12.345");
        assert_eq!(args[i + 1], video_path(&run_dir).to_string_lossy());
        assert_eq!(args[i + 2], "-t");
        assert_eq!(args[i + 3], "7.655");
        assert_eq!(runner.mock.remaining(), 0);
    }

    #[test]
    fn interrupted_publication_withholds_the_copy_even_with_admission() {
        let run_dir = temp_run_dir();
        std::fs::write(video_path(&run_dir), "complete").unwrap();
        std::fs::write(published_video_path(&run_dir), "stale").unwrap();
        let mut mock = MockRunner::new();
        assert!(matches!(
            publication_copy(&mut mock, &run_dir, Some(12_345), None, true),
            VideoStatus::Unavailable { .. }
        ));
        assert!(mock.calls.is_empty());
        assert!(!published_video_path(&run_dir).exists());
        assert_eq!(
            std::fs::read_to_string(video_path(&run_dir)).unwrap(),
            "complete"
        );
    }

    #[test]
    fn without_an_admission_time_nothing_is_publishable() {
        let run_dir = temp_run_dir();
        std::fs::write(video_path(&run_dir), "complete").unwrap();
        std::fs::write(published_video_path(&run_dir), "stale").unwrap();
        let mut mock = MockRunner::new();
        assert!(matches!(
            publication_copy(&mut mock, &run_dir, None, None, false),
            VideoStatus::Unavailable { .. }
        ));
        assert!(mock.calls.is_empty());
        assert!(!published_video_path(&run_dir).exists());
        assert!(video_path(&run_dir).is_file());
    }

    // Source: ffprobe on simulator recordings, where packets are listed in decode order.
    #[test]
    fn the_first_frame_after_a_moment_counts_only_what_the_capture_proves() {
        let run_dir = temp_run_dir();
        write_raw(&run_dir, 10);
        let frames = "packet,0.000000,K__\npacket,6.050000,___\npacket,10.200000,___\npacket,10.166667,___\n";
        let started = format!("{frames}format,0.000000\n");
        for (name, output, from, first) in [
            ("decode order", CmdOutput::success(&started), 8_000, FirstFrame::At(10_166)),
            ("a frame at the moment itself", CmdOutput::success(&started), 6_050, FirstFrame::At(6_050)),
            ("no frame after the moment", CmdOutput::success(&started), 10_201, FirstFrame::NotRecorded),
            (
                "a later frame only at the end",
                CmdOutput::success("packet,0.000000,K__\npacket,12.000000,___\nformat,0.000000\n"),
                8_000,
                FirstFrame::NotRecorded,
            ),
            (
                "a file that starts at 2 s",
                CmdOutput::success(&format!("{frames}format,2.000000\n")),
                8_000,
                FirstFrame::At(8_166),
            ),
            (
                "a hidden frame",
                CmdOutput::success("packet,6.050000,K__\npacket,9.000000,_D_\nformat,0.000000\n"),
                8_000,
                FirstFrame::NotRecorded,
            ),
            (
                "a frame without a time",
                CmdOutput::success("packet,N/A,K__\npacket,9.000000,___\nformat,0.000000\n"),
                8_000,
                FirstFrame::Unreadable,
            ),
            ("no start time", CmdOutput::success(frames), 8_000, FirstFrame::Unreadable),
            ("unreadable", CmdOutput::failed(1, "moov atom not found"), 8_000, FirstFrame::Unreadable),
        ] {
            let mut mock = MockRunner::new();
            mock.expect_run("raw.mov", output);
            assert_eq!(
                first_frame_between(&mut mock, &run_dir, from, 12_000),
                first,
                "{name}"
            );
        }
    }

    #[test]
    fn a_failed_trim_leaves_no_published_copy() {
        let run_dir = temp_run_dir();
        std::fs::write(video_path(&run_dir), "complete").unwrap();
        let mut runner = SizedEncodes {
            mock: MockRunner::new(),
            sizes: vec![10],
        };
        runner.mock.expect_run("ffmpeg", CmdOutput::success(""));
        runner
            .mock
            .expect_run("ffprobe", CmdOutput::failed(1, "no duration"));
        assert!(matches!(
            publication_copy(&mut runner, &run_dir, Some(90_000), Some(100_000), false),
            VideoStatus::Unavailable { .. }
        ));
        assert!(!published_video_path(&run_dir).exists());
    }

    #[test]
    fn over_the_limit_after_one_reencode_is_too_large() {
        let run_dir = temp_run_dir();
        write_raw(&run_dir, 10);
        let mut runner = SizedEncodes {
            mock: MockRunner::new(),
            sizes: vec![MAX_VIDEO_BYTES + 1, MAX_VIDEO_BYTES + 1],
        };
        runner
            .mock
            .expect_run("which ffmpeg", CmdOutput::success("/opt/ffmpeg\n"));
        runner.mock.expect_run("ffmpeg", CmdOutput::success(""));
        runner
            .mock
            .expect_run("ffprobe", CmdOutput::success("60.0\n"));
        runner.mock.expect_run("ffmpeg", CmdOutput::success(""));
        runner
            .mock
            .expect_run("ffprobe", CmdOutput::success("60.0\n"));
        assert_eq!(finalize(&mut runner, &run_dir), VideoStatus::TooLarge);
        let reencode = &runner.mock.calls[3];
        assert!(reencode.args.contains(&"-b:v".to_string()));
        assert_eq!(runner.mock.remaining(), 0);
    }

    #[test]
    fn a_fitting_capture_is_available_with_the_reviewer_encoding() {
        let run_dir = temp_run_dir();
        write_raw(&run_dir, 10);
        let mut runner = SizedEncodes {
            mock: MockRunner::new(),
            sizes: vec![1024],
        };
        runner
            .mock
            .expect_run("which ffmpeg", CmdOutput::success("/opt/ffmpeg\n"));
        runner.mock.expect_run("ffmpeg", CmdOutput::success(""));
        runner
            .mock
            .expect_run("ffprobe", CmdOutput::success("12.5\n"));
        assert_eq!(finalize(&mut runner, &run_dir), VideoStatus::Available);
        let encode = &runner.mock.calls[1].args;
        for arg in ["libx264", "yuv420p", "+faststart"] {
            assert!(encode.contains(&arg.to_string()), "{arg}: {encode:?}");
        }
        let input = encode.iter().position(|a| a == "-i").unwrap();
        let filter = encode.iter().position(|a| a == "-vf").expect("-vf");
        assert!(filter > input + 1, "{encode:?}");
        assert_eq!(encode[filter + 1], RAW_RATE, "{encode:?}");
        assert!(!encode.contains(&"-r".to_string()), "{encode:?}");
        assert_eq!(
            encode[input - 2..input],
            ["-fflags", "+igndts"],
            "{encode:?}"
        );
    }

    #[test]
    fn video_status_round_trips_as_a_string() {
        for status in [
            VideoStatus::Available,
            VideoStatus::TooLarge,
            VideoStatus::unavailable("ffmpeg".into()),
        ] {
            let json = serde_json::to_string(&status).unwrap();
            assert_eq!(serde_json::from_str::<VideoStatus>(&json).unwrap(), status);
        }
        assert_eq!(
            VideoStatus::unavailable("ffmpeg".into()).to_string(),
            "unavailable(ffmpeg)"
        );
    }
}
