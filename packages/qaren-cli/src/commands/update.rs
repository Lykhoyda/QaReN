//! `qaren update`: in a QaReN checkout, preflight → pull → build → verify → install → link;
//! anywhere else, a read-only comparison with the latest release and how to update.

pub mod domain;
pub mod present;
pub mod process;
pub mod release;
pub mod runtime;

use std::ffi::OsString;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Instant;

use domain::{
    shown, ChangeSummary, ErrorKind, LinkStatus, LinkSummary, Snapshot, StageRecord, StageStatus,
    UpdateError, UpdateMode, UpdateOptions, UpdateOutcome, UpdateReport, MAX_LINE, MAX_SUBJECTS,
};
use process::{git, git_value, RunError, LOCAL_GIT_DEADLINE, PULL_DEADLINE, REMOTE_READ_DEADLINE};
use release::ReleasePort;

pub(crate) const INSTALLER: &str = "scripts/install-qaren-from-source.sh";
pub(crate) const PLUGIN_MANIFEST: &str = "packages/qaren-plugin/.claude-plugin/plugin.json";
// The installer names a source build with the same command: <release>-dev.<commit>.
pub(crate) const DEV_COMMIT: [&str; 3] = ["rev-parse", "--short=12", "HEAD"];
// Build output lines kept for a failure's tail.
const TAIL_LINES: usize = 5;

pub(crate) fn dev_version(release: &str, commit: &str) -> String {
    format!("{release}-dev.{commit}")
}

