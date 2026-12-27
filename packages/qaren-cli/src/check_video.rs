//! What `qaren check` says about its video. A check decides it once, and the receipt's outcomes and `report.md`
//! are both written from that one value, so they cannot disagree.
use crate::core::Ledger;
use crate::record::{self, VideoPolicy, VideoPublication, VideoReason, VideoStatus};
use crate::report;
use std::path::Path;

const UNFINALIZED: &str =
    "recording started; the run ended before it was finalized; the raw capture is kept in media/";
const PLANNED_RESTART: &str = "to get a video, record a check whose plan does not restart the app";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CheckVideo {
    InstalledApp,
    NotRequested,
    Unfinalized,
    Unavailable {
        status: VideoStatus,
        next_step: Option<String>,
    },
    // `verdict` is the declared policy's privacy verdict for `file` alone.
    Available {
        file: Option<String>,
        verdict: VideoPublication,
    },
}

impl CheckVideo {
    /// Holds for every exit until `finished` replaces it. `status` is set when no recorder runs. Private history and
    /// request fixtures set it without --record too, because --record cannot change them.
    pub fn before_walk(installed_app: bool, record: bool, status: Option<&VideoStatus>) -> Self {
        match status {
            _ if installed_app => Self::InstalledApp,
            Some(status) => Self::Unavailable {
                status: status.clone(),
                next_step: record::video_next_step(status).map(str::to_string),
            },
            None if record => Self::Unfinalized,
            None => Self::NotRequested,
        }
    }

    pub fn finished(
        status: VideoStatus,
        run_dir: &Path,
        policy: VideoPolicy,
        ledger: &Ledger,
    ) -> Self {
        if status != VideoStatus::Available {
            let next_step = next_step(&status, ledger);
            return Self::Unavailable { status, next_step };
        }
        let published = record::published_video_path(run_dir);
        Self::Available {
            file: published
                .strip_prefix(run_dir)
                .ok()
                .filter(|_| published.is_file())
                .map(|file| file.display().to_string()),
            verdict: policy.publication(
                &ledger.video_publication.clone().unwrap_or_default(),
                ledger.non_strict_publication.as_ref(),
            ),
        }
    }

    fn statement(&self) -> String {
        match self {
            Self::InstalledApp => "not recorded: installed-app mode makes no recording".into(),
            Self::NotRequested => {
                "not recorded; pass --record to qaren check to record this walk".into()
            }
            Self::Unfinalized => format!("unavailable({UNFINALIZED})"),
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
            Self::Unavailable { status, next_step } => {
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
            } => {
                note("video_file", file.clone());
                let name = serde_json::to_value(verdict)
                    .ok()
                    .and_then(|value| value.as_str().map(str::to_string))
                    .unwrap_or_default();
                note(
                    "video_policy_verdict",
                    match verdict.withholding_reason() {
                        None => name,
                        Some(reason) => format!("{name}: {reason}; keep this file local"),
                    },
                );
            }
            Self::InstalledApp
            | Self::NotRequested
            | Self::Unfinalized
            | Self::Available { file: None, .. } => {}
        }
    }

    /// The same statement as a line of `report.md`, with the cause that the ledger recorded.
    pub fn report_line(&self, ledger: &Ledger) -> String {
        match self {
            Self::InstalledApp | Self::NotRequested => format!("Video {}", self.statement()),
            Self::Unfinalized => format!("Video unavailable: {UNFINALIZED}"),
            Self::Unavailable { status, next_step } => {
                let mut line = match status {
                    VideoStatus::Unavailable { detail, .. } => {
                        format!("Video unavailable: {detail}")
                    }
                    other => format!("Video unavailable: {other}"),
                };
                if status.reason() == Some(VideoReason::Interrupted) {
                    if let Some(interruption) = report::interruption(ledger) {
                        line.push_str(&format!("; {}", interruption.cause));
                    }
                }
                if let Some(step) = next_step {
                    line.push_str(&format!(". Next step: {step}"));
                }
                line
            }
            Self::Available { file: None, .. } => "Video available".into(),
            Self::Available {
                file: Some(file),
                verdict,
            } => {
                let mut line = format!("Video available: {file}");
                if verdict.withholding_reason().is_some() {
                    let strict = ledger.video_publication.clone().unwrap_or_default();
                    let why = report::video_withholding(ledger, &strict).unwrap_or_default();
                    line.push_str(&format!("; keep this file local: {why}"));
                }
                line
            }
        }
    }
}

fn next_step(status: &VideoStatus, ledger: &Ledger) -> Option<String> {
    let step = record::video_next_step(status)?;
    match status.reason() {
        Some(VideoReason::Interrupted) => {
            let known = report::interruption(ledger).map(|interruption| {
                if interruption.planned {
                    PLANNED_RESTART
                } else {
                    interruption.next
                }
            });
            Some(known.unwrap_or(step).to_string())
        }
        Some(VideoReason::NoFrameAfterLogin) => {
            let strict = ledger.video_publication.clone().unwrap_or_default();
            // A recorded frame alone would give a video that these rules keep local.
            Some(match report::video_withholding(ledger, &strict) {
                Some(withheld) => format!(
                    "first resolve what keeps a video of this run local: {withheld} Then: {step}"
                ),
                None => step.to_string(),
            })
        }
        _ => Some(step.to_string()),
    }
}
