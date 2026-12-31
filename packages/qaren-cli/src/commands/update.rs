//! `qaren update`: in a marked QaReN source install, preflight → pull → build → verify → install → link;
//! anywhere else, a read-only comparison with the latest release and how to update.

pub mod domain;
pub mod present;
pub mod process;
pub mod release;
pub mod runtime;

use std::ffi::OsString;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use domain::{
    shown, ChangeSummary, ErrorKind, LinkStatus, LinkSummary, Snapshot, StageRecord, StageStatus,
    UpdateError, UpdateMode, UpdateOptions, UpdateOutcome, UpdateReport, MAX_LINE, MAX_SUBJECTS,
};
use process::{
    git, git_value, git_write, run_bounded, RunError, CLONE_SELECTING_ENV, LOCAL_GIT_DEADLINE,
    PULL_DEADLINE, REMOTE_READ_DEADLINE,
};
use release::ReleasePort;

pub(crate) const INSTALLER: &str = "scripts/install-qaren-from-source.sh";
pub(crate) const PLUGIN_MANIFEST: &str = "packages/qaren-plugin/.claude-plugin/plugin.json";
const PLUGIN_INSTALLER: &str = "packages/qaren-plugin/scripts/ensure-qaren.sh";
/// The installer's manifest row for the system this binary runs on; ensure-qaren.sh still checks
/// the host itself (Apple silicon, or x86_64 Linux with glibc 2.35 or newer).
pub(crate) const HOST_PLATFORM: &str = if cfg!(all(target_os = "linux", target_arch = "x86_64")) {
    "linux-x64-gnu"
} else {
    "darwin-arm64"
};
// The installer names a source build with the same command: <release>-dev.<commit>.
pub(crate) const DEV_COMMIT: [&str; 3] = ["rev-parse", "--short=12", "HEAD"];
// Build output lines kept for a failure's tail.
const TAIL_LINES: usize = 5;
// A longer build output line is cut for display; the log applies its own 64 KiB rule.
const MAX_SHOWN_LINE: usize = 4096;
// After the installer exits, a helper still holding its stderr gets this long before its group is killed.
const DRAIN_AFTER_EXIT: Duration = Duration::from_secs(2);
// After a stop's SIGTERM, how long the installer's traps get to restore and clean up before SIGKILL.
const STOP_GRACE: Duration = Duration::from_secs(10);
// Chunks of up to 8 KiB the pipe readers may queue ahead of the log.
const READ_QUEUE: usize = 16;
// Installer stdout names the binary; more than this is not kept.
const STDOUT_KEPT: usize = 64 * 1024;
const LINK_DEADLINE: Duration = Duration::from_secs(60);
const UPDATE_GUIDE: &str =
    "https://github.com/Lykhoyda/QaReN/blob/develop/packages/qaren-cli/README.md#update";

pub(crate) fn dev_version(release: &str, commit: &str) -> String {
    format!("{release}-dev.{commit}")
}

/// What `qaren update` reads from its surroundings, so tests answer without a network or a PATH.
pub struct Environment<'a> {
    pub release: &'a dyn ReleasePort,
    /// This binary's version, compared with the latest release outside a source install.
    pub current_version: &'a str,
    pub current_binary: Option<PathBuf>,
    /// QAREN_OFFLINE=1: the latest release is not read.
    pub offline: bool,
    pub path_env: Option<OsString>,
    pub home_dir: Option<PathBuf>,
}

/// Asked before any other Git call. `--git-dir=.git` switches off Git's search, so only this
/// folder's own clone answers: not the folder read as a bare repository, a folder above it or an
/// inherited GIT_DIR.
pub(crate) const SOURCE_MARK_QUESTION: [&str; 6] = [
    "--git-dir=.git",
    "config",
    "--local",
    "--type=bool",
    "--get",
    "qaren.sourceInstall",
];

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum SourceMark {
    Set,
    Unset,
    Unreadable,
}

/// `git config --get` answers a missing key with exit 1.
pub(crate) fn source_mark(exit_code: Option<i32>, stdout: &str) -> SourceMark {
    match exit_code {
        Some(0) if stdout.trim() == "true" => SourceMark::Set,
        Some(0 | 1) => SourceMark::Unset,
        _ => SourceMark::Unreadable,
    }
}

/// The mode, and why a folder that holds the installer script is still not updated from it.
/// Err is the reason of a stop that cut the question short, which answers nothing about the folder.
fn mode_of(cwd: &Path) -> Result<(UpdateMode, Option<&'static str>), String> {
    if !cwd.join(INSTALLER).is_file() {
        return Ok((UpdateMode::Release, None));
    }
    let mark = match git(cwd, &SOURCE_MARK_QUESTION, LOCAL_GIT_DEADLINE) {
        Ok(done) => source_mark(done.code, &done.stdout),
        Err(RunError::Cancelled(reason)) => return Err(reason),
        Err(_) => SourceMark::Unreadable,
    };
    Ok(match mark {
        SourceMark::Set => (UpdateMode::Source, None),
        SourceMark::Unset => (
            UpdateMode::Release,
            Some("this clone is not marked as a QaReN source install; nothing in it was run"),
        ),
        SourceMark::Unreadable => (
            UpdateMode::Release,
            Some("Git could not read this clone's settings; nothing in it was run"),
        ),
    })
}

/// The report for a QaReN home that cannot be used, so `--json` still answers with one document.
/// The folder is not examined, so no Git step can be interrupted here and no mode is named.
pub fn home_refusal(home: PathBuf, detail: &str) -> UpdateReport {
    let mut report = UpdateReport::new(None, home);
    report.outcome = UpdateOutcome::Refused;
    report.error = Some(UpdateError::new(
        ErrorKind::HomeUnavailable,
        shown(detail, 300),
        "set QAREN_HOME to an absolute path, or unset it to use ~/.qaren, then rerun qaren update",
    ));
    report
}

/// Runs one update, writing phase lines to `out` as they finish; the caller prints the result.
pub fn update(
    cwd: &Path,
    home: &Path,
    options: UpdateOptions,
    env: &Environment,
    out: &mut dyn Write,
) -> UpdateReport {
    let began = Instant::now();
    let asked = mode_of(cwd);
    let mode = asked
        .as_ref()
        .map_or(UpdateMode::Release, |(mode, _)| *mode);
    let mut run = Run {
        report: UpdateReport::new(mode, home.to_path_buf()),
        out,
        options,
        cwd,
        home,
        env,
    };
    let result = match asked {
        Err(reason) => Err(cancelled("git config", &reason)),
        Ok((UpdateMode::Source, _)) => run.source(),
        Ok((UpdateMode::Release, unmarked)) => run.release(unmarked),
    };
    if let Err(error) = result {
        run.report.outcome = if error.kind.exit_code() == 1 {
            UpdateOutcome::Failed
        } else {
            UpdateOutcome::Refused
        };
        run.report.error = Some(error);
    }
    run.report.elapsed_ms = began.elapsed().as_millis() as u64;
    run.report
}

struct Run<'a> {
    report: UpdateReport,
    out: &'a mut dyn Write,
    options: UpdateOptions,
    cwd: &'a Path,
    home: &'a Path,
    env: &'a Environment<'a>,
}

fn ms(since: Instant) -> Option<u64> {
    Some(since.elapsed().as_millis() as u64)
}

fn stamp() -> String {
    format!(
        "{}-{}",
        crate::timefmt::compact_utc(crate::timefmt::epoch_ms()),
        std::process::id()
    )
}

