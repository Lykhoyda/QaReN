//! The language of one `qaren update`: what was asked, what each phase found and how the run ended.

use std::path::PathBuf;

use serde::Serialize;

pub const SCHEMA: &str = "qaren/update/1";
// Subjects shown per pull; the count says how many more there were.
pub const MAX_SUBJECTS: usize = 5;
pub const MAX_NOTES: usize = 5;
// One shown line of commit subject, release note or build tail, in characters.
pub const MAX_LINE: usize = 100;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct UpdateOptions {
    /// Read-only: report what an update would do, without pulling, building or linking.
    pub check: bool,
    /// Rebuild even when HEAD did not move and its runtime is complete.
    pub force: bool,
    /// Ask the installer to link `$HOME/.local/bin/qaren` at this build.
    pub link: bool,
    /// Stream the redacted build output and keep its log.
    pub verbose: bool,
    pub json: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum UpdateMode {
    /// Run from a marked QaReN source install: pull, build, install.
    Source,
    /// Run anywhere else: compare this binary with the latest release and say how to update.
    Release,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum UpdateOutcome {
    /// HEAD moved and the new build is installed.
    Updated,
    /// HEAD did not move; the build was redone and its tarball changed.
    Rebuilt,
    /// HEAD did not move and no build of it was installed before.
    Installed,
    /// HEAD did not move and the installed build is complete (skipped or byte-identical).
    AlreadyCurrent,
    /// `--check`: the upstream or the latest release is ahead of this install.
    UpdateAvailable,
    /// `--check`: nothing newer upstream or released.
    UpToDate,
    /// `--check`: the branch has commits its upstream lacks and nothing to pull.
    Ahead,
    /// `--check` outside a source install: the latest release could not be read, so nothing was compared.
    Unknown,
    /// Outside a source install without `--check`: facts and how to update, nothing changed.
    Guidance,
    Refused,
    Failed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum StageStatus {
    Passed,
    Skipped,
    /// Finished, with something the person should know (a kept link, an offline check).
    Notice,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct StageRecord {
    pub name: &'static str,
    pub status: StageStatus,
    pub summary: String,
    /// Indented lines under the summary: versions, subjects, verification figures, hints.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub details: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Snapshot {
    pub version: String,
    /// 12-character commit for a checkout; absent for a release binary.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub commit: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub binary: Option<PathBuf>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub build_sha256: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct ChangeSummary {
    /// None when git could not count them.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub commits: Option<usize>,
    /// `<short sha> <subject>`, newest first, at most MAX_SUBJECTS.
    pub subjects: Vec<String>,
}

/// Figures the installer verified, read from its install report rather than its prose.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ArtifactVerification {
    pub name: String,
    pub bytes: u64,
    pub sha256: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub entries: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unpacked_bytes: Option<u64>,
    /// The installer verified bytes, digest and archive layout in this run (false: already installed).
    pub verified: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum LinkStatus {
    /// The installer wrote the link in this run.
    Linked,
    /// The first qaren on PATH already runs this build.
    Current,
    /// A link or file was left as it was; `hint` says how to change it.
    Kept,
    /// No qaren is on PATH.
    Absent,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct LinkSummary {
    pub status: LinkStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<PathBuf>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
    /// The link this run wrote, when it is not the qaren PATH finds first (`path`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub written: Option<PathBuf>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hint: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ReleaseCheck {
    pub current: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub latest: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub published_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub notes: Vec<String>,
    pub update_available: bool,
    /// Why the latest release is unknown: offline, unreachable or unreadable.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unavailable: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum ErrorKind {
    NotACheckout,
    GitFailed,
    DirtyCheckout,
    DetachedHead,
    NoUpstream,
    Diverged,
    RemoteUnreachable,
    GitTimeout,
    NoVersion,
    BuildFailed,
    NoBuildRecord,
    InstallIncomplete,
    HomeUnavailable,
    /// A stop signal or the caller's exit; the owned git or installer group was stopped.
    Cancelled,
}

impl ErrorKind {
    /// 1: the build or install failed, or a stop signal ended the update. 2: refused before
    /// building, so nothing was installed, though a refusal found after `git pull` (no version, an
    /// unreadable HEAD) follows the pull.
    pub fn exit_code(self) -> u8 {
        match self {
            ErrorKind::BuildFailed
            | ErrorKind::NoBuildRecord
            | ErrorKind::InstallIncomplete
            | ErrorKind::Cancelled => 1,
            _ => 2,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct UpdateError {
    pub kind: ErrorKind,
    pub detail: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub tail: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub log: Option<PathBuf>,
    pub next: String,
}

impl UpdateError {
    pub fn new(kind: ErrorKind, detail: impl Into<String>, next: impl Into<String>) -> Self {
        UpdateError {
            kind,
            detail: detail.into(),
            tail: Vec::new(),
            log: None,
            next: next.into(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct UpdateReport {
    pub schema: &'static str,
    /// Absent when the folder was not examined.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mode: Option<UpdateMode>,
    pub outcome: UpdateOutcome,
    pub home: PathBuf,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub before: Option<Snapshot>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub after: Option<Snapshot>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub upstream: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub changes: Option<ChangeSummary>,
    /// `--check`: commits on the branch that its upstream lacks.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ahead: Option<usize>,
    /// `--check` in a marked source install: whether this commit's build is installed and complete.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub installed: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub artifact: Option<ArtifactVerification>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub link: Option<LinkSummary>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub release: Option<ReleaseCheck>,
    pub stages: Vec<StageRecord>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<UpdateError>,
    pub elapsed_ms: u64,
}

impl UpdateReport {
    pub fn new(mode: impl Into<Option<UpdateMode>>, home: PathBuf) -> Self {
        UpdateReport {
            schema: SCHEMA,
            mode: mode.into(),
            outcome: UpdateOutcome::Failed,
            home,
            before: None,
            after: None,
            upstream: None,
            changes: None,
            ahead: None,
            installed: None,
            artifact: None,
            link: None,
            release: None,
            stages: Vec::new(),
            error: None,
            elapsed_ms: 0,
        }
    }

    pub fn exit_code(&self) -> u8 {
        match (&self.error, self.outcome) {
            (Some(error), _) => error.kind.exit_code(),
            // Outside a source install without --check nothing could be updated here.
            (None, UpdateOutcome::Guidance) => 2,
            _ => 0,
        }
    }
}

/// Terminal-safe, secret-free text cut to `max` characters.
pub fn shown(raw: &str, max: usize) -> String {
    let safe = crate::report::term_safe(&crate::redact::redact_secrets(raw));
    let safe = safe.trim();
    if safe.chars().count() <= max {
        return safe.to_string();
    }
    let mut cut: String = safe.chars().take(max.saturating_sub(1)).collect();
    cut.push('…');
    cut
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shown_strips_control_characters_and_bounds_length() {
        assert_eq!(shown("fix\x1b]0;pwned\x07 tap", 100), "fix]0;pwned tap");
        assert_eq!(shown("abcdef", 4), "abc…");
    }

    #[test]
    fn exit_codes_follow_the_cli_contract() {
        let mut report = UpdateReport::new(UpdateMode::Source, PathBuf::from("/h"));
        report.outcome = UpdateOutcome::Updated;
        assert_eq!(report.exit_code(), 0);
        report.outcome = UpdateOutcome::Guidance;
        assert_eq!(report.exit_code(), 2);
        report.outcome = UpdateOutcome::Unknown;
        assert_eq!(report.exit_code(), 0);
        report.error = Some(UpdateError::new(ErrorKind::InstallIncomplete, "x", "y"));
        assert_eq!(report.exit_code(), 1);
        report.error = Some(UpdateError::new(ErrorKind::Cancelled, "x", "y"));
        assert_eq!(report.exit_code(), 1);
        report.error = Some(UpdateError::new(ErrorKind::BuildFailed, "x", "y"));
        assert_eq!(report.exit_code(), 1);
        report.error = Some(UpdateError::new(ErrorKind::DirtyCheckout, "x", "y"));
        assert_eq!(report.exit_code(), 2);
    }
}
