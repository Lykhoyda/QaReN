//! What `qaren check` says about its video. The receipt's outcomes and `report.md` are both written from one
//! `CheckVideo`, which holds the state, its reason and the next step, so they cannot disagree.
use crate::core::Ledger;
use crate::record::{self, RawCapture, VideoPublication, VideoReason, VideoStatus};
use crate::report::{self, Interruption};
use std::path::Path;

const UNFINALIZED: &str = "recording started; the run ended before it was finalized";
const PLANNED_RESTART: &str = "to get a video, record a check whose plan does not restart the app";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CheckVideo {
    InstalledApp,
    NotRequested,
    Unfinalized(RawCapture),
    Unavailable {
        status: VideoStatus,
        // The event behind an interruption, for `report.md` only.
        cause: Option<String>,
        next_step: Option<String>,
    },
    // `verdict` is the declared policy's privacy verdict for `file` alone; `withheld` is why that file must stay local.
    Available {
        file: Option<String>,
        verdict: VideoPublication,
        withheld: Option<String>,
    },
}

impl CheckVideo {
    /// Holds for every exit until `finished` replaces it. `status` is set when no recorder runs, and then nothing
    /// replaces it. Private history and request fixtures set it without --record too, because --record cannot change
    /// them.
    pub fn before_walk(installed_app: bool, record: bool, status: Option<&VideoStatus>) -> Self {
        match status {
            _ if installed_app => Self::InstalledApp,
            Some(status) => Self::Unavailable {
                status: status.clone(),
                cause: None,
                next_step: record::video_next_step(status).map(str::to_string),
            },
            // Provisional: the run's end reads where the recording is and replaces it.
            None if record => Self::Unfinalized(RawCapture::NotWritten),
            None => Self::NotRequested,
        }
    }

    /// `ledger` already holds the run's declared policy.
    pub fn finished(status: VideoStatus, run_dir: &Path, ledger: &Ledger) -> Self {
        if status != VideoStatus::Available {
            let interruption = report::interruption(ledger)
                .filter(|_| status.reason() == Some(VideoReason::Interrupted));
            return Self::Unavailable {
                next_step: next_step(&status, interruption.as_ref(), ledger),
                cause: interruption.map(|interruption| interruption.cause),
                status,
            };
        }
        let published = record::published_video_path(run_dir);
        let strict = ledger.video_publication.clone().unwrap_or_default();
        Self::Available {
            file: published
                .strip_prefix(run_dir)
                .ok()
                .filter(|_| published.is_file())
                .map(|file| file.display().to_string()),
            verdict: ledger
                .video_policy
                .publication(&strict, ledger.non_strict_publication.as_ref()),
            withheld: report::video_withholding(ledger, &strict),
        }
    }

    fn statement(&self) -> String {
        match self {
            Self::InstalledApp => "not recorded: installed-app mode makes no recording".into(),
            Self::NotRequested => {
                "not recorded; pass --record to qaren check to record this walk".into()
            }
            Self::Unfinalized(capture) => format!("unavailable({})", unfinalized(*capture)),
            Self::Unavailable { status, .. } => status.to_string(),
            Self::Available { .. } => VideoStatus::Available.to_string(),
        }
    }

    /// Writes the receipt's outcomes in place of what this run stated before.
    pub fn note(&self, notes: &mut Vec<(String, String)>) {
        notes.retain(|(key, _)| {
            !matches!(key.as_str(), "video" | "videoReason" | "video_next_step")
        });
        let mut note = |key: &str, value: String| notes.push((key.to_string(), value));
        note("video", self.statement());
        match self {
            Self::Unavailable {
                status, next_step, ..
            } => {
                if let Some(code) = status.reason() {
                    note("videoReason", code.as_str().into());
                }
                if let Some(step) = next_step {
                    note("video_next_step", step.clone());
                }
            }
            Self::Available {
                file: Some(file),
                verdict,
                withheld,
            } => {
                note("video_file", file.clone());
                let name = serde_json::to_value(verdict)
                    .ok()
                    .and_then(|value| value.as_str().map(str::to_string))
                    .unwrap_or_default();
                note(
                    "video_policy_verdict",
                    match withheld {
                        None => name,
                        Some(why) => {
                            let why = why.trim_end_matches('.');
                            format!("{name}: {why}; keep this file local")
                        }
                    },
                );
            }
            Self::InstalledApp
            | Self::NotRequested
            | Self::Unfinalized(_)
            | Self::Available { file: None, .. } => {}
        }
    }

    /// The same statement as a line of `report.md`.
    pub fn report_line(&self) -> String {
        match self {
            Self::InstalledApp | Self::NotRequested => format!("Video {}", self.statement()),
            Self::Unfinalized(capture) => format!("Video unavailable: {}", unfinalized(*capture)),
            Self::Unavailable {
                status,
                cause,
                next_step,
            } => {
                let mut line = match status {
                    VideoStatus::Unavailable { detail, .. } => {
                        format!("Video unavailable: {detail}")
                    }
                    other => format!("Video unavailable: {other}"),
                };
                if let Some(cause) = cause {
                    line.push_str(&format!("; {cause}"));
                }
                if let Some(step) = next_step {
                    line.push_str(&format!(". Next step: {step}"));
                }
                line
            }
            Self::Available { file: None, .. } => "Video available".into(),
            Self::Available {
                file: Some(file),
                withheld,
                ..
            } => {
                let mut line = format!("Video available: {file}");
                if let Some(why) = withheld {
                    line.push_str(&format!("; keep this file local: {why}"));
                }
                line
            }
        }
    }
}

fn unfinalized(capture: RawCapture) -> String {
    let place = match capture {
        RawCapture::InMedia => "the raw capture is kept in media/",
        RawCapture::OnDevice => {
            "the recording can still be on the device; see cleanup.recorder in the receipt"
        }
        RawCapture::NotWritten => "no raw capture was kept",
    };
    format!("{UNFINALIZED}; {place}")
}

fn next_step(
    status: &VideoStatus,
    interruption: Option<&Interruption>,
    ledger: &Ledger,
) -> Option<String> {
    let step = record::video_next_step(status)?;
    match interruption {
        Some(interruption) if interruption.planned => return Some(PLANNED_RESTART.into()),
        Some(interruption) => return Some(interruption.next.into()),
        None => {}
    }
    if status.reason() == Some(VideoReason::NoFrameAfterLogin) {
        let strict = ledger.video_publication.clone().unwrap_or_default();
        // A recorded frame alone would give a video that these rules keep local.
        if let Some(withheld) = report::video_withholding(ledger, &strict) {
            return Some(format!(
                "first resolve what keeps a video of this run local: {withheld} Then: {step}"
            ));
        }
    }
    Some(step.to_string())
}