/// `<QaReN home>/logs`. Only the home itself and its logs directory are created, both private;
/// the home's parent must already exist, as the installer requires, and an existing directory
/// keeps its permissions.
fn logs_dir(home: &Path) -> Result<PathBuf, UpdateError> {
    use std::os::unix::fs::DirBuilderExt;
    let logs = home.join("logs");
    let create = |dir: &Path| match std::fs::DirBuilder::new().mode(0o700).create(dir) {
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists && dir.is_dir() => Ok(()),
        other => other,
    };
    create(home).and_then(|()| create(&logs)).map_err(|e| {
        UpdateError::new(
            ErrorKind::HomeUnavailable,
            format!("cannot use {}: {e}; nothing was built", logs.display()),
            "make the QaReN home's parent directory exist and writable, then rerun qaren update",
        )
    })?;
    Ok(logs)
}

/// A new file only this user can read; fails rather than reuse a path that already exists.
fn private_file(path: &Path) -> std::io::Result<std::fs::File> {
    use std::os::unix::fs::OpenOptionsExt;
    std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)
}

/// The answer to a stop signal or a vanished caller while `what` ran; its group is already gone.
fn cancelled(what: &str, reason: &str) -> UpdateError {
    UpdateError::new(
        ErrorKind::Cancelled,
        format!(
            "qaren update stopped during {what}: {}",
            shown(reason, MAX_LINE)
        ),
        "rerun qaren update when you are ready",
    )
}

