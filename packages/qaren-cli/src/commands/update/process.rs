//! Child processes for `qaren update`: git and curl run with a deadline and a scrubbed environment.

use std::io::Read;
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

pub const PULL_DEADLINE: Duration = Duration::from_secs(120);
pub const REMOTE_READ_DEADLINE: Duration = Duration::from_secs(30);
pub const LOCAL_GIT_DEADLINE: Duration = Duration::from_secs(20);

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
}

/// Runs `command` with stdin closed, killing it at `deadline`.
pub fn run_bounded(mut command: Command, deadline: Duration) -> Result<Finished, RunError> {
    crate::redact::scrub_secret_env(&mut command, "", &[]);
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| RunError::Spawn(e.to_string()))?;
    // Readers drain both pipes so a chatty child never blocks on a full pipe before the deadline.
    let read = |pipe: Option<Box<dyn Read + Send>>| {
        std::thread::spawn(move || {
            let mut text = Vec::new();
            if let Some(mut pipe) = pipe {
                let _ = pipe.read_to_end(&mut text);
            }
            String::from_utf8_lossy(&text).into_owned()
        })
    };
    let stdout = read(
        child
            .stdout
            .take()
            .map(|p| Box::new(p) as Box<dyn Read + Send>),
    );
    let stderr = read(
        child
            .stderr
            .take()
            .map(|p| Box::new(p) as Box<dyn Read + Send>),
    );
    let end = Instant::now() + deadline;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) if Instant::now() >= end => {
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(20)),
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(RunError::Spawn(e.to_string()));
            }
        }
    };
    // After a kill a grandchild (ssh, sleep) can hold the pipes open, so the readers are left
    // detached rather than joined.
    let Some(status) = status else {
        return Err(RunError::TimedOut);
    };
    Ok(Finished {
        success: status.success(),
        code: status.code(),
        stdout: stdout.join().unwrap_or_default(),
        stderr: stderr.join().unwrap_or_default(),
    })
}

pub fn git_command(cwd: &Path, args: &[&str]) -> Command {
    let mut command = Command::new("git");
    command
        .args(args)
        .current_dir(cwd)
        // A credential prompt would wait for a person who is not there; fail instead.
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("LC_ALL", "C");
    command
}

pub fn git(cwd: &Path, args: &[&str], deadline: Duration) -> Result<Finished, RunError> {
    run_bounded(git_command(cwd, args), deadline)
}

/// Trimmed stdout of a git command that must succeed, or None.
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

    #[test]
    fn a_child_past_its_deadline_is_killed() {
        let mut command = Command::new("sh");
        command.args(["-c", "sleep 5"]);
        let began = Instant::now();
        assert_eq!(
            run_bounded(command, Duration::from_millis(200)).unwrap_err(),
            RunError::TimedOut
        );
        assert!(began.elapsed() < Duration::from_secs(3));
    }

    #[test]
    fn output_and_status_are_returned() {
        let mut command = Command::new("sh");
        command.args(["-c", "echo out; echo err >&2; exit 3"]);
        let done = run_bounded(command, Duration::from_secs(5)).unwrap();
        assert!(!done.success);
        assert_eq!(done.code, Some(3));
        assert_eq!(done.stdout, "out\n");
        assert_eq!(done.stderr, "err\n");
    }
}