/// What `qaren update` reads from its surroundings, so tests answer without a network or a PATH.
pub struct Environment<'a> {
    pub release: &'a dyn ReleasePort,
    /// This binary's version, compared with the latest release outside a checkout.
    pub current_version: &'a str,
    pub current_binary: Option<PathBuf>,
    /// QAREN_OFFLINE=1: no network read at all.
    pub offline: bool,
    pub path_env: Option<OsString>,
    pub home_dir: Option<PathBuf>,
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
    let source = cwd.join(INSTALLER).is_file();
    let mode = if source {
        UpdateMode::Source
    } else {
        UpdateMode::Release
    };
    let mut run = Run {
        report: UpdateReport::new(mode, home.to_path_buf()),
        out,
        options,
        cwd,
        home,
        env,
    };
    let result = if source {
        run.source()
    } else {
        run.release();
        Ok(())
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
        self.report.outcome = match (self.options.check, check.update_available) {
            (false, _) => UpdateOutcome::Guidance,
            (true, true) => UpdateOutcome::UpdateAvailable,
            (true, false) => UpdateOutcome::UpToDate,
        };
        self.report.release = Some(check);
    }

    fn git_failed(&self, what: &str, error: RunError) -> UpdateError {
        let detail = match error {
            RunError::TimedOut => format!("git {what} did not finish in time"),
            RunError::Spawn(e) => format!("git could not run: {}", shown(&e, MAX_LINE)),
        };
        UpdateError::new(
            ErrorKind::GitFailed,
            detail,
            "check that git works in this checkout (git status), then rerun qaren update",
        )
    }

    fn source(&mut self) -> Result<(), UpdateError> {
        // Preflight: read-only facts, then every refusal before anything changes.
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
        let head_before = git_value(self.cwd, &DEV_COMMIT).ok_or_else(|| {
            UpdateError::new(
                ErrorKind::GitFailed,
                "git rev-parse HEAD failed; nothing was pulled or installed",
                "check that the checkout has a commit (git log -1), then rerun qaren update",
            )
        })?;
        let full_before = git_value(self.cwd, &["rev-parse", "HEAD"]).unwrap_or_default();
        let branch = git_value(self.cwd, &["symbolic-ref", "--quiet", "--short", "HEAD"])
            .map(|b| shown(&b, MAX_LINE));
        let version_before = dev_version(&release_before, &head_before);
        let installed = runtime::binary(self.home, &version_before);
        self.report.before = Some(Snapshot {
            version: version_before.clone(),
            commit: Some(head_before.clone()),
            branch: branch.clone(),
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
        let Some(branch) = branch else {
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
        let Some(upstream) = git_value(
            self.cwd,
            &["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"],
        )
        .map(|u| shown(&u, MAX_LINE)) else {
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
            return self.check_source(&branch, &upstream, &full_before, &version_before);
        }

        // Pull.
        let began = Instant::now();
        self.say(&present::started(
            "pull",
            &format!("git pull --ff-only from {upstream}"),
        ));
        let pull = match git(self.cwd, &["pull", "--ff-only"], PULL_DEADLINE) {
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
        let head_after = git_value(self.cwd, &DEV_COMMIT).unwrap_or_else(|| head_before.clone());
        let full_after = git_value(self.cwd, &["rev-parse", "HEAD"]).unwrap_or_default();
        let moved = head_after != head_before;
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
                format!(
                    "fast-forwarded {head_before} → {head_after} (+{} commit{})",
                    changes.commits,
                    if changes.commits == 1 { "" } else { "s" }
                ),
                details,
                ms(began),
            );
            self.report.changes = Some(changes);
        } else {
            self.stage(
                "pull",
                StageStatus::Passed,
                format!("already up to date with {upstream} (0 new commits)"),
                Vec::new(),
                ms(began),
            );
        }

        // Build only what is not already installed whole.
        let binary = runtime::binary(self.home, &version);
        let incomplete = runtime::incomplete(self.home, &version);
        let relink =
            self.options.link && !runtime::home_link_runs(self.env.home_dir.as_deref(), &binary);
        let mut after = Snapshot {
            version: version.clone(),
            commit: Some(head_after.clone()),
            branch: Some(branch.clone()),
            binary: Some(binary.clone()),
            build_sha256: None,
        };
        if !moved && !self.options.force && incomplete.is_none() && !relink {
            let sha = runtime::build_record(self.home, &version).unwrap_or_default();
            self.stage(
                "verify",
                StageStatus::Passed,
                format!(
                    "runtime complete at {}",
                    runtime::runtime_dir(self.home, &version).display()
                ),
                vec![format!(
                    "build sha256 {}… · bin/qaren and runtime/qa/walk.js present",
                    sha.chars().take(12).collect::<String>()
                )],
                Some(0),
            );
            self.stage(
                "build",
                StageStatus::Skipped,
                "skipped: this commit is already installed; pass --force to rebuild".into(),
                Vec::new(),
                None,
            );
            let link = runtime::observe_link(
                self.env.path_env.as_deref(),
                &binary,
                self.env.home_dir.as_deref(),
            );
            self.link_stage(&link);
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
        } else if let Some(why) = incomplete {
            why
        } else {
            "--link".to_string()
        };
        let built = self.build(&why)?;
        let record = runtime::build_record(self.home, &version).ok_or_else(|| {
            UpdateError::new(
                ErrorKind::NoBuildRecord,
                format!(
                    "the installer finished but left no build record at {}",
                    runtime::runtime_dir(self.home, &version)
                        .join(runtime::RECORD)
                        .display()
                ),
                "rerun qaren update --force; if it repeats, report it with this output",
            )
        })?;
        if let Some(path) = built.binary.filter(|p| *p != binary) {
            after.binary = Some(path);
        }
        after.build_sha256 = Some(record.clone());
        let previous = self
            .report
            .before
            .as_ref()
            .and_then(|b| b.build_sha256.clone());
        self.report.outcome = match (moved, previous) {
            (true, _) => UpdateOutcome::Updated,
            (false, None) => UpdateOutcome::Installed,
            (false, Some(old)) if old == record => UpdateOutcome::AlreadyCurrent,
            (false, Some(_)) => UpdateOutcome::Rebuilt,
        };
        self.report.after = Some(after);
        Ok(())
    }

    fn check_source(
        &mut self,
        branch: &str,
        upstream: &str,
        full_head: &str,
        version: &str,
    ) -> Result<(), UpdateError> {
        let began = Instant::now();
        let remote = git_value(self.cwd, &["config", &format!("branch.{branch}.remote")]);
        let merge = git_value(self.cwd, &["config", &format!("branch.{branch}.merge")]);
        let (Some(remote), Some(merge)) = (remote, merge) else {
            return Err(UpdateError::new(
                ErrorKind::NoUpstream,
                format!("{branch} names no remote branch to compare with"),
                format!("set one with git branch --set-upstream-to=origin/{branch}, then rerun"),
            ));
        };
        // ls-remote reads the remote without writing a ref or an object here.
        let tip = if remote == "." {
            git_value(self.cwd, &["rev-parse", &merge])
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
        let Some(tip) = tip.filter(|t| t.len() >= 40) else {
            return Err(UpdateError::new(
                ErrorKind::NoUpstream,
                format!("the remote has no {merge}"),
                format!("check the upstream of {branch} (git branch -vv), then rerun"),
            ));
        };
        let short_tip: String = tip.chars().take(12).collect();
        let known = git(
            self.cwd,
            &["cat-file", "-e", &format!("{tip}^{{commit}}")],
            LOCAL_GIT_DEADLINE,
        )
        .is_ok_and(|done| done.success);
        let behind = if tip == full_head {
            Some(false)
        } else if known {
            let contained = git(
                self.cwd,
                &["merge-base", "--is-ancestor", &tip, full_head],
                LOCAL_GIT_DEADLINE,
            )
            .is_ok_and(|done| done.success);
            Some(!contained)
        } else {
            // An unknown tip is a commit this checkout has not fetched, so it is ahead.
            None
        };
        match behind {
            Some(false) => {
                self.stage(
                    "check",
                    StageStatus::Passed,
                    format!("{upstream} is at {short_tip}; nothing new to pull"),
                    Vec::new(),
                    ms(began),
                );
                self.report.outcome = UpdateOutcome::UpToDate;
            }
            Some(true) => {
                let changes = changes(self.cwd, full_head, &tip);
                self.stage(
                    "check",
                    StageStatus::Passed,
                    format!(
                        "{upstream} is {} commit{} ahead (at {short_tip})",
                        changes.commits,
                        if changes.commits == 1 { "" } else { "s" }
                    ),
                    subject_lines(&changes),
                    ms(began),
                );
                self.report.changes = Some(changes);
                self.report.outcome = UpdateOutcome::UpdateAvailable;
            }
            None => {
                self.stage(
                    "check",
                    StageStatus::Passed,
                    format!("{upstream} has new commits (at {short_tip}, not fetched)"),
                    Vec::new(),
                    ms(began),
                );
                self.report.outcome = UpdateOutcome::UpdateAvailable;
            }
        }
        match runtime::incomplete(self.home, version) {
            None => self.stage(
                "verify",
                StageStatus::Passed,
                format!(
                    "runtime complete at {}",
                    runtime::runtime_dir(self.home, version).display()
                ),
                Vec::new(),
                None,
            ),
            Some(why) => self.stage(
                "verify",
                StageStatus::Notice,
                format!("this commit's build is not installed: {why}"),
                vec!["qaren update builds and installs it".to_string()],
                None,
            ),
        }
        let link = runtime::observe_link(
            self.env.path_env.as_deref(),
            &runtime::binary(self.home, version),
            self.env.home_dir.as_deref(),
        );
        self.link_stage(&link);
        self.report.link = Some(link);
        Ok(())
    }

    fn link_stage(&mut self, link: &LinkSummary) {
        let (status, summary, details) = present::link_stage(link);
        self.stage("link", status, summary, details, None);
    }

    /// Runs the checkout's source installer, logging its redacted output and timing its phases.
    fn build(&mut self, why: &str) -> Result<runtime::InstallReport, UpdateError> {
        let logs = self.home.join("logs");
        let prepared = std::fs::create_dir_all(&logs).and_then(|()| {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&logs, std::fs::Permissions::from_mode(0o700))
        });
        if let Err(e) = prepared {
            return Err(UpdateError::new(
                ErrorKind::HomeUnavailable,
                format!("cannot use {}: {e}; nothing was built", logs.display()),
                "make the QaReN home's parent directory exist and writable, then rerun qaren update",
            ));
        }
        let stamp = format!(
            "{}-{}",
            crate::timefmt::compact_utc(crate::timefmt::epoch_ms()),
            std::process::id()
        );
        let log_path = logs.join(format!("update-{stamp}.log"));
        let report_path = logs.join(format!("update-{stamp}.install-report.json"));
        let private = |path: &Path| {
            use std::os::unix::fs::OpenOptionsExt;
            std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(path)
        };
        let mut log = private(&log_path).map_err(|e| {
            UpdateError::new(
                ErrorKind::HomeUnavailable,
                format!(
                    "cannot create {}: {e}; nothing was built",
                    log_path.display()
                ),
                "check the QaReN home's logs directory, then rerun qaren update",
            )
        })?;
        let report_file = private(&report_path).ok();

        let began = Instant::now();
        self.say(&present::started(
            "build",
            &format!("{INSTALLER} ({why}); log {}", log_path.display()),
        ));
        let mut installer = Command::new("bash");
        crate::redact::scrub_secret_env(&mut installer, "", &[]);
        installer.arg(INSTALLER);
        if self.options.link {
            installer.arg("--link");
        }
        if report_file.is_some() {
            installer.env("QAREN_INSTALL_REPORT", &report_path);
        }
        let spawned = installer
            .current_dir(self.cwd)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn();
        let mut child = match spawned {
            Ok(child) => child,
            Err(e) => {
                let _ = std::fs::remove_file(&report_path);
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
                        "bash could not start {INSTALLER}: {}",
                        shown(&e.to_string(), MAX_LINE)
                    ),
                    "check that bash is installed, then rerun qaren update",
                ));
            }
        };
        let stdout = child.stdout.take().map(|mut pipe| {
            std::thread::spawn(move || {
                let mut text = String::new();
                let _ = pipe.read_to_string(&mut text);
                text
            })
        });
        let mut marks = Marks::default();
        let mut last: std::collections::VecDeque<String> = Default::default();
        if let Some(stderr) = child.stderr.take() {
            for line in BufReader::new(stderr).split(b'\n').map_while(Result::ok) {
                let line = String::from_utf8_lossy(&line);
                let clean = crate::redact::redact_secrets(line.trim_end_matches('\r'));
                let _ = writeln!(log, "{clean}");
                if self.options.verbose {
                    let shown_line = crate::report::term_safe(&clean);
                    self.say(&format!("    │ {shown_line}\n"));
                }
                marks.see(&clean, began);
                if !clean.trim().is_empty() {
                    last.push_back(clean);
                    if last.len() > TAIL_LINES {
                        last.pop_front();
                    }
                }
            }
        }
        let status = child.wait();
        let printed = stdout.and_then(|t| t.join().ok()).unwrap_or_default();
        let report_text = std::fs::read_to_string(&report_path).unwrap_or_default();
        let _ = std::fs::remove_file(&report_path);
        drop(log);
        let total = began.elapsed().as_millis() as u64;
        let succeeded = status.as_ref().is_ok_and(|s| s.success());
        if !succeeded {
            let code = match &status {
                Ok(s) => s.code().map_or("was stopped by a signal".to_string(), |c| {
                    format!("exited with code {c}")
                }),
                Err(e) => format!("could not be waited for: {e}"),
            };
            let phase = marks.failed_phase();
            self.stage(
                phase,
                StageStatus::Failed,
                format!("{INSTALLER} {code}"),
                Vec::new(),
                Some(total),
            );
            return Err(UpdateError {
                tail: last.iter().map(|l| shown(l, MAX_LINE)).collect(),
                log: Some(log_path),
                ..UpdateError::new(
                    ErrorKind::BuildFailed,
                    format!(
                        "the source build failed during {phase}; the previous runtime is untouched"
                    ),
                    "read the log, or rerun qaren update --verbose to watch the build",
                )
            });
        }
        let keep_log = self.options.verbose;
        if !keep_log {
            let _ = std::fs::remove_file(&log_path);
        }
        let installed = runtime::read_install_report(&report_text).unwrap_or_default();
        let mut build_details = Vec::new();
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
        let binary = installed
            .binary
            .clone()
            .or_else(|| Some(PathBuf::from(printed.trim())).filter(|p| !p.as_os_str().is_empty()));
        if let Some(path) = &binary {
            self.stage(
                "install",
                StageStatus::Passed,
                path.display().to_string(),
                Vec::new(),
                marks.install_ms(),
            );
        }
        let link = match installed.link.clone() {
            Some(mut link) => {
                if link.status != LinkStatus::Linked && !self.options.link {
                    let notice = link.hint.take();
                    link.hint = Some(
                        notice
                            .map(|n| format!("{}; or run `qaren update --link`", shown(&n, 300)))
                            .unwrap_or_else(|| {
                                "run `qaren update --link` to link ~/.local/bin/qaren at this build"
                                    .into()
                            }),
                    );
                }
                link
            }
            None => runtime::observe_link(
                self.env.path_env.as_deref(),
                binary.as_deref().unwrap_or(Path::new("")),
                self.env.home_dir.as_deref(),
            ),
        };
        self.link_stage(&link);
        self.report.link = Some(link);
        self.report.artifact = installed.artifact.clone();
        Ok(runtime::InstallReport {
            binary,
            ..installed
        })
    }
}

/// When the installer's own progress lines arrived, splitting one script into timed phases.
#[derive(Default)]
struct Marks {
    build_end: Option<u64>,
    verify_end: Option<u64>,
    install_end: Option<u64>,
}

impl Marks {
    fn see(&mut self, line: &str, began: Instant) {
        let now = began.elapsed().as_millis() as u64;
        if self.build_end.is_none()
            && (line.starts_with("qaren: installing v")
                || line.contains("is already installed and verified at"))
        {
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
    let commits = git_value(cwd, &["rev-list", "--count", &range])
        .and_then(|n| n.parse().ok())
        .unwrap_or(0);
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
    let more = changes.commits.saturating_sub(changes.subjects.len());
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
