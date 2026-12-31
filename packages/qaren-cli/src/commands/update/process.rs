//! Child processes for `qaren update`: git and curl through the project's bounded capture, which
//! runs each in its own process group, kills the group at the deadline and never waits on a pipe a
//! leftover helper still holds.

use std::path::Path;
use std::time::{Duration, Instant};

use crate::exec::CmdSpec;

pub const PULL_DEADLINE: Duration = Duration::from_secs(120);
pub const REMOTE_READ_DEADLINE: Duration = Duration::from_secs(30);
pub const LOCAL_GIT_DEADLINE: Duration = Duration::from_secs(20);

/// Settings by which the environment points Git at another clone than the folder it runs in.
/// The mark is read from this folder's clone, so every later step must use that clone too.
pub(crate) const CLONE_SELECTING_ENV: [&str; 3] = ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR"];

#[derive(Debug)]
pub struct Finished {
    pub success: bool,
    pub code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
}

#[derive(Debug, PartialEq, Eq)]
pub enum RunError {
    /// The program could not be started (missing from PATH, not executable).
    Spawn(String),
    /// Killed at the deadline.
    TimedOut,
    /// A stop signal or the caller's exit; the child's group was killed and reaped.
    Cancelled(String),
}

static CALLER: std::sync::OnceLock<u32> = std::sync::OnceLock::new();

/// Remembers the calling process, so a vanished caller reads as a stop like a signal does.
pub fn watch_caller() {
    let _ = CALLER.set(std::os::unix::process::parent_id());
}

/// Why `qaren update` must stop now: a caught stop signal or a caller that exited.
pub fn stop_reason() -> Option<String> {
    let now = std::os::unix::process::parent_id();
    crate::cancel::reason(crate::cancel::caught(), *CALLER.get().unwrap_or(&now), now)
}

/// Runs `program` with stdin closed, killing its whole process group at `deadline` or on a stop.
/// The deadline is held to the millisecond by the capture loop; the whole-second timeout under it
/// only backs it up.
pub fn run_bounded(
    program: &str,
    args: &[&str],
    cwd: Option<&Path>,
    env: &[(&str, &str)],
    deadline: Duration,
) -> Result<Finished, RunError> {
    let started = Instant::now();
    let end = started + deadline;
    let seconds = deadline.as_millis().div_ceil(1000).max(1) as u64;
    let mut spec = CmdSpec::new("update", program, args, seconds);
    if let Some(cwd) = cwd {
        spec = spec.cwd(cwd);
    }
    for (key, value) in env {
        spec = spec.env(key, value);
    }
    if program == "git" {
        for key in CLONE_SELECTING_ENV {
            spec = spec.env_remove(key);
        }
    }
    let stop: std::cell::RefCell<Option<String>> = Default::default();
    let past_deadline = std::cell::Cell::new(false);
    let output = crate::exec::run_captured(&spec, &started, None, &Default::default(), || {
        if Instant::now() >= end {
            past_deadline.set(true);
            return Some("deadline".to_string());
        }
        let reason = stop_reason();
        stop.borrow_mut().clone_from(&reason);
        reason
    });
    if past_deadline.get() {
        return Err(RunError::TimedOut);
    }
    if let Some(reason) = stop.into_inner() {
        return Err(RunError::Cancelled(reason));
    }
    let output = output.map_err(|e| RunError::Spawn(e.to_string()))?;
    if output.timed_out {
        return Err(RunError::TimedOut);
    }
    Ok(Finished {
        success: output.exit_code == Some(0),
        code: output.exit_code,
        stdout: output.stdout,
        stderr: output.stderr,
    })
}

// A credential prompt would wait for a person who is not there; fail instead.
const GIT_ENV: [(&str, &str); 2] = [("GIT_TERMINAL_PROMPT", "0"), ("LC_ALL", "C")];

/// git that may change the checkout: only `git pull`.
pub fn git_write(cwd: &Path, args: &[&str], deadline: Duration) -> Result<Finished, RunError> {
    run_bounded("git", args, Some(cwd), &GIT_ENV, deadline)
}

/// git that only reads: no index refresh (`--no-optional-locks`) and no on-demand object fetch in
/// a partial clone (`GIT_NO_LAZY_FETCH`), so `--check` leaves the index, refs and objects as they were.
pub fn git(cwd: &Path, args: &[&str], deadline: Duration) -> Result<Finished, RunError> {
    let mut all = vec!["--no-optional-locks"];
    all.extend_from_slice(args);
    let env = [GIT_ENV[0], GIT_ENV[1], ("GIT_NO_LAZY_FETCH", "1")];
    run_bounded("git", &all, Some(cwd), &env, deadline)
}

/// Trimmed stdout of a read-only git command that must succeed, or None.
pub fn git_value(cwd: &Path, args: &[&str]) -> Option<String> {
    git(cwd, args, LOCAL_GIT_DEADLINE)
        .ok()
        .filter(|f| f.success)
        .map(|f| f.stdout.trim().to_string())
        .filter(|s| !s.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Running or stopped; a killed helper waits as a zombie until its new parent reaps it.
    fn alive(pid: i32) -> bool {
        let state = std::process::Command::new("ps")
            .args(["-o", "stat=", "-p", &pid.to_string()])
            .output()
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
            .unwrap_or_default();
        !state.is_empty() && !state.starts_with('Z')
    }

    #[test]
    fn a_child_past_its_deadline_is_killed_with_its_helpers() {
        let root = crate::test_tmp::TestDir::new("qaren-update-process-deadline");
        let pid_file = root.join("helper.pid");
        let script = format!("sleep 30 & echo $! > '{}'; wait", pid_file.display());
        let began = Instant::now();
        assert_eq!(
            run_bounded("sh", &["-c", &script], None, &[], Duration::from_secs(1)).unwrap_err(),
            RunError::TimedOut
        );
        assert!(
            began.elapsed() < Duration::from_secs(4),
            "{:?}",
            began.elapsed()
        );
        let helper: i32 = std::fs::read_to_string(&pid_file)
            .unwrap()
            .trim()
            .parse()
            .unwrap();
        assert!(!alive(helper), "the helper outlived the deadline");
    }

    #[test]
    fn the_deadline_is_held_to_the_millisecond() {
        let began = Instant::now();
        assert_eq!(
            run_bounded("sleep", &["5"], None, &[], Duration::from_millis(300)).unwrap_err(),
            RunError::TimedOut
        );
        assert!(
            began.elapsed() < Duration::from_millis(900),
            "{:?}",
            began.elapsed()
        );
    }

    #[test]
    fn a_helper_holding_the_pipes_does_not_hold_the_result() {
        let began = Instant::now();
        let done = run_bounded(
            "sh",
            &["-c", "sleep 20 & echo $!"],
            None,
            &[],
            Duration::from_secs(10),
        )
        .unwrap();
        let helper: i32 = done.stdout.trim().parse().unwrap();
        unsafe { libc::kill(helper, libc::SIGKILL) };
        assert!(
            began.elapsed() < Duration::from_secs(5),
            "{:?}",
            began.elapsed()
        );
    }

    #[test]
    fn output_and_status_are_returned() {
        let done = run_bounded(
            "sh",
            &["-c", "echo out; echo err >&2; exit 3"],
            None,
            &[],
            Duration::from_secs(5),
        )
        .unwrap();
        assert!(!done.success);
        assert_eq!(done.code, Some(3));
        assert_eq!(done.stdout, "out\n");
        assert_eq!(done.stderr, "err\n");
    }
}
