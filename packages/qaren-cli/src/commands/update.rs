//! `qaren update`: in a QaReN checkout, preflight → pull → build → verify → install → link;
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
    git, git_value, git_write, run_bounded, RunError, LOCAL_GIT_DEADLINE, PULL_DEADLINE,
    REMOTE_READ_DEADLINE,
};
use release::ReleasePort;

pub(crate) const INSTALLER: &str = "scripts/install-qaren-from-source.sh";
pub(crate) const PLUGIN_MANIFEST: &str = "packages/qaren-plugin/.claude-plugin/plugin.json";
const PLUGIN_INSTALLER: &str = "packages/qaren-plugin/scripts/ensure-qaren.sh";
// The installer names a source build with the same command: <release>-dev.<commit>.
pub(crate) const DEV_COMMIT: [&str; 3] = ["rev-parse", "--short=12", "HEAD"];
// Build output lines kept for a failure's tail.
const TAIL_LINES: usize = 5;
// A longer build output line is cut for display; the log applies its own 64 KiB rule.
const MAX_SHOWN_LINE: usize = 4096;
// After the installer exits, a helper still holding its stderr gets this long before its group is killed.
const DRAIN_AFTER_EXIT: Duration = Duration::from_secs(2);
const LINK_DEADLINE: Duration = Duration::from_secs(60);

pub(crate) fn dev_version(release: &str, commit: &str) -> String {
    format!("{release}-dev.{commit}")
}

/// What `qaren update` reads from its surroundings, so tests answer without a network or a PATH.
pub struct Environment<'a> {
    pub release: &'a dyn ReleasePort,
    /// This binary's version, compared with the latest release outside a checkout.
    pub current_version: &'a str,
    pub current_binary: Option<PathBuf>,
    /// QAREN_OFFLINE=1: the latest release is not read.
    pub offline: bool,
    pub path_env: Option<OsString>,
    pub home_dir: Option<PathBuf>,
}

fn mode_of(cwd: &Path) -> UpdateMode {
    if cwd.join(INSTALLER).is_file() {
        UpdateMode::Source
    } else {
        UpdateMode::Release
    }
}