impl Run<'_> {
    fn say(&mut self, text: &str) {
        let _ = self.out.write_all(text.as_bytes());
        let _ = self.out.flush();
    }

    fn stage(
        &mut self,
        name: &'static str,
        status: StageStatus,
        summary: String,
        details: Vec<String>,
        ms: Option<u64>,
    ) {
        let record = StageRecord {
            name,
            status,
            summary,
            details,
            ms,
        };
        let line = present::stage_line(&record);
        self.say(&line);
        self.report.stages.push(record);
    }

    fn release(&mut self, unmarked: Option<&str>) -> Result<(), UpdateError> {
        self.report.before = Some(Snapshot {
            version: self.env.current_version.to_string(),
            commit: None,
            branch: None,
            binary: self.env.current_binary.clone(),
            build_sha256: None,
        });
        let header = present::header(&self.report);
        self.say(&header);
        if let Some(why) = unmarked {
            // Names the guide, never the installer's command: whoever reads this may act on it, and
            // this folder is not known to be their QaReN clone.
            self.stage(
                "source",
                StageStatus::Notice,
                why.to_string(),
                vec![format!("your own QaReN clone: {UPDATE_GUIDE}")],
                None,
            );
        }
        let began = Instant::now();
        let check = release::check(self.env.current_version, self.env.offline, self.env.release);
        self.running("the release check")?;
        let (status, summary) = match (&check.latest, check.update_available) {
            (Some(latest), true) => (
                StageStatus::Passed,
                format!(
                    "v{latest} available{}",
                    check
                        .published_at
                        .as_ref()
                        .map(|d| format!(" (published {d})"))
                        .unwrap_or_default()
                ),
            ),
            (Some(latest), false) => (
                StageStatus::Passed,
                format!("no newer release than {} (latest v{latest})", check.current),
            ),
            (None, _) => (
                StageStatus::Notice,
                format!(
                    "latest release unknown: {}",
                    check.unavailable.as_deref().unwrap_or("not read")
                ),
            ),
        };
        self.stage("check", status, summary, Vec::new(), ms(began));
        self.report.outcome = match (self.options.check, &check.latest, check.update_available) {
            (false, _, _) => UpdateOutcome::Guidance,
            (true, None, _) => UpdateOutcome::Unknown,
            (true, Some(_), true) => UpdateOutcome::UpdateAvailable,
            (true, Some(_), false) => UpdateOutcome::UpToDate,
        };
        self.report.release = Some(check);
        Ok(())
    }

    /// A stop that arrived while a read-only step ran ends the update here, so a read it cut
    /// short is never taken as that step's answer.
    fn running(&self, what: &str) -> Result<(), UpdateError> {
        match process::stop_reason() {
            Some(reason) => Err(cancelled(what, &reason)),
            None => Ok(()),
        }
    }

    fn git_failed(&self, what: &str, error: RunError) -> UpdateError {
        let detail = match error {
            RunError::TimedOut => format!("git {what} did not finish in time"),
            RunError::Spawn(e) => format!("git could not run: {}", shown(&e, MAX_LINE)),
            RunError::Cancelled(reason) => return cancelled(&format!("git {what}"), &reason),
        };
        UpdateError::new(
            ErrorKind::GitFailed,
            detail,
            "check that git works in this checkout (git status), then rerun qaren update",
        )
    }

    /// A read-only git value where one exit code means "there is none": Ok(None) on that code,
    /// Ok(Some) on success, and an error for anything else, so a failed read is never taken as
    /// an answer.
    fn probe(
        &self,
        args: &[&str],
        none_code: i32,
        none_text: &str,
    ) -> Result<Option<String>, UpdateError> {
        let done =
            git(self.cwd, args, LOCAL_GIT_DEADLINE).map_err(|e| self.git_failed(args[0], e))?;
        let value = done.stdout.trim();
        if done.success && !value.is_empty() {
            return Ok(Some(value.to_string()));
        }
        if done.code == Some(none_code) && done.stderr.to_lowercase().contains(none_text) {
            return Ok(None);
        }
        Err(UpdateError {
            tail: tail(&done.stderr, 3),
            ..UpdateError::new(
                ErrorKind::GitFailed,
                format!(
                    "git {} failed in this checkout; nothing was changed",
                    args[0]
                ),
                "check that git works in this checkout (git status), then rerun qaren update",
            )
        })
    }

    /// The full commit HEAD names, or a refusal: no later step may run on a guessed identity.
    fn head(&self, when: &str) -> Result<(String, String), UpdateError> {
        let refuse = || {
            UpdateError::new(
                ErrorKind::GitFailed,
                format!("git rev-parse HEAD failed {when}; nothing was installed"),
                "check that the checkout has a commit (git log -1), then rerun qaren update",
            )
        };
        let short = git_value(self.cwd, &DEV_COMMIT);
        let full = git_value(self.cwd, &["rev-parse", "HEAD"]);
        self.running("git rev-parse HEAD")?;
        Ok((short.ok_or_else(refuse)?, full.ok_or_else(refuse)?))
    }

    fn source(&mut self) -> Result<(), UpdateError> {
        // Preflight only reads; each refusal below comes before the pull, the first step that writes.
        let began = Instant::now();
        let status = git(
            self.cwd,
            &["status", "--porcelain", "--untracked-files=normal"],
            LOCAL_GIT_DEADLINE,
        )
        .map_err(|e| self.git_failed("status", e))?;
        if !status.success {
            return Err(UpdateError {
                tail: tail(&status.stderr, 3),
                ..UpdateError::new(
                    ErrorKind::GitFailed,
                    "git status failed in this checkout; nothing was pulled or installed",
                    "check that this is a working git checkout (git status), then rerun qaren update",
                )
            });
        }
        let release_before = plugin_version(self.cwd)?;
        let (head_before, full_before) = self.head("before the pull")?;
        // The exact branch name addresses git; only its shown form goes to the terminal.
        // symbolic-ref --quiet answers a detached HEAD with exit 1 and no message.
        let branch_ref = self.probe(&["symbolic-ref", "--quiet", "--short", "HEAD"], 1, "")?;
        let branch_shown = branch_ref.as_deref().map(|b| shown(b, MAX_LINE));
        let version_before = dev_version(&release_before, &head_before);
        let installed = runtime::binary(self.home, &version_before);
        self.report.before = Some(Snapshot {
            version: version_before.clone(),
            commit: Some(head_before.clone()),
            branch: branch_shown.clone(),
            binary: installed.is_file().then_some(installed),
            build_sha256: runtime::build_record(self.home, &version_before),
        });
        let header = present::header(&self.report);
        self.say(&header);

        let dirty = DirtyCounts::read(&status.stdout);
        if !dirty.is_clean() {
            self.stage(
                "preflight",
                StageStatus::Failed,
                format!("checkout has local changes ({})", dirty.describe()),
                Vec::new(),
                ms(began),
            );
            return Err(UpdateError::new(
                ErrorKind::DirtyCheckout,
                "the working tree is not clean; nothing was pulled or installed",
                "commit or stash your changes (git status), then rerun qaren update",
            ));
        }
        let (Some(branch_ref), Some(branch)) = (branch_ref, branch_shown) else {
            self.stage(
                "preflight",
                StageStatus::Failed,
                format!("HEAD is detached at {head_before}"),
                Vec::new(),
                ms(began),
            );
            return Err(UpdateError::new(
                ErrorKind::DetachedHead,
                "HEAD is not on a branch, so there is nothing to pull; nothing was installed",
                "switch to the branch you update from (for example git switch develop), then rerun qaren update",
            ));
        };
        let Some(upstream) = self
            .probe(
                &["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"],
                128,
                "no upstream configured",
            )?
            .map(|u| shown(&u, MAX_LINE))
        else {
            self.stage(
                "preflight",
                StageStatus::Failed,
                format!("{branch} tracks no upstream branch"),
                Vec::new(),
                ms(began),
            );
            return Err(UpdateError::new(
                ErrorKind::NoUpstream,
                format!("{branch} has no upstream to pull from; nothing was pulled or installed"),
                "pick the remote branch to follow from `git branch -r`, set it with `git branch --set-upstream-to=<remote>/<branch>`, then rerun qaren update",
            ));
        };
        self.report.upstream = Some(upstream.clone());
        self.stage(
            "preflight",
            StageStatus::Passed,
            format!("clean working tree on {branch} (tracks {upstream})"),
            Vec::new(),
            ms(began),
        );

        if self.options.check {
            return self.check_source(
                &branch_ref,
                &branch,
                &upstream,
                &full_before,
                &version_before,
            );
        }

        let began = Instant::now();
        self.say(&present::started(
            "pull",
            &format!("git pull --ff-only from {upstream}"),
        ));
        let pull = match git_write(self.cwd, &["pull", "--ff-only"], PULL_DEADLINE) {
            Ok(pull) => pull,
            Err(RunError::TimedOut) => {
                self.stage(
                    "pull",
                    StageStatus::Failed,
                    "git pull did not finish within 120 s".into(),
                    Vec::new(),
                    ms(began),
                );
                return Err(UpdateError::new(
                    ErrorKind::GitTimeout,
                    "git pull --ff-only did not finish in time; nothing was installed",
                    "check your network and access to the remote (git fetch), then rerun qaren update",
                ));
            }
            Err(e) => return Err(self.git_failed("pull", e)),
        };
        if !pull.success {
            let error = pull_error(&pull.stderr, &branch, &upstream);
            let line = match error.kind {
                ErrorKind::Diverged => {
                    format!("cannot fast-forward {branch} onto {upstream} (diverged)")
                }
                ErrorKind::RemoteUnreachable => format!("could not reach the remote of {upstream}"),
                _ => "git pull --ff-only failed".to_string(),
            };
            self.stage("pull", StageStatus::Failed, line, Vec::new(), ms(began));
            return Err(error);
        }
        let (head_after, full_after) = self.head("after the pull")?;
        let moved = full_after != full_before;
        let release_after = plugin_version(self.cwd)?;
        let version = dev_version(&release_after, &head_after);
        if moved {
            let changes = changes(self.cwd, &full_before, &full_after);
            self.running("reading the pulled commits")?;
            let mut details = Vec::new();
            if version != version_before {
                details.push(format!("version {version_before} → {version}"));
            }
            details.extend(subject_lines(&changes));
            self.stage(
                "pull",
                StageStatus::Passed,
                match changes.commits {
                    Some(n) => format!(
                        "fast-forwarded {head_before} → {head_after} (+{n} commit{})",
                        if n == 1 { "" } else { "s" }
                    ),
                    None => format!("fast-forwarded {head_before} → {head_after}"),
                },
                details,
                ms(began),
            );
            self.report.changes = Some(changes);
        } else {
            self.stage(
                "pull",
                StageStatus::Passed,
                format!("nothing to pull from {upstream}"),
                Vec::new(),
                ms(began),
            );
        }

        let binary = runtime::binary(self.home, &version);
        let mut after = Snapshot {
            version: version.clone(),
            commit: Some(head_after.clone()),
            branch: Some(branch.clone()),
            binary: Some(binary.clone()),
            build_sha256: None,
        };
        let began = Instant::now();
        let incomplete = runtime::incomplete(self.home, &version);
        let record = runtime::build_record(self.home, &version);
        if let (false, false, None, Some(sha)) = (moved, self.options.force, &incomplete, record) {
            self.stage(
                "verify",
                StageStatus::Passed,
                format!(
                    "runtime complete at {}",
                    runtime::runtime_dir(self.home, &version).display()
                ),
                vec![format!(
                    "build sha256 {}… · bin/qaren, VERSION and runtime/qa/walk.js present",
                    sha.chars().take(12).collect::<String>()
                )],
                ms(began),
            );
            self.stage(
                "build",
                StageStatus::Skipped,
                "skipped: this commit is already installed; pass --force to rebuild".into(),
                Vec::new(),
                None,
            );
            let link = if self.options.link
                && !runtime::home_link_runs(self.env.home_dir.as_deref(), &binary)
            {
                self.link_only(&version, &sha, &binary)?
            } else {
                let began = Instant::now();
                let link = runtime::observe_link(
                    self.env.path_env.as_deref(),
                    &binary,
                    true,
                    false,
                    self.env.home_dir.as_deref(),
                );
                self.link_stage(&link, ms(began));
                link
            };
            self.report.link = Some(link);
            after.build_sha256 = Some(sha);
            self.report.after = Some(after);
            self.report.outcome = UpdateOutcome::AlreadyCurrent;
            return Ok(());
        }
        let why = if moved {
            "new commits".to_string()
        } else if self.options.force {
            "--force".to_string()
        } else {
            incomplete.unwrap_or_else(|| "no build record".to_string())
        };
        self.running("the build's start")?;
        let built = self.build(&why, &version)?;
        if let Some(path) = built.binary.filter(|p| *p != binary) {
            after.binary = Some(path);
        }
        after.build_sha256 = Some(built.record.clone());
        let previous = self
            .report
            .before
            .as_ref()
            .and_then(|b| b.build_sha256.clone());
        self.report.outcome = match (moved, previous) {
            (true, _) => UpdateOutcome::Updated,
            (false, None) => UpdateOutcome::Installed,
            (false, Some(old)) if old == built.record => UpdateOutcome::AlreadyCurrent,
            (false, Some(_)) => UpdateOutcome::Rebuilt,
        };
        self.report.after = Some(after);
        Ok(())
    }

    /// Whether `ancestor` is an ancestor of `of`: git's exit 0 or 1; anything else is an error.
    fn is_ancestor(&self, ancestor: &str, of: &str) -> Result<bool, UpdateError> {
        let done = git(
            self.cwd,
            &["merge-base", "--is-ancestor", ancestor, of],
            LOCAL_GIT_DEADLINE,
        )
        .map_err(|e| self.git_failed("merge-base", e))?;
        match done.code {
            Some(0) => Ok(true),
            Some(1) => Ok(false),
            _ => Err(UpdateError {
                tail: tail(&done.stderr, 3),
                ..UpdateError::new(
                    ErrorKind::GitFailed,
                    "git merge-base could not compare HEAD with its upstream; nothing was changed",
                    "check the checkout with git status and git log, then rerun",
                )
            }),
        }
    }

    fn check_source(
        &mut self,
        branch_ref: &str,
        branch: &str,
        upstream: &str,
        full_head: &str,
        version: &str,
    ) -> Result<(), UpdateError> {
        let began = Instant::now();
        // git config answers a missing key with exit 1 and no message.
        let remote = self.probe(&["config", &format!("branch.{branch_ref}.remote")], 1, "")?;
        let merge = self.probe(&["config", &format!("branch.{branch_ref}.merge")], 1, "")?;
        let (Some(remote), Some(merge)) = (remote, merge) else {
            return Err(UpdateError::new(
                ErrorKind::NoUpstream,
                format!("{branch} names no remote branch to compare with"),
                "pick the remote branch to follow from `git branch -r`, set it with `git branch --set-upstream-to=<remote>/<branch>`, then rerun",
            ));
        };
        // ls-remote reads the remote without writing a ref or an object here.
        let tip = if remote == "." {
            let tip = git_value(
                self.cwd,
                &["rev-parse", "--verify", "--end-of-options", &merge],
            );
            self.running("reading the upstream branch")?;
            tip
        } else {
            match git(
                self.cwd,
                &["ls-remote", "--", &remote, &merge],
                REMOTE_READ_DEADLINE,
            ) {
                Ok(done) if done.success => done
                    .stdout
                    .lines()
                    .filter_map(|line| line.split_once('\t'))
                    .find(|(_, name)| *name == merge)
                    .map(|(sha, _)| sha.to_string()),
                Ok(done) => {
                    self.stage(
                        "check",
                        StageStatus::Failed,
                        format!("could not read {upstream} from its remote"),
                        Vec::new(),
                        ms(began),
                    );
                    return Err(UpdateError {
                        tail: tail(&done.stderr, 3),
                        ..UpdateError::new(
                            ErrorKind::RemoteUnreachable,
                            "git ls-remote failed; nothing was changed",
                            "check your network and access to the remote (git ls-remote), then rerun",
                        )
                    });
                }
                Err(RunError::TimedOut) => {
                    self.stage(
                        "check",
                        StageStatus::Failed,
                        "the remote did not answer within 30 s".into(),
                        Vec::new(),
                        ms(began),
                    );
                    return Err(UpdateError::new(
                        ErrorKind::GitTimeout,
                        "git ls-remote did not finish in time; nothing was changed",
                        "check your network and access to the remote, then rerun",
                    ));
                }
                Err(e) => return Err(self.git_failed("ls-remote", e)),
            }
        };
        let Some(tip) = tip.filter(|t| t.len() >= 40 && t.bytes().all(|b| b.is_ascii_hexdigit()))
        else {
            return Err(UpdateError::new(
                ErrorKind::NoUpstream,
                format!("the remote has no {}", shown(&merge, MAX_LINE)),
                format!("check the upstream of {branch} (git branch -vv), then rerun"),
            ));
        };
        let short_tip: String = tip.chars().take(12).collect();
        let known = git(
            self.cwd,
            &["cat-file", "-e", &format!("{tip}^{{commit}}")],
            LOCAL_GIT_DEADLINE,
        )
        .map_err(|e| self.git_failed("cat-file", e))?
        .success;
        let pluralize = |n: usize| if n == 1 { "" } else { "s" };
        if tip == full_head {
            self.stage(
                "check",
                StageStatus::Passed,
                format!("{upstream} is at {short_tip}; nothing new to pull"),
                Vec::new(),
                ms(began),
            );
            self.report.outcome = UpdateOutcome::UpToDate;
        } else if !known {
            // The tip is not here, so whether it is ahead of HEAD or diverged from it is known only
            // after a fetch, which --check never makes; qaren update's pull fetches and decides.
            self.stage(
                "check",
                StageStatus::Passed,
                format!("{upstream} is at {short_tip}, a commit not fetched here"),
                vec!["qaren update pulls it if it fast-forwards".to_string()],
                ms(began),
            );
            self.report.outcome = UpdateOutcome::UpdateAvailable;
        } else if self.is_ancestor(full_head, &tip)? {
            let changes = changes(self.cwd, full_head, &tip);
            self.running("counting the upstream commits")?;
            self.stage(
                "check",
                StageStatus::Passed,
                match changes.commits {
                    Some(n) => format!(
                        "{upstream} is {n} commit{} ahead (at {short_tip})",
                        pluralize(n)
                    ),
                    None => format!("{upstream} is ahead (at {short_tip})"),
                },
                subject_lines(&changes),
                ms(began),
            );
            self.report.changes = Some(changes);
            self.report.outcome = UpdateOutcome::UpdateAvailable;
        } else if self.is_ancestor(&tip, full_head)? {
            let ahead = changes(self.cwd, &tip, full_head).commits;
            self.running("counting the branch's commits")?;
            self.stage(
                "check",
                StageStatus::Passed,
                match ahead {
                    Some(n) => format!(
                        "{branch} is {n} commit{} ahead of {upstream}; nothing to pull",
                        pluralize(n)
                    ),
                    None => format!("{branch} is ahead of {upstream}; nothing to pull"),
                },
                Vec::new(),
                ms(began),
            );
            self.report.ahead = ahead;
            self.report.outcome = UpdateOutcome::Ahead;
        } else {
            self.stage(
                "check",
                StageStatus::Failed,
                format!("{branch} and {upstream} have diverged"),
                Vec::new(),
                ms(began),
            );
            return Err(UpdateError::new(
                ErrorKind::Diverged,
                format!("{branch} and {upstream} have diverged, so qaren update would refuse to pull; nothing was changed"),
                format!("rebase or reset {branch} onto {upstream} (git fetch && git rebase '@{{upstream}}'), then rerun qaren update"),
            ));
        }
        // update pulls before it builds, so when behind the build it would install is the new HEAD.
        let behind = self.report.outcome == UpdateOutcome::UpdateAvailable;
        let began = Instant::now();
        let incomplete = runtime::incomplete(self.home, version);
        self.report.installed = Some(incomplete.is_none());
        match incomplete {
            None => self.stage(
                "verify",
                StageStatus::Passed,
                format!(
                    "runtime complete at {}",
                    runtime::runtime_dir(self.home, version).display()
                ),
                Vec::new(),
                ms(began),
            ),
            Some(why) => self.stage(
                "verify",
                StageStatus::Notice,
                format!("this commit's build is not installed: {why}"),
                vec![if behind {
                    "qaren update pulls the upstream commits, then builds and installs the result"
                } else {
                    "qaren update builds and installs it"
                }
                .to_string()],
                ms(began),
            ),
        }
        let began = Instant::now();
        let link = runtime::observe_link(
            self.env.path_env.as_deref(),
            &runtime::binary(self.home, version),
            self.report.installed == Some(true),
            behind,
            self.env.home_dir.as_deref(),
        );
        self.link_stage(&link, ms(began));
        self.report.link = Some(link);
        Ok(())
    }

    fn link_stage(&mut self, link: &LinkSummary, took: Option<u64>) {
        let (status, summary, details) = present::link_stage(link);
        self.stage("link", status, summary, details, took);
    }

    /// The link result after the installer ran: what the installer did, read against the qaren
    /// PATH finds now. A link it wrote that PATH does not reach is kept as `written` beside it.
    fn settle_link(&self, installer: Option<LinkSummary>, binary: &Path) -> LinkSummary {
        // Only a build whose runtime passed the completeness check reaches here.
        let observed = runtime::observe_link(
            self.env.path_env.as_deref(),
            binary,
            true,
            false,
            self.env.home_dir.as_deref(),
        );
        match installer {
            Some(failed) if failed.status == LinkStatus::Failed => LinkSummary {
                hint: failed.hint.or(observed.hint),
                ..failed
            },
            // The written link is the result only when it is the qaren PATH finds first; another
            // entry that runs the same binary is not the link this run wrote.
            Some(linked) if linked.status == LinkStatus::Linked => {
                if observed.status == LinkStatus::Current && observed.path == linked.path {
                    LinkSummary {
                        status: LinkStatus::Linked,
                        target: linked.target.or(observed.target),
                        ..observed
                    }
                } else {
                    LinkSummary {
                        written: linked.path,
                        ..observed
                    }
                }
            }
            // The installer left the path it would write alone, and PATH finds another qaren:
            // both facts are named.
            Some(kept)
                if kept.status == LinkStatus::Kept
                    && kept.path.is_some()
                    && kept.path != observed.path =>
            {
                let hint = match (kept.hint, observed.hint.clone()) {
                    (Some(k), Some(o)) => Some(format!("{k}; {o}")),
                    (k, o) => k.or(o),
                };
                LinkSummary { hint, ..observed }
            }
            _ => observed,
        }
    }

    /// `--link` on an installed build: the checkout's own ensure-qaren.sh links it, with the same
    /// protections as an install, through a manifest naming that build. It finds the runtime
    /// complete and reuses it; a missing tarball path keeps it from building or downloading.
    fn link_only(
        &mut self,
        version: &str,
        sha: &str,
        binary: &Path,
    ) -> Result<LinkSummary, UpdateError> {
        let began = Instant::now();
        self.say(&present::started(
            "link",
            "ensure-qaren.sh --install --link on the installed build",
        ));
        let failed = |hint: String| LinkSummary {
            status: LinkStatus::Failed,
            path: self
                .env
                .home_dir
                .as_ref()
                .map(|h| h.join(".local").join("bin").join("qaren")),
            target: None,
            written: None,
            hint: Some(hint),
        };
        let mut stopped = None;
        let outcome = (|| -> Result<LinkSummary, String> {
            let logs = logs_dir(self.home).map_err(|e| e.detail)?;
            let work = logs.join(format!("update-{}-link", stamp()));
            {
                use std::os::unix::fs::DirBuilderExt;
                std::fs::DirBuilder::new()
                    .mode(0o700)
                    .create(&work)
                    .map_err(|e| format!("cannot create {}: {e}", work.display()))?;
            }
            let result = (|| {
                let scripts = work.join("plugin").join("scripts");
                std::fs::create_dir_all(&scripts).map_err(|e| e.to_string())?;
                std::fs::copy(
                    self.cwd.join(PLUGIN_INSTALLER),
                    scripts.join("ensure-qaren.sh"),
                )
                .map_err(|e| format!("cannot read {PLUGIN_INSTALLER}: {e}"))?;
                let manifest = serde_json::json!({
                    "version": version,
                    "assets": { "qaren": { (HOST_PLATFORM): {
                        "name": format!("qaren-{version}-{HOST_PLATFORM}.tar.gz"),
                        "sha256": sha,
                        "bytes": 1,
                    }}},
                });
                std::fs::write(
                    work.join("plugin/runner-manifest.json"),
                    manifest.to_string(),
                )
                .map_err(|e| e.to_string())?;
                let report = work.join("install-report.json");
                private_file(&report).map_err(|e| e.to_string())?;
                let script = scripts.join("ensure-qaren.sh");
                let absent = work.join("no-tarball");
                let done = run_bounded(
                    "bash",
                    &[
                        &script.to_string_lossy(),
                        "--install",
                        "--link",
                        "--from-file",
                        &absent.to_string_lossy(),
                    ],
                    Some(self.cwd),
                    &[("QAREN_INSTALL_REPORT", &report.to_string_lossy())],
                    LINK_DEADLINE,
                )
                .map_err(|e| match e {
                    RunError::TimedOut => "ensure-qaren.sh did not finish in time".to_string(),
                    RunError::Spawn(e) => format!("bash could not run: {e}"),
                    RunError::Cancelled(reason) => {
                        stopped = Some(reason.clone());
                        format!("ensure-qaren.sh was stopped: {reason}")
                    }
                })?;
                if !done.success {
                    let last = tail(&done.stderr, 1).pop().unwrap_or_default();
                    return Err(format!("ensure-qaren.sh refused: {last}"));
                }
                let text = std::fs::read_to_string(&report).unwrap_or_default();
                runtime::read_install_report(&text)
                    .and_then(|r| r.link)
                    .ok_or_else(|| "ensure-qaren.sh reported no link".to_string())
            })();
            let _ = std::fs::remove_dir_all(&work);
            result
        })();
        let link = match outcome {
            Ok(written) => self.settle_link(Some(written), binary),
            Err(why) => failed(shown(&why, 300)),
        };
        self.link_stage(&link, ms(began));
        match stopped {
            Some(reason) => Err(cancelled("linking", &reason)),
            None => Ok(link),
        }
    }

    /// Runs the checkout's source installer, logging its output under the project's log policy and
    /// timing its phases; success is reported only once the installed runtime checks out.
    fn build(&mut self, why: &str, version: &str) -> Result<Built, UpdateError> {
        let logs = logs_dir(self.home)?;
        let stamp = stamp();
        let log_path = logs.join(format!("update-{stamp}.log"));
        let report_path = logs.join(format!("update-{stamp}.install-report.json"));
        let mut log = crate::exec::log::CommandLog::create(&log_path).map_err(|e| {
            UpdateError::new(
                ErrorKind::HomeUnavailable,
                format!(
                    "cannot create {}: {e}; nothing was built",
                    log_path.display()
                ),
                "check the QaReN home's logs directory, then rerun qaren update",
            )
        })?;
        // Only a report file this run created is handed out, read or removed.
        let report_owned = private_file(&report_path).is_ok().then_some(report_path);
        let drop_report = |owned: &Option<PathBuf>| {
            if let Some(path) = owned {
                let _ = std::fs::remove_file(path);
            }
        };

        let began = Instant::now();
        self.say(&present::started(
            "build",
            &format!("{INSTALLER} ({why}); log {}", log_path.display()),
        ));
        let mut installer = Command::new("bash");
        installer.arg(INSTALLER);
        if self.options.link {
            installer.arg("--link");
        }
        match &report_owned {
            Some(path) => installer.env("QAREN_INSTALL_REPORT", path),
            None => installer.env_remove("QAREN_INSTALL_REPORT"),
        };
        crate::redact::scrub_secret_env(&mut installer, "", &[]);
        for key in CLONE_SELECTING_ENV {
            installer.env_remove(key);
        }
        let spawned = {
            use std::os::unix::process::CommandExt;
            installer
                .current_dir(self.cwd)
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .process_group(0)
                .spawn()
        };
        let mut child = match spawned {
            Ok(child) => child,
            Err(e) => {
                drop_report(&report_owned);
                drop(log);
                let _ = std::fs::remove_file(&log_path);
                self.stage(
                    "build",
                    StageStatus::Failed,
                    format!("could not run {INSTALLER}"),
                    Vec::new(),
                    ms(began),
                );
                return Err(UpdateError::new(
                    ErrorKind::BuildFailed,
                    format!(
                        "bash could not start {INSTALLER}: {}; nothing was installed",
                        shown(&e.to_string(), MAX_LINE)
                    ),
                    "check that bash is installed, then rerun qaren update",
                ));
            }
        };
        let pid = child.id() as i32;
        let mut closed_early = 0;
        // A bounded queue: a reader blocks, and so does the installer behind its pipe, until the
        // loop below has logged what came before, so memory stays bounded however fast it writes.
        let (sender, events) = std::sync::mpsc::sync_channel::<Stream>(READ_QUEUE);
        // Both pipes are read to their end on their own threads. Neither thread is joined: a
        // helper left holding a pipe keeps its reader waiting only until the group is killed.
        let pipes: [(Option<Box<dyn Read + Send>>, bool); 2] = [
            (child.stdout.take().map(|p| Box::new(p) as _), true),
            (child.stderr.take().map(|p| Box::new(p) as _), false),
        ];
        for (pipe, out) in pipes {
            let Some(mut pipe) = pipe else {
                closed_early += 1;
                continue;
            };
            let sender = sender.clone();
            std::thread::spawn(move || {
                let mut buf = [0u8; 8192];
                while let Ok(n) = pipe.read(&mut buf) {
                    let chunk = buf[..n].to_vec();
                    let event = if out {
                        Stream::Out(chunk)
                    } else {
                        Stream::Err(chunk)
                    };
                    if n == 0 || sender.send(event).is_err() {
                        break;
                    }
                }
                let _ = sender.send(Stream::Closed);
            });
        }
        drop(sender);
        let mut output = BuildOutput::default();
        let mut printed: Vec<u8> = Vec::new();
        let mut log_error: Option<std::io::Error> = None;
        let mut closed = closed_early;
        macro_rules! take {
            ($event:expr) => {
                match $event {
                    Stream::Err(chunk) => {
                        if log_error.is_none() {
                            log_error = log.write(&chunk).err();
                        }
                        for line in output.lines(&chunk) {
                            let hidden = hidden(&log, &log_error);
                            self.build_line(&line, &mut output, hidden, began);
                        }
                    }
                    Stream::Out(chunk) => {
                        let room = STDOUT_KEPT.saturating_sub(printed.len());
                        printed.extend_from_slice(&chunk[..chunk.len().min(room)]);
                    }
                    Stream::Closed => closed += 1,
                }
            };
        }
        let mut exited_at: Option<Instant> = None;
        let mut stop: Option<(String, Instant)> = None;
        let mut lingering = false;
        // Set when the kernel will not say whether the installer exited, for example because it
        // is no longer this process's child: its group id is then no longer proven to be ours.
        let mut unobservable: Option<std::io::Error> = None;
        loop {
            if let Ok(event) = events.recv_timeout(Duration::from_millis(50)) {
                take!(event);
            }
            // Observed before any signal: a group whose leader cannot be observed is no longer
            // proven to be ours and gets none.
            if exited_at.is_none() {
                match crate::exec::exited_unreaped(pid) {
                    Ok(true) => exited_at = Some(Instant::now()),
                    Ok(false) => {}
                    Err(e) => {
                        unobservable = Some(e);
                        break;
                    }
                }
            }
            // A stop asks the whole group to end with SIGTERM first, so the installers' own traps
            // can put a replaced runtime back and remove their temporary folders.
            if stop.is_none() {
                if let Some(reason) = process::stop_reason() {
                    unsafe { libc::kill(-pid, libc::SIGTERM) };
                    stop = Some((reason, Instant::now()));
                }
            }
            if closed == 2 && exited_at.is_some() {
                break;
            }
            // A helper the installer left behind still holds a pipe: it gets this long, then its group ends.
            if exited_at.is_some_and(|at| at.elapsed() >= DRAIN_AFTER_EXIT) {
                lingering = closed < 2;
                break;
            }
            if stop
                .as_ref()
                .is_some_and(|(_, at)| at.elapsed() >= STOP_GRACE)
            {
                break;
            }
        }
        let status = if unobservable.is_none() {
            // The installer is not yet reaped, so its group id still names only its own processes.
            unsafe { libc::kill(-pid, libc::SIGKILL) };
            child.wait()
        } else {
            // Never signal a group this process no longer holds, and never block on it.
            child
                .try_wait()
                .and_then(|s| s.ok_or_else(|| std::io::Error::other("still running")))
        };
        // What the readers already took from the pipes is still queued; it belongs in the log.
        let settle = Instant::now() + Duration::from_secs(1);
        while closed < 2 {
            match events.recv_timeout(settle.saturating_duration_since(Instant::now())) {
                Ok(event) => take!(event),
                Err(_) => break,
            }
        }
        if let Some(line) = output.rest() {
            let hidden = hidden(&log, &log_error);
            self.build_line(&line, &mut output, hidden, began);
        }
        if log_error.is_none() {
            log_error = log.finish().err();
        }
        let report_text = match &report_owned {
            Some(path) => std::fs::read_to_string(path).unwrap_or_default(),
            None => String::new(),
        };
        drop_report(&report_owned);
        drop(log);
        // A log that could not be written whole is not offered as the record of this build.
        let kept_log = match &log_error {
            None => Some(log_path.clone()),
            Some(_) => {
                let _ = std::fs::remove_file(&log_path);
                None
            }
        };
        let log_note: Vec<String> = log_error
            .as_ref()
            .map(|e| {
                format!("the build log could not be written ({e}), so its output is not shown")
            })
            .into_iter()
            .collect();
        let total = began.elapsed().as_millis() as u64;
        let marks = &output.marks;
        let phase = marks.failed_phase();
        // ensure-qaren.sh changes nothing before its install phase, apart from healing an earlier
        // interrupted install, which puts the previous runtime back.
        let state = match phase {
            "install" => "the installer stopped while replacing the runtime; qaren update --force repairs it",
            "link" => "the runtime was installed, but linking did not finish; qaren update --link retries it",
            _ => "nothing was installed",
        };
        let mut log_note = log_note;
        if lingering {
            log_note.push(format!(
                "a process the installer started still held its output {} s after it exited, so its group was stopped",
                DRAIN_AFTER_EXIT.as_secs()
            ));
        }
        if let Some(e) = unobservable {
            self.stage(
                phase,
                StageStatus::Failed,
                format!("{INSTALLER} could not be observed: {e}"),
                log_note.clone(),
                Some(marks.since_phase_start(phase, total)),
            );
            return Err(UpdateError {
                tail: output.tail(),
                log: kept_log,
                ..UpdateError::new(
                    ErrorKind::BuildFailed,
                    format!(
                        "qaren update lost track of {INSTALLER} (process {pid}: {}) during {phase}, so it did not stop its process group; it may still be running",
                        shown(&e.to_string(), MAX_LINE)
                    ),
                    format!("check that no process shows {pid} in the PGID column of `ps -A -o pid= -o pgid= -o stat=`, then rerun qaren update"),
                )
            });
        }
        if let Some((reason, _)) = stop {
            self.stage(
                phase,
                StageStatus::Failed,
                format!("stopped: {}", shown(&reason, MAX_LINE)),
                log_note.clone(),
                Some(marks.since_phase_start(phase, total)),
            );
            return Err(UpdateError {
                tail: output.tail(),
                log: kept_log,
                ..UpdateError::new(
                    ErrorKind::Cancelled,
                    format!(
                        "qaren update stopped during {phase} ({}); {state}",
                        shown(&reason, MAX_LINE)
                    ),
                    "rerun qaren update when you are ready",
                )
            });
        }
        let succeeded = status.as_ref().is_ok_and(|s| s.success());
        if !succeeded {
            let code = match &status {
                Ok(s) => s.code().map_or("was stopped by a signal".to_string(), |c| {
                    format!("exited with code {c}")
                }),
                Err(e) => format!("could not be waited for: {e}"),
            };
            self.stage(
                phase,
                StageStatus::Failed,
                format!("{INSTALLER} {code}"),
                log_note.clone(),
                Some(marks.since_phase_start(phase, total)),
            );
            return Err(UpdateError {
                tail: output.tail(),
                log: kept_log,
                ..UpdateError::new(
                    ErrorKind::BuildFailed,
                    format!("the source build failed during {phase}; {state}"),
                    match &log_error {
                        None => "read the log, or rerun qaren update --verbose to watch the build".to_string(),
                        Some(_) => format!(
                            "check free disk space and that {} is writable, then rerun qaren update",
                            logs.display()
                        ),
                    },
                )
            });
        }
        let installed = runtime::read_install_report(&report_text).unwrap_or_default();
        let expected = runtime::binary(self.home, version);
        let printed = String::from_utf8_lossy(&printed).trim().to_string();
        let record = runtime::build_record(self.home, version);
        let incomplete = runtime::incomplete(self.home, version);
        let same_file = |path: &Path| match (
            std::fs::canonicalize(path),
            std::fs::canonicalize(&expected),
        ) {
            (Ok(a), Ok(b)) => a == b,
            _ => false,
        };
        // What the installer said it installed must be this commit's runtime, as read from disk.
        let disagreement = if record.is_none() {
            Some((
                ErrorKind::NoBuildRecord,
                "the installer exited 0 without a build record".to_string(),
                format!(
                    "the installer finished but left no build record at {}",
                    runtime::runtime_dir(self.home, version)
                        .join(runtime::RECORD)
                        .display()
                ),
            ))
        } else if let Some(why) = &incomplete {
            Some((
                ErrorKind::InstallIncomplete,
                format!("the installed runtime is incomplete: {why}"),
                format!(
                    "the installer finished but {} is incomplete: {why}",
                    runtime::runtime_dir(self.home, version).display()
                ),
            ))
        } else if let Some(named) = installed.version.as_deref().filter(|v| *v != version) {
            Some((
                ErrorKind::InstallIncomplete,
                format!("the installer reported version {}", shown(named, MAX_LINE)),
                format!(
                    "the installer reported {} instead of {version}",
                    shown(named, MAX_LINE)
                ),
            ))
        } else if let Some(path) = installed
            .binary
            .as_deref()
            .into_iter()
            .chain((!printed.is_empty()).then(|| Path::new(printed.as_str())))
            .find(|p| !same_file(p))
        {
            Some((
                ErrorKind::InstallIncomplete,
                "the installer named another binary".to_string(),
                format!(
                    "the installer named {} instead of {}",
                    shown(&path.display().to_string(), MAX_LINE),
                    expected.display()
                ),
            ))
        } else if let Some(sha) = installed
            .artifact
            .as_ref()
            .map(|a| a.sha256.as_str())
            .filter(|sha| Some(*sha) != record.as_deref())
        {
            Some((
                ErrorKind::InstallIncomplete,
                "the installer verified another tarball".to_string(),
                format!(
                    "the installer verified sha256 {}… but the build record holds another digest",
                    sha.chars().take(12).collect::<String>()
                ),
            ))
        } else {
            None
        };
        if let Some((kind, summary, detail)) = disagreement {
            self.stage(
                "install",
                StageStatus::Failed,
                summary,
                log_note,
                Some(marks.since_phase_start("install", total)),
            );
            return Err(UpdateError {
                tail: output.tail(),
                log: kept_log,
                ..UpdateError::new(
                    kind,
                    detail,
                    "rerun qaren update --force; if it repeats, report it with this output",
                )
            });
        }
        let record = record.unwrap_or_default();
        let keep_log = self.options.verbose && kept_log.is_some();
        if !keep_log {
            if let Some(path) = &kept_log {
                let _ = std::fs::remove_file(path);
            }
        }
        let mut build_details = log_note;
        if keep_log {
            build_details.push(format!("log: {}", log_path.display()));
        }
        self.stage(
            "build",
            StageStatus::Passed,
            "dependencies, qaren-core, release CLI and tarball".into(),
            build_details,
            Some(marks.build_ms(total)),
        );
        let reused = marks.reused || installed.artifact.as_ref().is_some_and(|a| !a.verified);
        if reused {
            self.stage(
                "verify",
                StageStatus::Skipped,
                "reused: this build was already installed with the same digest".into(),
                vec![format!(
                    "build sha256 {}…",
                    record.chars().take(12).collect::<String>()
                )],
                None,
            );
            self.stage(
                "install",
                StageStatus::Skipped,
                format!("reused {}", expected.display()),
                Vec::new(),
                None,
            );
        } else {
            match &installed.artifact {
                Some(artifact) => {
                    let (summary, details) = present::verify_summary(artifact);
                    self.stage(
                        "verify",
                        StageStatus::Passed,
                        summary,
                        details,
                        marks.verify_ms(),
                    );
                }
                None => self.stage(
                    "verify",
                    StageStatus::Notice,
                    "the installer verified the tarball but sent no figures".into(),
                    Vec::new(),
                    None,
                ),
            }
            self.stage(
                "install",
                StageStatus::Passed,
                expected.display().to_string(),
                Vec::new(),
                marks.install_ms(),
            );
        }
        let link = self.settle_link(installed.link.clone(), &expected);
        self.link_stage(&link, marks.link_ms(total));
        self.report.link = Some(link);
        self.report.artifact = installed.artifact.clone();
        Ok(Built {
            binary: Some(expected),
            record,
        })
    }

    /// One line of installer stderr: phase marks, the failure tail and, with --verbose, the terminal.
    /// Output the log does not keep, withheld for private key material or lost to a write error,
    /// is not shown either; `hidden` says why.
    fn build_line(
        &mut self,
        raw: &str,
        output: &mut BuildOutput,
        hidden: Option<&'static str>,
        began: Instant,
    ) {
        let clean = crate::redact::redact_secrets(raw.trim_end_matches('\r'));
        output.marks.see(&clean, began);
        if let Some(why) = hidden {
            output.withheld.get_or_insert(why);
            return;
        }
        if self.options.verbose {
            let line = crate::report::term_safe(&clean);
            self.say(&format!("    │ {line}\n"));
        }
        if !clean.trim().is_empty() {
            output.last.push_back(clean);
            if output.last.len() > TAIL_LINES {
                output.last.pop_front();
            }
        }
    }
}

