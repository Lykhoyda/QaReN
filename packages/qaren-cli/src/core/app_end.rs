use super::Ledger;
use crate::failure::AdmissionFacts;
use crate::timefmt;
use serde::{Deserialize, Serialize};

// A report lands some seconds after the end it describes.
const REPORT_WAIT_SECONDS: u64 = 15;
// The core notes an end at its next look, before or after the stamp of that end's own report. A report stamped later
// than this describes another crash.
const REPORT_AFTER_END_MS: u64 = 5_000;

// The one restart of an app whose process ended while the core attached. The core records it only once the app runs
// again.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AttachRestart {
    pub ended_at_ms: u64,
    // The process that ended. The core may never have read it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pid: Option<u32>,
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
    pub process: CrashedProcess,
    pub wait_seconds: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CrashedProcess {
    Any,
    Only(u32),
    Except(u32),
}

impl CrashWindow {
    pub fn holds(&self, at_ms: u64, pid: Option<u32>) -> bool {
        at_ms >= self.since_ms
            && self.until_ms.is_none_or(|until_ms| at_ms <= until_ms)
            && match self.process {
                CrashedProcess::Any => true,
                CrashedProcess::Only(process) => pid == Some(process),
                CrashedProcess::Except(process) => pid.is_some_and(|pid| pid != process),
            }
    }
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
        let first = self.attach_restart;
        let after_first = |end: AttachRestart| end.ended_at_ms.saturating_add(REPORT_AFTER_END_MS);
        if self.refused_for_ended_app() {
            // After a restart the refusal is about the second end, so the first one's report must not answer.
            let (since_ms, process) = match first {
                None => (launched_ms, CrashedProcess::Any),
                Some(end) => match end.pid {
                    Some(pid) => (end.ended_at_ms, CrashedProcess::Except(pid)),
                    None => (after_first(end), CrashedProcess::Any),
                },
            };
            return Some(CrashWindow {
                since_ms,
                until_ms: None,
                process,
                wait_seconds: REPORT_WAIT_SECONDS,
            });
        }
        first.map(|end| CrashWindow {
            since_ms: launched_ms,
            until_ms: Some(after_first(end)),
            process: end.pid.map_or(CrashedProcess::Any, CrashedProcess::Only),
            wait_seconds: 0,
        })
    }
}