/// The report for a QaReN home that cannot be used, so `--json` still answers with one document.
pub fn home_refusal(cwd: &Path, home: PathBuf, detail: &str) -> UpdateReport {
    let mut report = UpdateReport::new(mode_of(cwd), home);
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
    let mode = mode_of(cwd);
    let mut run = Run {
        report: UpdateReport::new(mode, home.to_path_buf()),
        out,
        options,
        cwd,
        home,
        env,
    };
    let result = match mode {
        UpdateMode::Source => run.source(),
        UpdateMode::Release => {
            run.release();
            Ok(())
        }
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

/// Whether the child `pid` has exited, asked without collecting it: until it is reaped its process
/// group cannot be reused, so killing that group stays safe.
fn has_exited(pid: i32) -> bool {
    let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
    let answered = unsafe {
        libc::waitid(
            libc::P_PID,
            pid as libc::id_t,
            &mut info,
            libc::WEXITED | libc::WNOHANG | libc::WNOWAIT,
        )
    };
    answered == 0 && info.si_signo == libc::SIGCHLD && unsafe { info.si_pid() } == pid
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

    fn release(&mut self) {
        self.report.before = Some(Snapshot {
            version: self.env.current_version.to_string(),
            commit: None,
            branch: None,
            binary: self.env.current_binary.clone(),
            build_sha256: None,
        });
        let header = present::header(&self.report);
        self.say(&header);
        let began = Instant::now();
        let check = release::check(self.env.current_version, self.env.offline, self.env.release);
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
        let short = git_value(self.cwd, &DEV_COMMIT).ok_or_else(refuse)?;
        let full = git_value(self.cwd, &["rev-parse", "HEAD"]).ok_or_else(refuse)?;
        Ok((short, full))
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
                format!("set one with git branch --set-upstream-to=origin/{branch}, then rerun qaren update"),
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
                format!("set one with git branch --set-upstream-to=origin/{branch}, then rerun"),
            ));
        };
        // ls-remote reads the remote without writing a ref or an object here.
        let tip = if remote == "." {
            git_value(
                self.cwd,
                &["rev-parse", "--verify", "--end-of-options", &merge],
            )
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
                format!("rebase or reset {branch} onto {upstream} (git rebase {upstream}), then rerun qaren update"),
            ));
        }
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
                vec!["qaren update builds and installs it".to_string()],
                ms(began),
            ),
        }
        let began = Instant::now();
        let link = runtime::observe_link(
            self.env.path_env.as_deref(),
            &runtime::binary(self.home, version),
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
        let observed = runtime::observe_link(
            self.env.path_env.as_deref(),
            binary,
            self.env.home_dir.as_deref(),
        );
        match installer {
            Some(failed) if failed.status == LinkStatus::Failed => LinkSummary {
                hint: failed.hint.or(observed.hint),
                ..failed
            },
            Some(linked) if linked.status == LinkStatus::Linked => {
                if observed.status == LinkStatus::Current {
                    LinkSummary {
                        status: LinkStatus::Linked,
                        ..observed
                    }
                } else {
                    LinkSummary {
                        written: linked.path,
                        ..observed
                    }
                }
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
                    "assets": { "qaren": { "darwin-arm64": {
                        "name": format!("qaren-{version}-darwin-arm64.tar.gz"),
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
        let (sender, events) = std::sync::mpsc::channel::<Stream>();
        // Both pipes are read to their end on their own threads; only the first 64 KiB of stdout,
        // which names the binary, is kept. Neither thread is joined: a helper left holding a pipe
        // keeps its reader waiting only until the group is killed below.
        if let Some(mut pipe) = child.stdout.take() {
            let sender = sender.clone();
            std::thread::spawn(move || {
                let mut buf = [0u8; 8192];
                while let Ok(n) = pipe.read(&mut buf) {
                    if n == 0 || sender.send(Stream::Out(buf[..n].to_vec())).is_err() {
                        break;
                    }
                }
                let _ = sender.send(Stream::Closed);
            });
        }
        if let Some(mut pipe) = child.stderr.take() {
            let sender = sender.clone();
            std::thread::spawn(move || {
                let mut buf = [0u8; 8192];
                while let Ok(n) = pipe.read(&mut buf) {
                    if n == 0 || sender.send(Stream::Err(buf[..n].to_vec())).is_err() {
                        break;
                    }
                }
                let _ = sender.send(Stream::Closed);
            });
        }
        let mut output = BuildOutput::default();
        let mut printed: Vec<u8> = Vec::new();
        let mut log_error: Option<std::io::Error> = None;
        let mut closed = 0;
        let mut exited_at: Option<Instant> = None;
        let mut stop: Option<String> = None;
        loop {
            match events.recv_timeout(Duration::from_millis(50)) {
                Ok(Stream::Err(chunk)) => {
                    if log_error.is_none() {
                        log_error = log.write(&chunk).err();
                    }
                    for line in output.lines(&chunk) {
                        let hidden = hidden(&log, &log_error);
                        self.build_line(&line, &mut output, hidden, began);
                    }
                }
                Ok(Stream::Out(chunk)) => {
                    let room = (64 * 1024usize).saturating_sub(printed.len());
                    printed.extend_from_slice(&chunk[..chunk.len().min(room)]);
                }
                Ok(Stream::Closed) => closed += 1,
                Err(_) => {}
            }
            if let Some(reason) = process::stop_reason() {
                stop = Some(reason);
                break;
            }
            if exited_at.is_none() && has_exited(pid) {
                exited_at = Some(Instant::now());
            }
            // Both pipes ended and the installer exited: all of its output is in.
            if closed == 2 && exited_at.is_some() {
                break;
            }
            // A helper the installer left behind still holds a pipe: it gets this long, then its group ends.
            if exited_at.is_some_and(|at| at.elapsed() >= DRAIN_AFTER_EXIT) {
                break;
            }
        }
        // The installer is not yet reaped, so its group id still names only its own processes.
        unsafe { libc::kill(-pid, libc::SIGKILL) };
        let status = child.wait();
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
        let state = if phase == "install" {
            "the installer stopped while replacing the runtime; qaren update --force repairs it"
        } else {
            "nothing was installed"
        };
        if let Some(reason) = stop {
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
                    "read the log, or rerun qaren update --verbose to watch the build",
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
                Some(total),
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
            "install" => self.verify_end,
            "verify" => self.build_end,
            _ => None,
        };
        total.saturating_sub(start.unwrap_or(0))
    }

    fn failed_phase(&self) -> &'static str {
        match (self.build_end, self.verify_end) {
            (_, Some(_)) => "install",
            (Some(_), None) => "verify",
            (None, None) => "build",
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
            format!("rebase or reset {branch} onto {upstream} (git fetch && git rebase {upstream}), then rerun qaren update"),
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