/// One read from the installer's pipes.
enum Stream {
    Out(Vec<u8>),
    Err(Vec<u8>),
    Closed,
}

const LOG_UNWRITABLE: &str = "build output withheld: the build log could not be written";

/// Why installer output may not be shown: the log withheld it, or the log could not keep it.
fn hidden(
    log: &crate::exec::log::CommandLog,
    error: &Option<std::io::Error>,
) -> Option<&'static str> {
    if log.withheld() {
        Some(crate::redact::PRIVATE_KEY_WITHHELD)
    } else if error.is_some() {
        Some(LOG_UNWRITABLE)
    } else {
        None
    }
}

/// What a successful build left: the binary the installer named and its verified build record.
struct Built {
    binary: Option<PathBuf>,
    record: String,
}

/// Installer stderr split into lines, with the phase marks and the last lines kept for a failure.
#[derive(Default)]
struct BuildOutput {
    pending: Vec<u8>,
    marks: Marks,
    last: std::collections::VecDeque<String>,
    withheld: Option<&'static str>,
}

impl BuildOutput {
    /// The complete lines in `chunk`; a line longer than MAX_SHOWN_LINE keeps only its start.
    fn lines(&mut self, chunk: &[u8]) -> Vec<String> {
        let mut lines = Vec::new();
        for &byte in chunk {
            if byte == b'\n' {
                lines
                    .push(String::from_utf8_lossy(&std::mem::take(&mut self.pending)).into_owned());
            } else if self.pending.len() < MAX_SHOWN_LINE {
                self.pending.push(byte);
            }
        }
        lines
    }

