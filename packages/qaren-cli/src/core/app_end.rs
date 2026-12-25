use super::Ledger;
use crate::failure::AdmissionFacts;
use crate::timefmt;
use serde::{Deserialize, Serialize};

// A report lands some seconds after the end it describes.
const REPORT_WAIT_SECONDS: u64 = 15;
// The core notes an end at its next look, so a report captured later than this describes another crash.
const REPORT_AFTER_END_MS: u64 = 5_000;

// The one restart of an app whose process ended while the core attached. The core records it only once the app runs
// again.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AttachRestart {
    pub ended_at_ms: u64,
    pub by: StartedBy,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum StartedBy {
    Relaunch,
    SessionOpen,
    Outside,
}

impl AttachRestart {
    // Fixed words and the time only.
    pub fn note(self) -> String {
        format!(
            "the app's process ended at {} while QaReN was attaching; {} started the app again",
            timefmt::iso8601_utc(self.ended_at_ms),
            match self.by {
                StartedBy::Relaunch => "QaReN",
                StartedBy::SessionOpen => "opening the session",
                StartedBy::Outside => "something other than QaReN",
            }
        )
    }
}

// Which crash of the app belongs to the end this run reports, and how long its report is worth waiting for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CrashWindow {
    pub since_ms: u64,
    pub until_ms: Option<u64>,
    pub wait_seconds: u64,
}

impl Ledger {
    // The run was refused because the app's process had ended while the core attached.
    pub fn refused_for_ended_app(&self) -> bool {
        self.admission
            .as_ref()
            .is_some_and(AdmissionFacts::app_ended)
    }

    // None: this run reports no end of the app.
    pub fn app_crash_window(&self, launched_ms: u64) -> Option<CrashWindow> {
        let restarted = self.attach_restart.map(|restart| restart.ended_at_ms);
        if self.refused_for_ended_app() {
            // After a restart the refusal is about the second end, so the first one's report must not answer.
            return Some(CrashWindow {
                since_ms: restarted.unwrap_or(launched_ms),
                until_ms: None,
                wait_seconds: REPORT_WAIT_SECONDS,
            });
        }
        restarted.map(|ended_ms| CrashWindow {
            since_ms: launched_ms,
            until_ms: Some(ended_ms.saturating_add(REPORT_AFTER_END_MS)),
            wait_seconds: 0,
        })
    }
}