    fn rest(&mut self) -> Option<String> {
        (!self.pending.is_empty())
            .then(|| String::from_utf8_lossy(&std::mem::take(&mut self.pending)).into_owned())
    }

    fn tail(&self) -> Vec<String> {
        if let Some(why) = self.withheld {
            return vec![why.to_string()];
        }
        self.last.iter().map(|l| shown(l, MAX_LINE)).collect()
    }
}

/// When the installer's own progress lines arrived, splitting one script into timed phases.
#[derive(Default)]
struct Marks {
    build_end: Option<u64>,
    verify_end: Option<u64>,
    install_end: Option<u64>,
    /// The installer found this build already installed and reused it.
    reused: bool,
}

impl Marks {
    fn see(&mut self, line: &str, began: Instant) {
        let now = began.elapsed().as_millis() as u64;
        let reuse = line.contains("is already installed and verified at");
        if reuse {
            self.reused = true;
        }
        if self.build_end.is_none() && (line.starts_with("qaren: installing v") || reuse) {
            self.build_end = Some(now);
        } else if line.starts_with("qaren: verified ") {
            self.verify_end = Some(now);
        } else if line.starts_with("qaren: installed ") {
            self.install_end = Some(now);
        }
    }

    fn build_ms(&self, total: u64) -> u64 {
        self.build_end.unwrap_or(total)
    }

    fn verify_ms(&self) -> Option<u64> {
        Some(self.verify_end?.saturating_sub(self.build_end?))
    }

    fn install_ms(&self) -> Option<u64> {
        Some(self.install_end?.saturating_sub(self.verify_end?))
    }

    /// Linking is the installer's last step: from its install line, or from its reuse line when
    /// it found this build already installed, to its exit.
    fn link_ms(&self, total: u64) -> Option<u64> {
        Some(total.saturating_sub(self.install_end.or(self.build_end)?))
    }

    /// How long the failed `phase` ran: from its start mark to `total`.
    fn since_phase_start(&self, phase: &str, total: u64) -> u64 {
        let start = match phase {
            "link" => self.install_end.or(self.build_end),
            "install" => self.verify_end.or(self.build_end),
            "verify" => self.build_end,
            _ => None,
        };
        total.saturating_sub(start.unwrap_or(0))
    }

    /// The phase the installer was in when it stopped, from its last progress line. After its
    /// install line, or its line reusing an installed build, only linking is left.
    fn failed_phase(&self) -> &'static str {
        if self.install_end.is_some() || self.reused {
            "link"
        } else if self.verify_end.is_some() {
            "install"
        } else if self.build_end.is_some() {
            "verify"
        } else {
            "build"
        }
    }
}

#[derive(Debug, Default, PartialEq, Eq)]
struct DirtyCounts {
    staged: usize,
    modified: usize,
    untracked: usize,
}

impl DirtyCounts {
    /// Counts `git status --porcelain` (v1) lines; a file staged and then edited counts in both.
    fn read(porcelain: &str) -> Self {
        let mut counts = DirtyCounts::default();
        for line in porcelain.lines() {
            let mut chars = line.chars();
            let (Some(x), Some(y)) = (chars.next(), chars.next()) else {
                continue;
            };
            if x == '?' {
                counts.untracked += 1;
                continue;
            }
            if x != ' ' {
                counts.staged += 1;
            }
            if y != ' ' {
                counts.modified += 1;
            }
        }
        counts
    }

    fn is_clean(&self) -> bool {
        *self == DirtyCounts::default()
    }

    fn describe(&self) -> String {
        [
            (self.staged, "staged"),
            (self.modified, "modified"),
            (self.untracked, "untracked"),
        ]
        .into_iter()
        .filter(|(n, _)| *n > 0)
        .map(|(n, what)| format!("{n} {what}"))
        .collect::<Vec<_>>()
        .join(", ")
    }
}

fn plugin_version(cwd: &Path) -> Result<String, UpdateError> {
    let manifest = cwd.join(PLUGIN_MANIFEST);
    std::fs::read_to_string(&manifest)
        .ok()
        .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
        .and_then(|json| json.get("version")?.as_str().map(str::to_string))
        .filter(|v| release::Version::parse(v).is_some())
        .ok_or_else(|| {
            UpdateError::new(
                ErrorKind::NoVersion,
                format!("no plugin version in {}", manifest.display()),
                "check that this is a QaReN checkout, then rerun qaren update",
            )
        })
}

/// Commits in `from..to`, with the newest subjects.
fn changes(cwd: &Path, from: &str, to: &str) -> ChangeSummary {
    let range = format!("{from}..{to}");
    // An unread count stays unknown rather than reading as zero.
    let commits = git_value(cwd, &["rev-list", "--count", &range]).and_then(|n| n.parse().ok());
    let subjects = git_value(
        cwd,
        &[
            "log",
            "--format=%h %s",
            &format!("-n{MAX_SUBJECTS}"),
            &range,
        ],
    )
    .unwrap_or_default()
    .lines()
    .map(|line| shown(line, MAX_LINE))
    .collect();
    ChangeSummary { commits, subjects }
}

fn subject_lines(changes: &ChangeSummary) -> Vec<String> {
    let mut lines: Vec<String> = changes.subjects.iter().map(|s| format!("· {s}")).collect();
    let more = changes
        .commits
        .map_or(0, |n| n.saturating_sub(changes.subjects.len()));
    if more > 0 {
        lines.push(format!("· … and {more} more"));
    }
    lines
}

fn tail(stderr: &str, n: usize) -> Vec<String> {
    let lines: Vec<&str> = stderr.lines().filter(|l| !l.trim().is_empty()).collect();
    lines[lines.len().saturating_sub(n)..]
        .iter()
        .map(|l| shown(l, MAX_LINE))
        .collect()
}

fn pull_error(stderr: &str, branch: &str, upstream: &str) -> UpdateError {
    let lower = stderr.to_lowercase();
    let lines = tail(stderr, 3);
    let error = if lower.contains("not possible to fast-forward")
        || lower.contains("diverge")
        || lower.contains("non-fast-forward")
        || lower.contains("need to specify how to reconcile")
    {
        UpdateError::new(
            ErrorKind::Diverged,
            format!("{branch} and {upstream} have diverged, so git pull --ff-only stopped; nothing was installed"),
            format!("rebase or reset {branch} onto {upstream} (git fetch && git rebase '@{{upstream}}'), then rerun qaren update"),
        )
    } else if lower.contains("could not resolve host")
        || lower.contains("unable to access")
        || lower.contains("could not read from remote")
        || lower.contains("connection")
        || lower.contains("does not appear to be a git repository")
    {
        UpdateError::new(
            ErrorKind::RemoteUnreachable,
            format!("git pull --ff-only could not reach the remote of {upstream}; nothing was installed"),
            "check your network and access to the remote (git fetch), then rerun qaren update",
        )
    } else {
        UpdateError::new(
            ErrorKind::GitFailed,
            "git pull --ff-only failed; nothing was installed",
            "read git's message above, fix the checkout, then rerun qaren update",
        )
    };
    UpdateError {
        tail: lines,
        ..error
    }
}

#[cfg(test)]
mod tests;
