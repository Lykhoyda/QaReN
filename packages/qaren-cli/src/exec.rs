use crate::host_capacity::HostReading;
use crate::pnpm_start::{AppStart, StartStop};
use crate::redact::ChildPolicy;
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::ffi::OsString;
use std::io::{BufRead, BufReader, Read, Write};
use std::os::fd::{AsFd, AsRawFd, OwnedFd};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

pub mod log;
mod terminal;
pub(crate) use terminal::loss as terminal_loss;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct CmdSpec {
    #[serde(skip)]
    pub(crate) core_log: bool,
    #[serde(skip)]
    pub(crate) withhold_log: bool,
    // A spawn_group drain also keeps a count of output lines beside the log.
    #[serde(skip)]
    pub(crate) count_lines: bool,
    // A spawn_group drain creates this file when the child prints the recorder's start line,
    // even while it withholds the log itself.
    #[serde(skip)]
    pub(crate) recording_started: Option<PathBuf>,
    // A descriptor the child inherits and holds until it exits, so a lock on it outlives this
    // process while the child runs. Only run and run_private honour it.
    #[serde(skip)]
    pub(crate) keep_open: Option<std::os::fd::RawFd>,
    // The child gets a private terminal (see exec/terminal.rs). Set for pnpm by `new`.
    #[serde(skip)]
    pub(crate) private_terminal: bool,
    // The spawn_group child runs nothing until `start_held`, and ends unstarted if this process is gone before that.
    #[serde(skip)]
    pub(crate) held: bool,
    // How a pnpm app's `expo` or `node` starts; `started` fills it in.
    #[serde(skip)]
    pub(crate) app_start: Option<AppStart>,
    pub label: String,
    pub program: String,
    pub args: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<PathBuf>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub env: Vec<(String, String)>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub unset: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub registry_auth_env: Vec<String>,
    pub timeout_seconds: u64,
}

// QaReN asks Git about checkouts only, never about a bare repository.
const CHECKOUTS_ONLY: [&str; 2] = ["-c", "safe.bareRepository=explicit"];

impl CmdSpec {
    // The command as it starts. Everything that shows a command to a person uses the spec itself.
    pub fn started(&self) -> CmdSpec {
        let mut spec = self.clone();
        if let Some(argv) = self.app_start.as_ref().and_then(|start| start.command(&self.program, &self.args)) {
            let mut argv = argv.into_iter();
            spec.program = argv.next().expect("a program");
            spec.args = argv.collect();
        }
        if spec.program == "git" && !spec.args.iter().take(2).eq(CHECKOUTS_ONLY) {
            spec.args.splice(0..0, CHECKOUTS_ONLY.map(String::from));
        }
        spec
    }

    pub fn new(label: &str, program: &str, args: &[&str], timeout_seconds: u64) -> Self {
        CmdSpec {
            core_log: false,
            withhold_log: false,
            count_lines: false,
            recording_started: None,
            keep_open: None,
            private_terminal: program == "pnpm",
            held: false,
            app_start: None,
            label: label.to_string(),
            program: program.to_string(),
            args: args.iter().map(|s| s.to_string()).collect(),
            cwd: None,
            env: Vec::new(),
            unset: Vec::new(),
            registry_auth_env: Vec::new(),
            timeout_seconds,
        }
    }

    pub fn count_lines(mut self) -> Self {
        self.count_lines = true;
        self
    }

    pub fn recording_started_marker(mut self, path: &Path) -> Self {
        self.recording_started = Some(path.to_path_buf());
        self
    }

    // For a command that reaches pnpm through another program.
    pub(crate) fn private_terminal(mut self) -> Self {
        self.private_terminal = true;
        self
    }

    // For a server or recorder that outlives this process: the caller saves its group, then calls `start_held`.
    pub fn held(mut self) -> Self {
        self.held = true;
        self
    }

    // The caller keeps `fd` open until the run returns.
    pub(crate) fn keep_open(mut self, fd: std::os::fd::BorrowedFd<'_>) -> Self {
        self.keep_open = Some(fd.as_raw_fd());
        self
    }

    pub fn cwd(mut self, dir: &Path) -> Self {
        self.cwd = Some(dir.to_path_buf());
        self
    }

    pub fn env(mut self, key: &str, value: &str) -> Self {
        self.env.push((key.to_string(), value.to_string()));
        self
    }

    // pnpm 11+ installs before `exec` when package.json looks newer than its last install, without the frozen lockfile:
    // that can rewrite pnpm-lock.yaml. Only the deps stage installs.
    pub(crate) fn without_pnpm_install(self) -> Self {
        self.env("pnpm_config_verify_deps_before_run", "false")
    }

    // Removed after `env`, so neither the spec nor the inherited environment can supply it.
    pub fn env_remove(mut self, key: &str) -> Self {
        self.unset.push(key.to_string());
        self
    }

    pub fn registry_auth_env(mut self, names: &[String]) -> Self {
        self.registry_auth_env = names.to_vec();
        self
    }

    // An app-side registry child is withheld only while a granted name actually reaches it.
    pub(crate) fn withholds_registry_output(&self) -> bool {
        if crate::redact::is_app_registry_child(&self.label) {
            return self.registry_auth_env.iter().any(|name| {
                crate::redact::registry_grant(&self.label, std::ffi::OsStr::new(name), &self.registry_auth_env)
                    && !self.unset.iter().any(|unset| unset == name)
                    && (self.env.iter().any(|(key, _)| key == name)
                        || std::env::var_os(name).is_some())
            });
        }
        crate::redact::is_registry_child(&self.label) && !self.registry_auth_env.is_empty()
    }

    pub fn rendered(&self) -> String {
        let mut parts = vec![self.program.clone()];
        parts.extend(self.args.iter().cloned());
        parts.join(" ")
    }
}

// What a shell reads before it lets its command run. The end of its input means that qaren is gone: nothing runs.
// TMOUT=0 for this read alone, also in the guard: bash limits a read by the user's TMOUT, and the command still gets it.
pub(crate) const START_GATE: &str =
    "IFS= TMOUT=0 read -r start && [ \"$start\" = start ] || exit 4; exec";
pub(crate) const START: &[u8] = b"start\n";

// The input stays open as long as this process lives, so its end tells the guard that qaren is gone, also by SIGKILL.
// The guard is in the command's own group: that number cannot belong to another group while the guard lives, so
// `kill 0` needs no other proof. It ignores the hangup and its signals, which reach the group at that same moment.
// The outer subshell leaves the command no child that it did not start, and ends only once the guard ignores them.
const GUARD: &str = r#"exec 3<&0 </dev/null
( trap "" HUP INT TERM; ( TMOUT=0 read -r _ <&3; kill -KILL 0 ) >/dev/null 2>&1 & )
exec 3<&-; exec "$@""#;

// `script` ends in an exec of "$@", which is the command of `spec`.
// Not /bin/sh: dash drops every variable whose name is not an identifier, such as npm_config_@scope:registry.
// -p keeps this shell from running the user's BASH_ENV file and still hands that name on.
pub(crate) fn behind_shell(script: &str, spec: &CmdSpec) -> CmdSpec {
    let mut shell = spec.clone();
    shell.program = "/bin/bash".into();
    shell.args = ["--noprofile", "--norc", "-pc", script, "qaren"]
        .map(String::from)
        .into();
    shell.args.push(spec.program.clone());
    shell.args.extend(spec.args.iter().cloned());
    shell
}

#[derive(Debug, Clone, Default)]
pub struct CmdOutput {
    pub exit_code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    pub timed_out: bool,
    pub duration_ms: u64,
}

pub struct PrivateOutput {
    output: CmdOutput,
    // True when stdout was UTF-8 as printed, so its text is the command's own bytes.
    exact: bool,
    stop: Option<StartStop>,
}

impl PrivateOutput {
    fn plain(output: CmdOutput) -> Self {
        PrivateOutput { output, exact: true, stop: None }
    }

    // Why a pnpm app's program was not started. The words around it stay private.
    pub fn start_stop(&self) -> Option<StartStop> {
        self.stop
    }

    pub fn duration_ms(&self) -> u64 {
        self.output.duration_ms
    }

    pub fn clean(&self) -> bool {
        self.output.ok() && self.output.stderr.is_empty()
    }

    pub fn stdout(&self) -> &str {
        &self.output.stdout
    }

    // None when the command printed bytes that are not UTF-8, which stdout() shows as U+FFFD.
    pub fn exact_stdout(&self) -> Option<&str> {
        self.exact.then_some(self.output.stdout.as_str())
    }

    pub fn exit_code(&self) -> Option<i32> {
        self.output.exit_code
    }

    pub fn timed_out(&self) -> bool {
        self.output.timed_out
    }

    pub fn summary(&self) -> String {
        format!(
            "exit={:?} timed_out={} [private output withheld]",
            self.output.exit_code, self.output.timed_out
        )
    }
}

impl std::fmt::Debug for PrivateOutput {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.summary())
    }
}

impl CmdOutput {
    pub fn ok(&self) -> bool {
        !self.timed_out && self.exit_code == Some(0)
    }

    pub fn success(stdout: &str) -> Self {
        CmdOutput {
            exit_code: Some(0),
            stdout: stdout.to_string(),
            ..Default::default()
        }
    }

    pub fn failed(code: i32, stderr: &str) -> Self {
        CmdOutput {
            exit_code: Some(code),
            stderr: stderr.to_string(),
            ..Default::default()
        }
    }

    pub fn names_private_key(&self) -> bool {
        crate::redact::names_private_key(&self.stdout)
            || crate::redact::names_private_key(&self.stderr)
    }

    pub fn summary(&self) -> String {
        if crate::redact::withholds_command_output() {
            return "[private output withheld]".into();
        }
        if self.timed_out {
            return format!("timed out after {}ms", self.duration_ms);
        }
        let code = self
            .exit_code
            .map_or("signal".to_string(), |c| c.to_string());
        if self.names_private_key() {
            return format!("exit={code} {}", crate::redact::PRIVATE_KEY_WITHHELD);
        }
        let stderr = crate::redact::redact_output(&self.stderr);
        let stdout = crate::redact::redact_output(&self.stdout);
        let tail: String = stderr
            .lines()
            .chain(stdout.lines())
            .rev()
            .take(6)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .collect::<Vec<_>>()
            .join(" | ");
        crate::redact::redact_secrets(&format!("exit={code} {tail}"))
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Spawned {
    pub pid: i32,
    pub pgid: i32,
}

// Stdio protocol pipes and a redacted stderr log, in a dedicated process group.
pub struct PipedChild {
    pub pid: i32,
    pub stdin: Box<dyn Write + Send>,
    pub stdout: Box<dyn BufRead + Send>,
    pub handle: Box<dyn ChildHandle + Send>,
}

pub trait ChildHandle {
    // Some(code) once exited; a signal death reports -1.
    fn try_wait(&mut self) -> std::io::Result<Option<i32>>;
    fn kill_group(&mut self);
    // SIGTERM to the leader only, so it can close what it opened before the group is killed.
    fn terminate(&mut self);
    // Why a pnpm app's program was not started; asked after `try_wait` gave the exit.
    fn start_stop(&mut self) -> Option<StartStop> {
        None
    }
}

struct RealChildHandle {
    child: std::process::Child,
    log: log::LogDrain,
    label: Option<String>,
    started: Instant,
    // Set before any later fallible step; a reaped pid may already name another process.
    reaped: bool,
    // The label of a command on a private terminal, and the runner's list for what it leaves.
    session: Option<(String, AllLeft)>,
    exit: Option<i32>,
}

impl RealChildHandle {
    fn finish_command(&mut self, ok: bool) {
        if let Some(label) = self.label.take() {
            crate::progress::finished(&label, ok);
            crate::events::cmd(
                &label,
                crate::events::Edge::End,
                Some(ok),
                Some(self.started.elapsed().as_millis() as u64),
            );
        }
    }
}

impl ChildHandle for RealChildHandle {
    fn try_wait(&mut self) -> std::io::Result<Option<i32>> {
        if let Some((label, left)) = &self.session {
            let pid = self.child.id() as i32;
            match exited_unreaped(pid) {
                // Reaping before the look at its session would lose the proof of whose session it is.
                Ok(false) => return Ok(None),
                Ok(true) => settle_session(left, label, pid, false),
                Err(_) => {}
            }
            self.session = None;
        }
        let exit = match self.child.try_wait() {
            Ok(status) => status.map(|s| s.code().unwrap_or(-1)),
            Err(e) => {
                self.reaped = true;
                self.finish_command(false);
                return Err(e);
            }
        };
        if exit.is_some() {
            self.reaped = true;
            self.exit = exit;
            let drained = self.log.flush();
            self.finish_command(exit == Some(0) && drained.is_ok());
            drained?;
        }
        Ok(exit)
    }

    fn kill_group(&mut self) {
        self.reaped = true;
        let session = self.session.take();
        kill_group_and_reap(
            &mut self.child,
            session.as_ref().map(|(label, left)| (label.as_str(), left)),
        );
        let drained = self.log.flush();
        match self.child.try_wait() {
            Ok(Some(status)) => self.finish_command(status.success() && drained.is_ok()),
            Err(_) => self.finish_command(false),
            Ok(None) => {}
        }
    }

    // Signals only an unreaped child and never reaps here, so kill_group still precedes reaping.
    fn terminate(&mut self) {
        if !self.reaped {
            unsafe { libc::kill(self.child.id() as libc::pid_t, libc::SIGTERM) };
        }
    }

    fn start_stop(&mut self) -> Option<StartStop> {
        self.log.start_stop(self.exit)
    }
}

pub trait Runner {
    fn random_source(&self) -> &Path {
        Path::new("/dev/urandom")
    }
    fn env_var(&self, name: &str) -> Option<String> {
        std::env::var(name).ok()
    }
    fn env_var_os(&self, name: &str) -> Option<OsString> {
        self.env_var(name).map(OsString::from)
    }
    fn env_names(&self) -> Vec<String> {
        std::env::vars_os()
            .map(|(name, _)| name.to_string_lossy().into_owned())
            .collect()
    }
    fn run(&mut self, spec: &CmdSpec) -> CmdOutput {
        if let Some(reason) = self.cancellation() {
            return CmdOutput::failed(4, &reason);
        }
        self.execute(spec, true)
    }
    fn run_private(&mut self, spec: &CmdSpec, input: &[u8]) -> PrivateOutput {
        if let Some(reason) = self.cancellation() {
            return PrivateOutput::plain(CmdOutput::failed(4, &reason));
        }
        self.execute_private(spec, input, true)
    }
    fn spawn_group(&mut self, spec: &CmdSpec, log_path: &Path) -> std::io::Result<Spawned> {
        if let Some(reason) = self.cancellation() {
            return Err(std::io::Error::new(std::io::ErrorKind::Interrupted, reason));
        }
        self.spawn_group_unchecked(spec, log_path)
    }
    fn spawn_piped(&mut self, spec: &CmdSpec, log_path: &Path) -> std::io::Result<PipedChild> {
        if let Some(reason) = self.cancellation() {
            return Err(std::io::Error::new(std::io::ErrorKind::Interrupted, reason));
        }
        self.spawn_piped_unchecked(spec, log_path)
    }
    // The command starts only once `opened` has seen its process group's leader and returned true, so the caller
    // can record the group before the command writes anything. A caller that dies first closes the gate's pipe, and
    // the leader exits without starting the command. Answers the group the command ran in. A runner that starts no
    // real process runs the command ungated and answers no group.
    fn run_gated(
        &mut self,
        spec: &CmdSpec,
        _opened: &mut dyn FnMut(i32, Option<crate::runrecord::PidIdentity>) -> bool,
    ) -> (CmdOutput, Option<i32>) {
        (self.run(spec), None)
    }
    fn execute(&mut self, spec: &CmdSpec, interruptible: bool) -> CmdOutput;
    fn execute_private(
        &mut self,
        _spec: &CmdSpec,
        _input: &[u8],
        _interruptible: bool,
    ) -> PrivateOutput {
        PrivateOutput::plain(CmdOutput::failed(1, "private capture unsupported"))
    }
    fn spawn_group_unchecked(
        &mut self,
        spec: &CmdSpec,
        log_path: &Path,
    ) -> std::io::Result<Spawned>;
    // Lets a `held` spawn_group child run. Err means that it is gone, or that this runner holds no such child.
    fn start_held(&mut self, _pid: i32) -> std::io::Result<()> {
        Err(std::io::Error::other("this runner holds no command"))
    }
    // Err proves the command child was not spawned; post-spawn failures must retain its handle.
    fn spawn_piped_unchecked(
        &mut self,
        spec: &CmdSpec,
        stderr_log: &Path,
    ) -> std::io::Result<PipedChild>;
    fn sleep(&mut self, duration: Duration);
    // Lines a spawn_piped child's drain has counted so far; None is unknown.
    fn log_lines(&mut self, log: &Path) -> Option<u64> {
        log::read_line_count(log)
    }
    fn now_epoch_ms(&self) -> u64;
    // Override with a monotonic source so deadlines survive wall-clock adjustments.
    fn monotonic_ms(&self) -> u64 {
        self.now_epoch_ms()
    }
    fn commands_executed(&self) -> u64;
    // A read within a finite build's poll loop. Implementations must stay in-process.
    fn host_reading(&mut self) -> Option<HostReading> {
        None
    }
    // The host whose probes the run reads; fixtures override it to script another host.
    fn host_os(&self) -> &'static str {
        std::env::consts::OS
    }
    // Moves a wrapping build window's end, so time spent outside the budget is not charged to it.
    fn extend_deadline(&mut self, _ms: u64) {}
    // Why the run must stop now: a caught signal or a vanished caller.
    fn cancellation(&self) -> Option<String> {
        None
    }
    // Replaces what decides which variables this runner's children receive, and, for a pnpm app, the order of their search
    // path. A runner that wraps another must forward this.
    fn restrict_children(&mut self, _policy: &ChildPolicy) {}
    // Reaps an exited spawn_group child this process owns; never blocks or signals.
    fn try_reap(&mut self, _pid: i32) -> bool {
        false
    }
    // True only when the loopback port refuses the connection: nothing listens there.
    fn adb_server_absent(&self, port: u16) -> bool {
        crate::adapters::android::server_absent(port)
    }
    // The same positive "nothing listens" answer for any loopback port. A runner that does not connect
    // answers false, which proves nothing.
    fn loopback_refuses(&self, _port: u16) -> bool {
        false
    }
    // Whether a command can be given a private terminal; Err says why not.
    fn private_terminal(&mut self) -> Result<(), String> {
        Ok(())
    }
    // What commands on a private terminal left running although this process stopped or saw the end of them.
    fn left_running(&mut self) -> Option<String> {
        None
    }
    // True only when the kernel says that a spawn_group child this runner still owns has exited. The child
    // is not collected: cleanup reaps it later. Any other pid, or no answer, is false, which proves nothing.
    fn child_exited(&mut self, _pid: i32) -> bool {
        false
    }
    // Why a pnpm app's program was not started, for a spawn_group child that is gone. Like `child_exited` it leaves the
    // child to cleanup. A runner that wraps another must forward this.
    fn start_stop(&mut self, _pid: i32) -> Option<StartStop> {
        None
    }
    fn adb_server_version(&self, port: u16) -> Result<u32, String> {
        crate::adapters::android::server_version(port)
    }
    fn adb_server_devices(&self, port: u16) -> Result<String, String> {
        crate::adapters::android::server_devices(port)
    }
    fn adb_server_getprop(&self, port: u16, serial: &str, prop: &str) -> Result<String, String> {
        crate::adapters::android::server_shell(port, serial, &format!("getprop {prop}"), 256)
    }
}

pub(crate) struct DeadlineRunner<'a> {
    pub(crate) inner: &'a mut dyn Runner,
    pub(crate) deadline_ms: u64,
}

impl DeadlineRunner<'_> {
    fn capped(&self, spec: &CmdSpec) -> Option<CmdSpec> {
        let remaining = self.deadline_ms.saturating_sub(self.inner.monotonic_ms());
        if remaining == 0 {
            return None;
        }
        let mut spec = spec.clone();
        spec.timeout_seconds = spec.timeout_seconds.min(remaining / 1000);
        Some(spec)
    }

    fn expired() -> CmdOutput {
        CmdOutput {
            timed_out: true,
            ..Default::default()
        }
    }
}

impl Runner for DeadlineRunner<'_> {
    fn host_os(&self) -> &'static str {
        self.inner.host_os()
    }
    fn extend_deadline(&mut self, ms: u64) {
        self.deadline_ms = self.deadline_ms.saturating_add(ms);
        self.inner.extend_deadline(ms);
    }
    fn env_var(&self, name: &str) -> Option<String> {
        self.inner.env_var(name)
    }
    fn env_var_os(&self, name: &str) -> Option<OsString> {
        self.inner.env_var_os(name)
    }
    fn env_names(&self) -> Vec<String> {
        self.inner.env_names()
    }
    fn run_gated(
        &mut self,
        spec: &CmdSpec,
        opened: &mut dyn FnMut(i32, Option<crate::runrecord::PidIdentity>) -> bool,
    ) -> (CmdOutput, Option<i32>) {
        match self.capped(spec) {
            Some(spec) => self.inner.run_gated(&spec, opened),
            None => (Self::expired(), None),
        }
    }
    // Non-interruptible commands are teardown and identity reads (CleanupRunner): an expired window must never block them.
    fn execute(&mut self, spec: &CmdSpec, interruptible: bool) -> CmdOutput {
        if !interruptible || spec.label == "host-sample" {
            return self.inner.execute(spec, interruptible);
        }
        match self.capped(spec) {
            Some(spec) => self.inner.execute(&spec, interruptible),
            None => Self::expired(),
        }
    }
    fn execute_private(
        &mut self,
        spec: &CmdSpec,
        input: &[u8],
        interruptible: bool,
    ) -> PrivateOutput {
        if !interruptible {
            return self.inner.execute_private(spec, input, false);
        }
        match self.capped(spec) {
            Some(spec) => self.inner.execute_private(&spec, input, interruptible),
            None => PrivateOutput::plain(Self::expired()),
        }
    }
    fn spawn_group_unchecked(&mut self, spec: &CmdSpec, log: &Path) -> std::io::Result<Spawned> {
        let spec = self.capped(spec).ok_or_else(|| {
            std::io::Error::new(std::io::ErrorKind::TimedOut, "build window expired")
        })?;
        self.inner.spawn_group_unchecked(&spec, log)
    }
    fn start_held(&mut self, pid: i32) -> std::io::Result<()> {
        self.inner.start_held(pid)
    }
    fn spawn_piped_unchecked(&mut self, spec: &CmdSpec, log: &Path) -> std::io::Result<PipedChild> {
        let spec = self.capped(spec).ok_or_else(|| {
            std::io::Error::new(std::io::ErrorKind::TimedOut, "build window expired")
        })?;
        self.inner.spawn_piped_unchecked(&spec, log)
    }
    fn sleep(&mut self, duration: Duration) {
        self.inner.sleep(duration)
    }
    fn log_lines(&mut self, log: &Path) -> Option<u64> {
        self.inner.log_lines(log)
    }
    fn now_epoch_ms(&self) -> u64 {
        self.inner.now_epoch_ms()
    }
    fn monotonic_ms(&self) -> u64 {
        self.inner.monotonic_ms()
    }
    fn commands_executed(&self) -> u64 {
        self.inner.commands_executed()
    }
    fn cancellation(&self) -> Option<String> {
        self.inner.cancellation()
    }
    fn restrict_children(&mut self, policy: &ChildPolicy) {
        self.inner.restrict_children(policy);
    }
    fn try_reap(&mut self, pid: i32) -> bool {
        self.inner.try_reap(pid)
    }
    fn adb_server_absent(&self, port: u16) -> bool {
        self.inner.adb_server_absent(port)
    }
    fn loopback_refuses(&self, port: u16) -> bool {
        self.inner.loopback_refuses(port)
    }
    fn child_exited(&mut self, pid: i32) -> bool {
        self.inner.child_exited(pid)
    }
    fn start_stop(&mut self, pid: i32) -> Option<StartStop> {
        self.inner.start_stop(pid)
    }
    fn private_terminal(&mut self) -> Result<(), String> {
        self.inner.private_terminal()
    }
    fn left_running(&mut self) -> Option<String> {
        self.inner.left_running()
    }
    fn host_reading(&mut self) -> Option<HostReading> {
        self.inner.host_reading()
    }
    fn adb_server_version(&self, port: u16) -> Result<u32, String> {
        self.inner.adb_server_version(port)
    }
    fn adb_server_devices(&self, port: u16) -> Result<String, String> {
        self.inner.adb_server_devices(port)
    }
    fn adb_server_getprop(&self, port: u16, serial: &str, prop: &str) -> Result<String, String> {
        self.inner.adb_server_getprop(port, serial, prop)
    }
}

pub(crate) struct CleanupRunner<'a>(pub(crate) &'a mut dyn Runner);

impl Runner for CleanupRunner<'_> {
    fn host_os(&self) -> &'static str {
        self.0.host_os()
    }
    fn env_var(&self, name: &str) -> Option<String> {
        self.0.env_var(name)
    }
    fn env_var_os(&self, name: &str) -> Option<OsString> {
        self.0.env_var_os(name)
    }
    fn run_gated(
        &mut self,
        spec: &CmdSpec,
        opened: &mut dyn FnMut(i32, Option<crate::runrecord::PidIdentity>) -> bool,
    ) -> (CmdOutput, Option<i32>) {
        self.0.run_gated(spec, opened)
    }
    fn execute(&mut self, spec: &CmdSpec, _interruptible: bool) -> CmdOutput {
        self.0.execute(spec, false)
    }
    fn execute_private(
        &mut self,
        spec: &CmdSpec,
        input: &[u8],
        _interruptible: bool,
    ) -> PrivateOutput {
        self.0.execute_private(spec, input, false)
    }
    fn spawn_group_unchecked(&mut self, spec: &CmdSpec, log: &Path) -> std::io::Result<Spawned> {
        self.0.spawn_group_unchecked(spec, log)
    }
    fn start_held(&mut self, pid: i32) -> std::io::Result<()> {
        self.0.start_held(pid)
    }
    fn spawn_piped_unchecked(&mut self, spec: &CmdSpec, log: &Path) -> std::io::Result<PipedChild> {
        self.0.spawn_piped_unchecked(spec, log)
    }
    fn sleep(&mut self, duration: Duration) {
        self.0.sleep(duration);
    }
    fn log_lines(&mut self, log: &Path) -> Option<u64> {
        self.0.log_lines(log)
    }
    fn now_epoch_ms(&self) -> u64 {
        self.0.now_epoch_ms()
    }
    fn monotonic_ms(&self) -> u64 {
        self.0.monotonic_ms()
    }
    fn commands_executed(&self) -> u64 {
        self.0.commands_executed()
    }
    fn restrict_children(&mut self, policy: &ChildPolicy) {
        self.0.restrict_children(policy);
    }
    fn try_reap(&mut self, pid: i32) -> bool {
        self.0.try_reap(pid)
    }
    fn adb_server_absent(&self, port: u16) -> bool {
        self.0.adb_server_absent(port)
    }
    fn loopback_refuses(&self, port: u16) -> bool {
        self.0.loopback_refuses(port)
    }
    fn child_exited(&mut self, pid: i32) -> bool {
        self.0.child_exited(pid)
    }
    fn start_stop(&mut self, pid: i32) -> Option<StartStop> {
        self.0.start_stop(pid)
    }
    fn private_terminal(&mut self) -> Result<(), String> {
        self.0.private_terminal()
    }
    fn left_running(&mut self) -> Option<String> {
        self.0.left_running()
    }
    fn host_reading(&mut self) -> Option<HostReading> {
        self.0.host_reading()
    }
    fn adb_server_version(&self, port: u16) -> Result<u32, String> {
        self.0.adb_server_version(port)
    }
    fn adb_server_devices(&self, port: u16) -> Result<String, String> {
        self.0.adb_server_devices(port)
    }
    fn adb_server_getprop(&self, port: u16, serial: &str, prop: &str) -> Result<String, String> {
        self.0.adb_server_getprop(port, serial, prop)
    }
}

/// Whether this process's child `pid` has exited, asked without collecting it, so its pid and
/// process group stay reserved until the caller reaps it. An error means the kernel could not
/// answer, for example because `pid` is no longer a child of this process.
pub(crate) fn exited_unreaped(pid: i32) -> std::io::Result<bool> {
    Ok(ended_unreaped(pid)?.is_some())
}

// The code of a child that ended by itself. None for one that still runs, for an end by a signal and for no answer.
fn exit_code_unreaped(pid: i32) -> Option<i32> {
    let ended = ended_unreaped(pid).ok().flatten()?;
    // SAFETY: a SIGCHLD answer carries this field.
    (ended.si_code == libc::CLD_EXITED).then(|| unsafe { ended.si_status() })
}

fn ended_unreaped(pid: i32) -> std::io::Result<Option<libc::siginfo_t>> {
    // A wait that neither blocks nor collects: the kernel's own answer for this one child.
    let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
    loop {
        let answered = unsafe {
            libc::waitid(
                libc::P_PID,
                pid as libc::id_t,
                &mut info,
                libc::WEXITED | libc::WNOHANG | libc::WNOWAIT,
            )
        };
        if answered == 0 {
            break;
        }
        let error = std::io::Error::last_os_error();
        if error.kind() != std::io::ErrorKind::Interrupted {
            return Err(error);
        }
    }
    // A zeroed answer means "no change yet"; only this child's own exit counts.
    Ok((info.si_signo == libc::SIGCHLD && unsafe { info.si_pid() } == pid).then_some(info))
}

pub struct RealRunner {
    executed: u64,
    started: Instant,
    log_executable: PathBuf,
    logs: Vec<log::LogDrain>,
    caller: Option<u32>,
    // Only the spawning process can reap a group leader; dropping the Child leaves a zombie.
    children: std::collections::HashMap<i32, (std::process::Child, String, Instant)>,
    // The children among them that lead a session on a private terminal.
    sessions: Vec<i32>,
    // The gates of the children that wait for `start_held`.
    held: std::collections::HashMap<i32, std::process::ChildStdin>,
    left: AllLeft,
    policy: ChildPolicy,
}

impl RealRunner {
    pub fn new() -> Self {
        Self::with_log_executable(std::env::current_exe().expect("qaren executable path"))
    }

    pub fn with_log_executable(executable: PathBuf) -> Self {
        RealRunner {
            executed: 0,
            started: Instant::now(),
            log_executable: executable,
            logs: Vec::new(),
            caller: None,
            children: std::collections::HashMap::new(),
            sessions: Vec::new(),
            held: std::collections::HashMap::new(),
            left: AllLeft::default(),
            policy: ChildPolicy::default(),
        }
    }

    // False while a session leader still runs. Reaping it before the look at its session would lose the proof of whose
    // session it is.
    fn settle_exited(&mut self, pid: i32) -> bool {
        if !self.sessions.contains(&pid) {
            return true;
        }
        match exited_unreaped(pid) {
            Ok(false) => return false,
            Ok(true) => settle_session(&self.left, &self.children[&pid].1, pid, false),
            Err(_) => {}
        }
        self.sessions.retain(|leader| *leader != pid);
        true
    }

    // Ties this run to the process that launched it; used by `check` only.
    pub fn watch_caller(&mut self) {
        self.caller = Some(std::os::unix::process::parent_id());
    }

    pub fn flush_logs(&mut self) -> std::io::Result<()> {
        for log in &mut self.logs {
            log.flush()?;
        }
        Ok(())
    }
}

impl Default for RealRunner {
    fn default() -> Self {
        Self::new()
    }
}

impl Runner for RealRunner {
    fn host_reading(&mut self) -> Option<HostReading> {
        crate::host_capacity::read_host()
    }
    fn env_var(&self, name: &str) -> Option<String> {
        self.env_var_os(name)?.into_string().ok()
    }
    fn env_var_os(&self, name: &str) -> Option<OsString> {
        let value = std::env::var_os(name)?;
        // What QaReN looks for on this path must be what its children then find there.
        Some(if name == "PATH" && self.policy.pnpm.is_some() {
            crate::pnpm_start::search_path(&value)
        } else {
            value
        })
    }
    fn loopback_refuses(&self, port: u16) -> bool {
        crate::adapters::android::server_absent(port)
    }
    fn child_exited(&mut self, pid: i32) -> bool {
        if !self.children.contains_key(&pid) {
            return false;
        }
        exited_unreaped(pid).unwrap_or(false)
    }
    fn start_stop(&mut self, pid: i32) -> Option<StartStop> {
        // Only this runner's own child: another process can have the number of one that is collected.
        let exit = self.children.contains_key(&pid).then(|| exit_code_unreaped(pid))?;
        self.logs.iter_mut().find(|log| log.leader == Some(pid))?.start_stop(exit)
    }
    fn execute(&mut self, spec: &CmdSpec, interruptible: bool) -> CmdOutput {
        self.executed += 1;
        let started = Instant::now();
        crate::progress::started(&spec.label, false);
        crate::events::cmd(&spec.label, crate::events::Edge::Start, None, None);
        let output = capture(spec, &started, None, None, &self.left, &self.policy, || {
            if interruptible {
                self.cancellation()
            } else {
                None
            }
        })
        .map(|captured| captured.output)
        .unwrap_or_else(|e| io_failure(&started, format!("{}: {e}", spec.label)));
        let output = match self.flush_logs() {
            Ok(()) => output,
            Err(e) => io_failure(&started, format!("drain logs: {e}")),
        };
        crate::progress::finished(&spec.label, output.ok());
        crate::events::cmd(
            &spec.label,
            crate::events::Edge::End,
            Some(output.ok()),
            Some(started.elapsed().as_millis() as u64),
        );
        output
    }

    fn run_gated(
        &mut self,
        spec: &CmdSpec,
        opened: &mut dyn FnMut(i32, Option<crate::runrecord::PidIdentity>) -> bool,
    ) -> (CmdOutput, Option<i32>) {
        if let Some(reason) = self.cancellation() {
            return (CmdOutput::failed(4, &reason), None);
        }
        self.executed += 1;
        let started = Instant::now();
        crate::progress::started(&spec.label, false);
        crate::events::cmd(&spec.label, crate::events::Edge::Start, None, None);
        let mut probe = RealRunner::with_log_executable(self.log_executable.clone());
        probe.policy = self.policy.clone();
        let mut group = None;
        let mut on_spawn = |pid: u32| {
            let pid = pid as i32;
            // The identity read runs while this runner waits on the gated child, so it uses a runner of its own.
            let identity = crate::runrecord::capture_pid_identity(&mut probe, pid);
            let open = opened(pid, identity);
            if open {
                group = Some(pid);
            }
            open
        };
        let output = capture(spec, &started, None, Some(&mut on_spawn), &self.left, &self.policy, || {
            self.cancellation()
        })
        .map(|captured| captured.output)
        .unwrap_or_else(|e| io_failure(&started, format!("{}: {e}", spec.label)));
        let output = match self.flush_logs() {
            Ok(()) => output,
            Err(e) => io_failure(&started, format!("drain logs: {e}")),
        };
        crate::progress::finished(&spec.label, output.ok());
        crate::events::cmd(
            &spec.label,
            crate::events::Edge::End,
            Some(output.ok()),
            Some(started.elapsed().as_millis() as u64),
        );
        (output, group)
    }

    fn execute_private(
        &mut self,
        spec: &CmdSpec,
        input: &[u8],
        interruptible: bool,
    ) -> PrivateOutput {
        self.executed += 1;
        let started = Instant::now();
        let captured = capture(spec, &started, Some(input), None, &self.left, &self.policy, || {
            if interruptible {
                self.cancellation()
            } else {
                None
            }
        })
        .unwrap_or_else(|_| PrivateOutput::plain(CmdOutput::failed(1, "private capture failed")));
        if self.flush_logs().is_err() {
            return PrivateOutput::plain(CmdOutput::failed(1, "log drain failed"));
        }
        captured
    }

    fn spawn_group_unchecked(
        &mut self,
        spec: &CmdSpec,
        log_path: &Path,
    ) -> std::io::Result<Spawned> {
        self.executed += 1;
        let started = Instant::now();
        crate::progress::started(&spec.label, true);
        crate::events::cmd(&spec.label, crate::events::Edge::Start, None, None);
        let line_count = spec.count_lines.then(|| log::line_count_path(log_path));
        let result = (|| {
            let terminal = spec.private_terminal.then(terminal::open).transpose()?;
            let (mut drain, output, error) = log::LogDrain::spawn_paired(
                &self.log_executable,
                log_path,
                spec.withhold_log || self.policy.withholds_output(spec),
                spec.env
                    .iter()
                    .any(|(key, value)| key == "DEBUG" && value == log::METRO_REQUEST_LOG),
                line_count.as_deref(),
                spec.recording_started.as_deref(),
                spec.app_start.is_some(),
                terminal.as_ref(),
            )?;
            let started_spec = spec.started();
            let held;
            let (spec, stdin) = if spec.held {
                held = behind_shell(&format!("{START_GATE} \"$@\" </dev/null"), &started_spec);
                (&held, Stdio::piped())
            } else {
                (&started_spec, Stdio::null())
            };
            let mut cmd = child_command(spec, &self.policy);
            cmd.stdin(stdin)
                .stdout(Stdio::from(OwnedFd::from(output)))
                .stderr(Stdio::from(OwnedFd::from(error)));
            if let Some(reason) = self.cancellation() {
                return Err(std::io::Error::new(std::io::ErrorKind::Interrupted, reason));
            }
            let mut child = spawn_leader(&mut cmd, terminal.as_ref())?;
            let pid = child.id() as i32;
            drain.leader = Some(pid);
            if let Some(gate) = child.stdin.take() {
                self.held.insert(pid, gate);
            }
            self.logs.push(drain);
            self.children
                .insert(pid, (child, spec.label.clone(), started));
            if spec.private_terminal {
                self.sessions.push(pid);
            }
            Ok(Spawned { pid, pgid: pid })
        })();
        if result.is_err() {
            crate::progress::finished(&spec.label, false);
            crate::events::cmd(
                &spec.label,
                crate::events::Edge::End,
                Some(false),
                Some(started.elapsed().as_millis() as u64),
            );
        }
        result
    }

    fn start_held(&mut self, pid: i32) -> std::io::Result<()> {
        let gate = self.held.remove(&pid);
        gate.ok_or_else(|| std::io::Error::other("no such held command"))?
            .write_all(START)
    }

    fn private_terminal(&mut self) -> Result<(), String> {
        let spec = CmdSpec::new("private-terminal", "/bin/sh", &["-c", ": < /dev/tty"], 10)
            .private_terminal();
        match run_captured(&spec, &Instant::now(), None, &self.left, || None) {
            Ok(output) if output.ok() => Ok(()),
            Ok(_) => Err(format!(
                "{} (a test command could not open it)",
                terminal::UNAVAILABLE
            )),
            Err(e) => Err(e.to_string()),
        }
    }

    fn left_running(&mut self) -> Option<String> {
        for pid in self.sessions.clone() {
            self.settle_exited(pid);
        }
        let left = std::mem::take(&mut *self.left.lock().unwrap());
        let deadline = Instant::now() + Duration::from_secs(2);
        loop {
            let now = still_running(&left);
            if now.is_none() || Instant::now() >= deadline {
                return now;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
    }

    fn try_reap(&mut self, pid: i32) -> bool {
        // Only a cleanup asks. A held child that nobody let run by then would wait for as long as this process lives.
        self.held.remove(&pid);
        if !self.settle_exited(pid) {
            return false;
        }
        let status = self
            .children
            .get_mut(&pid)
            .and_then(|(child, _, _)| child.try_wait().ok().flatten());
        if let Some(status) = status {
            let (_, label, started) = self.children.remove(&pid).expect("owned child");
            crate::progress::finished(&label, status.success());
            crate::events::cmd(
                &label,
                crate::events::Edge::End,
                Some(status.success()),
                Some(started.elapsed().as_millis() as u64),
            );
            return true;
        }
        false
    }

    fn spawn_piped_unchecked(
        &mut self,
        spec: &CmdSpec,
        stderr_log: &Path,
    ) -> std::io::Result<PipedChild> {
        self.executed += 1;
        let started = Instant::now();
        crate::progress::started(&spec.label, true);
        crate::events::cmd(&spec.label, crate::events::Edge::Start, None, None);
        let result = (|| {
            let withhold = spec.withhold_log || self.policy.withholds_output(spec);
            let withhold_stdout = withhold && !spec.core_log;
            let terminal = spec.private_terminal.then(terminal::open).transpose()?;
            let count = log::line_count_path(stderr_log);
            let (log, stdout, stderr) = if withhold_stdout {
                let (log, stdout, stderr) = log::LogDrain::spawn_paired(
                    &self.log_executable,
                    stderr_log,
                    true,
                    false,
                    Some(&count),
                    None,
                    spec.app_start.is_some(),
                    terminal.as_ref(),
                )?;
                (log, Stdio::from(OwnedFd::from(stdout)), stderr)
            } else {
                let (log, stderr) = log::LogDrain::spawn(
                    &self.log_executable,
                    stderr_log,
                    withhold,
                    spec.core_log,
                    Some(&count),
                    spec.app_start.is_some(),
                    terminal.as_ref(),
                )?;
                (log, Stdio::piped(), stderr)
            };
            let mut cmd = child_command(&spec.started(), &self.policy);
            cmd.stdin(Stdio::piped())
                .stdout(stdout)
                .stderr(Stdio::from(OwnedFd::from(stderr)));
            if let Some(reason) = self.cancellation() {
                return Err(std::io::Error::new(std::io::ErrorKind::Interrupted, reason));
            }
            let mut child = spawn_leader(&mut cmd, terminal.as_ref())?;
            let stdin = child.stdin.take().expect("stdin is piped");
            let stdout: Box<dyn BufRead + Send> = if withhold_stdout {
                Box::new(std::io::empty())
            } else {
                Box::new(BufReader::new(
                    child.stdout.take().expect("stdout is piped"),
                ))
            };
            Ok(PipedChild {
                pid: child.id() as i32,
                stdin: Box::new(stdin),
                stdout,
                handle: Box::new(RealChildHandle {
                    child,
                    log,
                    label: Some(spec.label.clone()),
                    started,
                    reaped: false,
                    session: spec
                        .private_terminal
                        .then(|| (spec.label.clone(), self.left.clone())),
                    exit: None,
                }),
            })
        })();
        if result.is_err() {
            crate::progress::finished(&spec.label, false);
            crate::events::cmd(
                &spec.label,
                crate::events::Edge::End,
                Some(false),
                Some(started.elapsed().as_millis() as u64),
            );
        }
        result
    }

    fn sleep(&mut self, duration: Duration) {
        std::thread::sleep(duration);
    }

    fn now_epoch_ms(&self) -> u64 {
        crate::timefmt::epoch_ms()
    }

    fn monotonic_ms(&self) -> u64 {
        self.started.elapsed().as_millis() as u64
    }

    fn commands_executed(&self) -> u64 {
        self.executed
    }

    fn restrict_children(&mut self, policy: &ChildPolicy) {
        self.policy = policy.clone();
    }

    fn cancellation(&self) -> Option<String> {
        let parent_now = std::os::unix::process::parent_id();
        crate::cancel::reason(
            crate::cancel::caught(),
            self.caller.unwrap_or(parent_now),
            parent_now,
        )
    }
}

const MAX_CAPTURE_BYTES: usize = 16 * 1024 * 1024;

fn capture_stream(stream: &mut UnixStream, output: &mut Vec<u8>) -> std::io::Result<()> {
    let mut buf = [0; 8192];
    for _ in 0..128 {
        match stream.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                if output.len() + n > MAX_CAPTURE_BYTES {
                    return Err(std::io::Error::other("command output exceeded 16 MiB"));
                }
                output.extend_from_slice(&buf[..n]);
            }
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => break,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        }
    }
    Ok(())
}

// Every command starts from here, so the policy sees each one. The caller connects its streams.
fn child_command(spec: &CmdSpec, policy: &ChildPolicy) -> Command {
    let mut cmd = Command::new(&spec.program);
    cmd.args(&spec.args);
    if let Some(dir) = &spec.cwd {
        cmd.current_dir(dir);
    }
    for (key, value) in &spec.env {
        cmd.env(key, value);
    }
    for key in &spec.unset {
        cmd.env_remove(key);
    }
    policy.apply(&mut cmd, &spec.label, &spec.registry_auth_env);
    if policy.pnpm.is_some() || spec.app_start.is_some() {
        crate::pnpm_start::order_path(&mut cmd, spec);
    }
    cmd
}

// The child leads a group of its own: its pid is the one number QaReN records, signals and checks.
fn spawn_leader(
    cmd: &mut Command,
    terminal: Option<&terminal::Terminal>,
) -> std::io::Result<std::process::Child> {
    use std::os::unix::process::CommandExt;
    let Some(terminal) = terminal else {
        return cmd.process_group(0).spawn();
    };
    terminal.lead(cmd);
    cmd.spawn().map_err(terminal::explain)
}

// What a command on a private terminal left in the session `leader` led, or why the process list could not be read.
pub(crate) struct Left {
    label: String,
    leader: i32,
    pids: Result<Vec<i32>, String>,
}

const LEFT_FIX: &str = "end them yourself if they do not end; pnpm 12 before 12.7.0 leaves `pnpm -r` workers this way when it is stopped";

pub(crate) type AllLeft = Arc<Mutex<Vec<Left>>>;

struct Member {
    pid: i32,
    group: i32,
    life: Life,
}

#[derive(PartialEq)]
enum Life {
    Running,
    // Linux shows it as ended, but one of its threads can still run.
    InDoubt,
    Ended,
}

// The processes of the session `leader` led that have not ended. An error proves nothing.
// Asked of the kernel, because on a busy computer `ps` can answer too late or fail to start.
// The kernel gives the number to no other process or session while one of them, or the unreaped leader, still has it.
fn session_members(leader: i32) -> std::io::Result<Vec<Member>> {
    let pids = every_pid()?;
    if !pids.contains(&(std::process::id() as i32)) {
        return Err(std::io::Error::other("the list lacks QaReN itself"));
    }
    let mut members = Vec::new();
    for pid in pids {
        if session_of(pid)? != Some(leader) {
            continue;
        }
        let Some(group) = group_of(pid)? else {
            continue;
        };
        let life = life_of(pid)?;
        if life != Life::Ended {
            members.push(Member { pid, group, life });
        }
    }
    Ok(members)
}

fn session_of(pid: i32) -> std::io::Result<Option<i32>> {
    // SAFETY: getsid only reads.
    looked_up(unsafe { libc::getsid(pid) })
}

pub(crate) fn group_of(pid: i32) -> std::io::Result<Option<i32>> {
    // SAFETY: getpgid only reads.
    looked_up(unsafe { libc::getpgid(pid) })
}

// What getsid or getpgid just answered; None for a process that is gone. A refusal is an error: that process can be alive.
fn looked_up(answer: i32) -> std::io::Result<Option<i32>> {
    if answer >= 0 {
        return Ok(Some(answer));
    }
    let why = std::io::Error::last_os_error();
    match why.raw_os_error() {
        Some(libc::ESRCH) => Ok(None),
        _ => Err(why),
    }
}

#[cfg(target_os = "macos")]
fn every_pid() -> std::io::Result<Vec<i32>> {
    let mut pids = vec![0i32; 4096];
    loop {
        let size = std::mem::size_of_val(pids.as_slice()) as libc::c_int;
        // SAFETY: the kernel writes at most `size` bytes into the buffer.
        let count = unsafe { libc::proc_listallpids(pids.as_mut_ptr().cast(), size) };
        if count <= 0 {
            return Err(std::io::Error::last_os_error());
        }
        // A full buffer may have cut the list off.
        if (count as usize) < pids.len() {
            pids.truncate(count as usize);
            return Ok(pids);
        }
        pids.resize(pids.len() * 2, 0);
    }
}

// macOS finds no session for a process that is ending or waits to be collected.
#[cfg(target_os = "macos")]
fn life_of(_pid: i32) -> std::io::Result<Life> {
    Ok(Life::Running)
}

#[cfg(not(target_os = "macos"))]
fn every_pid() -> std::io::Result<Vec<i32>> {
    let mut pids = Vec::new();
    for entry in std::fs::read_dir("/proc")? {
        let name = entry?.file_name();
        pids.extend(name.to_str().and_then(|name| name.parse::<i32>().ok()));
    }
    Ok(pids)
}

// Linux keeps the session of a process that has ended until its parent collects it.
#[cfg(not(target_os = "macos"))]
fn life_of(pid: i32) -> std::io::Result<Life> {
    match std::fs::read(format!("/proc/{pid}/stat")) {
        Ok(stat) => Ok(life_in(&stat)),
        Err(e) if e.raw_os_error() == Some(libc::ESRCH) => Ok(Life::Ended),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Life::Ended),
        Err(e) => Err(e),
    }
}

// Z alone is no proof: Linux shows it for a living process whose first thread has ended, and while another thread takes
// the first one's place. In that moment the line can also say X, or no threads. An ended process has exactly one.
#[cfg(not(target_os = "macos"))]
fn life_in(stat: &[u8]) -> Life {
    // The state follows the name, which can hold a ")" of its own.
    let Some(name_end) = stat.iter().rposition(|byte| *byte == b')') else {
        return Life::Running;
    };
    let mut fields = stat[name_end + 1..]
        .split(u8::is_ascii_whitespace)
        .filter(|field| !field.is_empty());
    let (state, threads) = (fields.next(), fields.nth(16));
    match (state, threads) {
        (Some(b"Z"), Some(b"1")) => Life::Ended,
        (Some(b"Z" | b"X"), _) => Life::InDoubt,
        _ => Life::Running,
    }
}

// Called before the exited `leader` is reaped. `end` also ends the rest of its group; without it another step stops
// that group and reports on it, so only what is outside is kept here.
fn settle_session(left: &AllLeft, label: &str, leader: i32, end: bool) {
    // The proof for the signal below: this process's own child has exited and is not reaped, so nobody else can have
    // its number. It holds until this function returns, because only the caller can reap.
    let proven = end && matches!(exited_unreaped(leader), Ok(true));
    let deadline = Instant::now() + Duration::from_secs(5);
    let pids = loop {
        if proven {
            // SAFETY: a signal to the group of this process's own unreaped child.
            unsafe { libc::kill(-leader, libc::SIGKILL) };
        }
        let members = session_members(leader);
        // One in doubt does not by itself bring another signal or wait: how long this waits can decide whether a caller
        // gives back its install lock. The receipt still looks at it again.
        let in_group = |members: &Vec<Member>| {
            let runs = |member: &Member| member.group == leader && member.life == Life::Running;
            members.iter().any(runs)
        };
        if proven && members.as_ref().is_ok_and(in_group) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
            continue;
        }
        break members.map(|members| {
            let kept = members
                .into_iter()
                .filter(|member| end || member.group != leader);
            kept.map(|member| member.pid).collect::<Vec<i32>>()
        });
    };
    if !pids.as_ref().is_ok_and(Vec::is_empty) {
        left.lock().unwrap().push(Left {
            label: label.into(),
            leader,
            pids: pids.map_err(|e| e.to_string()),
        });
    }
}

// None when nothing is left. A session that cannot be listed is told as unknown with the reason, never as clean.
fn still_running(left: &[Left]) -> Option<String> {
    let (mut outside, mut inside, mut unread) = (Vec::new(), Vec::new(), Vec::new());
    for Left {
        label,
        leader,
        pids,
    } in left
    {
        // One of the first processes still in the session proves that the number still means this session.
        let look = |pids: &Vec<i32>| {
            for pid in pids {
                if session_of(*pid)? == Some(*leader) {
                    return session_members(*leader);
                }
            }
            Ok(Vec::new())
        };
        let members = match pids {
            Ok(pids) => look(pids).map_err(|e| e.to_string()),
            Err(why) => Err(why.clone()),
        };
        match members {
            Ok(members) => {
                for Member { pid, group, .. } in members {
                    let named = format!("{pid} (from {label})");
                    if group == *leader {
                        inside.push(named)
                    } else {
                        outside.push(named)
                    }
                }
            }
            Err(why) => {
                let named = format!("{label} ({why})");
                if !unread.contains(&named) {
                    unread.push(named);
                }
            }
        }
    }
    let mut parts = Vec::new();
    if !outside.is_empty() {
        parts.push(format!("unresolved: {} still running outside the process group QaReN stops, not signalled: {}; {LEFT_FIX}", outside.len(), outside.join(", ")));
    }
    if !inside.is_empty() {
        parts.push(format!(
            "unresolved: {} still running in a process group QaReN started: {}",
            inside.len(),
            inside.join(", ")
        ));
    }
    if !unread.is_empty() {
        parts.push(format!("unknown: the process list could not be read, so what these left running was not checked: {}", unread.join(", ")));
    }
    (!parts.is_empty()).then(|| parts.join("; "))
}

pub(crate) fn run_captured(
    spec: &CmdSpec,
    started: &Instant,
    input: Option<&[u8]>,
    left: &AllLeft,
    cancellation: impl Fn() -> Option<String>,
) -> std::io::Result<CmdOutput> {
    capture(spec, started, input, None, left, &ChildPolicy::default(), cancellation)
        .map(|captured| captured.output)
}

// With `on_spawn` the command waits behind the start gate and takes no `input`: `on_spawn` sees the group leader before
// the start line is written, and false stops and reaps the group unstarted.
fn capture(
    spec: &CmdSpec,
    started: &Instant,
    input: Option<&[u8]>,
    on_spawn: Option<&mut dyn FnMut(u32) -> bool>,
    left: &AllLeft,
    policy: &ChildPolicy,
    cancellation: impl Fn() -> Option<String>,
) -> std::io::Result<PrivateOutput> {
    use std::os::unix::process::CommandExt;
    let spec = &spec.started();
    if input.is_some_and(|bytes| bytes.len() > MAX_CAPTURE_BYTES) {
        return Err(std::io::Error::other("command input exceeded 16 MiB"));
    }
    let gated = on_spawn.is_some();
    // Every pnpm command except one that reads input: pnpm 11 and later may install before an `exec` too.
    let guarded = spec.private_terminal && input.is_none_or(<[u8]>::is_empty);
    let input = if gated { Some(START) } else { input };
    let (mut stdin, child_stdin) = if input.is_some() || guarded {
        let (writer, reader) = UnixStream::pair()?;
        writer.set_nonblocking(true)?;
        (Some(writer), Stdio::from(OwnedFd::from(reader)))
    } else {
        (None, Stdio::null())
    };
    // A private capture's streams reach only its own parser through PrivateOutput, which never prints them; the
    // registry probes among them must still read their answer while a granted name is present.
    let withhold = spec.withhold_log
        || (policy.withholds_output(spec)
            && (input.is_none()
                || !matches!(
                    spec.label.as_str(),
                    "deps-cache-pnpm" | "deps-cache-config" | "npm-config"
                )));
    let input = input.unwrap_or_default();
    let mut written = 0;
    let (mut stdout, out) = UnixStream::pair()?;
    let (mut stderr, err) = UnixStream::pair()?;
    stdout.set_nonblocking(true)?;
    stderr.set_nonblocking(true)?;
    let err = OwnedFd::from(err);
    let behind_guard;
    let (spec, shell_err) = if guarded {
        // bash warns about an LC_ALL that this computer lacks before it runs the script, and callers read what comes
        // through `err` as the command's own errors. So the script connects `err` itself.
        let fd = err.as_raw_fd();
        let script = format!("exec 2>&{fd} {fd}>&-; {GUARD}");
        behind_guard = behind_shell(&script, spec).keep_open(err.as_fd());
        (&behind_guard, Stdio::null())
    } else {
        (spec, Stdio::from(err.try_clone()?))
    };
    let behind_gate;
    let spec = if gated {
        // The guard reads the same input after the gate, so it also ends the command when qaren is gone.
        let stdin = if guarded { "" } else { " </dev/null" };
        behind_gate = behind_shell(&format!("{START_GATE} \"$@\"{stdin}"), spec);
        &behind_gate
    } else {
        spec
    };
    let mut cmd = child_command(spec, policy);
    cmd.stdin(child_stdin)
        .stdout(Stdio::from(OwnedFd::from(out)))
        .stderr(shell_err);
    if let Some(fd) = spec.keep_open {
        // SAFETY: only async-signal-safe fcntl runs between fork and exec. It clears close-on-exec
        // in the child's copy alone.
        unsafe {
            cmd.pre_exec(move || {
                if libc::fcntl(fd, libc::F_SETFD, 0) < 0 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
    }
    if let Some(reason) = cancellation() {
        return Err(std::io::Error::new(std::io::ErrorKind::Interrupted, reason));
    }
    let mut terminal = spec.private_terminal.then(terminal::open).transpose()?;
    let mut child = spawn_leader(&mut cmd, terminal.as_ref())?;
    let leader = child.id() as i32;
    drop((cmd, err));
    if on_spawn.is_some_and(|on_spawn| !on_spawn(child.id())) {
        drop(terminal.take());
        kill_group_and_reap(
            &mut child,
            spec.private_terminal.then_some((spec.label.as_str(), left)),
        );
        return Err(std::io::Error::new(
            std::io::ErrorKind::Interrupted,
            "the command's process group could not be recorded, so it was stopped before it started",
        ));
    }
    let mut out = Vec::new();
    let mut err = Vec::new();
    let mut timed_out = false;
    let mut stopped = false;
    let result: std::io::Result<Option<i32>> = (|| loop {
        if let Some(reason) = cancellation() {
            return Err(std::io::Error::new(std::io::ErrorKind::Interrupted, reason));
        }
        if let Some(writer) = &mut stdin {
            if written < input.len() {
                match writer.write(&input[written..input.len().min(written + 8192)]) {
                    Ok(0) => return Err(std::io::Error::other("command stdin closed")),
                    Ok(n) => written += n,
                    Err(e)
                        if matches!(
                            e.kind(),
                            std::io::ErrorKind::WouldBlock | std::io::ErrorKind::Interrupted
                        ) => {}
                    Err(e) => return Err(e),
                }
            }
            // The guard's stays open until this function returns.
            if written == input.len() && !guarded {
                stdin = None;
            }
        }
        let captured = out.len() + err.len();
        terminal::Terminal::keep_empty(&mut terminal);
        // Reaped only after the rest of its group was ended, because the unreaped child is what proves the group.
        let status = if !spec.private_terminal {
            child.try_wait()?
        } else if exited_unreaped(leader)? {
            drop(terminal.take());
            settle_session(left, &spec.label, leader, true);
            child.try_wait()?
        } else {
            None
        };
        stopped = status.is_some();
        capture_stream(&mut stdout, &mut out)?;
        capture_stream(&mut stderr, &mut err)?;
        if let Some(status) = status {
            if written < input.len() {
                return Err(std::io::Error::other(
                    "command exited before input was delivered",
                ));
            }
            return Ok(status.code());
        }
        if started.elapsed() >= Duration::from_secs(spec.timeout_seconds) {
            timed_out = true;
            drop(terminal.take());
            kill_group_and_reap(
                &mut child,
                spec.private_terminal.then_some((spec.label.as_str(), left)),
            );
            stopped = true;
            capture_stream(&mut stdout, &mut out)?;
            capture_stream(&mut stderr, &mut err)?;
            return Ok(None);
        }
        if out.len() + err.len() == captured {
            std::thread::sleep(Duration::from_millis(1));
        } else {
            std::thread::yield_now();
        }
    })();
    if result.is_err() && !stopped {
        drop(terminal.take());
        kill_group_and_reap(
            &mut child,
            spec.private_terminal.then_some((spec.label.as_str(), left)),
        );
    }
    let exit_code = result?;
    let stop = spec.app_start.as_ref().and_then(|start| start.stop([&out, &err], exit_code));
    let (stdout, exact) = match String::from_utf8_lossy(&out) {
        _ if withhold => (String::new(), true),
        std::borrow::Cow::Borrowed(text) => (text.to_string(), true),
        std::borrow::Cow::Owned(text) => (text, false),
    };
    let output = CmdOutput {
        exit_code,
        stdout,
        stderr: if withhold {
            "[private output withheld]".into()
        } else {
            String::from_utf8_lossy(&err).into_owned()
        },
        timed_out,
        duration_ms: started.elapsed().as_millis() as u64,
    };
    Ok(PrivateOutput { output, exact, stop })
}

// The child is its own group leader, so -pid addresses the whole group.
// `session` is the label of a command on a private terminal, whose caller has closed that terminal: on macOS a killed
// process that is printing to it does not end while it is open and unread.
fn kill_group_and_reap(child: &mut std::process::Child, session: Option<(&str, &AllLeft)>) {
    let pid = child.id() as i32;
    let mut kill = Command::new("/bin/kill");
    kill.args(["-9", "--", &format!("-{pid}")])
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    crate::redact::scrub_secret_env(&mut kill, "", &[]);
    let _ = kill.status();
    let _ = child.kill();
    let reap_deadline = Instant::now() + Duration::from_secs(5);
    if let Some((label, left)) = session {
        while Instant::now() < reap_deadline && matches!(exited_unreaped(pid), Ok(false)) {
            std::thread::sleep(Duration::from_millis(5));
        }
        settle_session(left, label, pid, true);
    }
    // At least once: ending the group above may have used up the time.
    while matches!(child.try_wait(), Ok(None)) && Instant::now() < reap_deadline {
        std::thread::sleep(Duration::from_millis(50));
    }
}

fn io_failure(started: &Instant, detail: String) -> CmdOutput {
    CmdOutput {
        exit_code: None,
        stdout: String::new(),
        stderr: detail,
        timed_out: false,
        duration_ms: started.elapsed().as_millis() as u64,
    }
}

// What the scripted stdout does once its bytes are consumed: close, stay open until the
// group is killed (a member dying with the group), or stay open forever (a survivor).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HoldStdout {
    Close,
    UntilKill,
    Forever,
}

pub enum MockResult {
    Run(CmdOutput),
    Spawn(std::io::Result<Spawned>, Option<String>),
    // Scripted stdout for a piped child; `exit` None means it never exits on its own.
    SpawnPiped {
        pid: i32,
        stdout: String,
        exit: Option<i32>,
        hold: HoldStdout,
        // (code, ms after the spawn): the child exits once the scripted clock gets there.
        exit_after: Option<(i32, u64)>,
        // Appended to the child's stderr log when it spawns, as a build's own output would be.
        log: String,
    },
}

struct HeldStdout {
    script: std::io::Cursor<Vec<u8>>,
    hold: HoldStdout,
    killed: Arc<Mutex<bool>>,
}

impl HeldStdout {
    fn exhausted(&self) -> bool {
        self.script.position() as usize >= self.script.get_ref().len()
    }

    // Blocks by the hold rule once the script is consumed; true means EOF.
    fn wait_for_eof(&self) -> bool {
        loop {
            match self.hold {
                HoldStdout::Close => return true,
                HoldStdout::UntilKill if *self.killed.lock().unwrap() => return true,
                _ => std::thread::sleep(Duration::from_millis(10)),
            }
        }
    }
}

impl std::io::Read for HeldStdout {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if self.exhausted() && self.wait_for_eof() {
            return Ok(0);
        }
        self.script.read(buf)
    }
}

impl BufRead for HeldStdout {
    fn fill_buf(&mut self) -> std::io::Result<&[u8]> {
        if self.exhausted() && self.wait_for_eof() {
            return Ok(&[]);
        }
        self.script.fill_buf()
    }

    fn consume(&mut self, amt: usize) {
        self.script.consume(amt)
    }
}

struct MockChildHandle {
    exit: Option<i32>,
    exit_at: Option<(i32, u64)>,
    clock: Arc<AtomicU64>,
    killed: Arc<Mutex<bool>>,
    terminated: Arc<Mutex<bool>>,
}

impl ChildHandle for MockChildHandle {
    // A child that already exited keeps its status; a kill only ends one still running.
    fn try_wait(&mut self) -> std::io::Result<Option<i32>> {
        if self.exit.is_some() {
            return Ok(self.exit);
        }
        if let Some((code, at)) = self.exit_at {
            if !*self.killed.lock().unwrap() && self.clock.load(Ordering::SeqCst) >= at {
                self.exit = Some(code);
                return Ok(self.exit);
            }
        }
        if *self.killed.lock().unwrap() {
            return Ok(Some(-9));
        }
        Ok(None)
    }

    fn kill_group(&mut self) {
        *self.killed.lock().unwrap() = true;
    }

    // A scripted child honours SIGTERM by ending the way a kill does.
    fn terminate(&mut self) {
        *self.terminated.lock().unwrap() = true;
        *self.killed.lock().unwrap() = true;
    }
}

struct SharedWriter(Arc<Mutex<Vec<u8>>>);

impl Write for SharedWriter {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(buf);
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

pub struct MockExpectation {
    pub program_hint: String,
    pub result: MockResult,
}

pub struct MockRunner {
    pub environment: std::collections::BTreeMap<String, String>,
    pub calls: Vec<CmdSpec>,
    pub spawned_logs: Vec<PathBuf>,
    // Pids of `held` spawns that were not let run yet.
    pub held: Vec<i32>,
    // Per `start_held`: the pid, and run.json as saved then, which is all that a qaren killed at that moment leaves.
    pub started_held: Vec<(i32, String)>,
    // Everything written to each piped child's stdin, in spawn order.
    pub piped_stdin: Vec<Arc<Mutex<Vec<u8>>>>,
    pub piped_killed: Vec<Arc<Mutex<bool>>>,
    pub piped_terminated: Vec<Arc<Mutex<bool>>>,
    pub private_inputs: Vec<Vec<u8>>,
    // (command hint, reason): cancellation starts after a match; -p hints bind the full PID argument.
    pub cancel_after: Option<(String, String)>,
    // (clock ms, reason): cancellation starts once the scripted clock reaches the time.
    pub cancel_at_ms: Option<(u64, String)>,
    // (command substring, ms): the scripted clock advances while a matching command runs.
    pub advance_on: Option<(String, u64)>,
    // Ports whose probe is inconclusive (a timeout, not a refused connect); every other unlisted port refuses.
    pub adb_inconclusive: Vec<u16>,
    // (port, version) of the server a scripted `adb start-server` brings up, taken once.
    pub adb_server_after_start: Option<(u16, u32)>,
    // (port, version) of the adb servers the scripted host runs; the real probe never runs.
    pub adb_servers: Vec<(u16, u32)>,
    // (port, host:devices reply body) of those servers; an unlisted port refuses the connection.
    pub adb_devices: Vec<(u16, String)>,
    // (port, serial, property, answer) of getprop reads through those servers; anything else fails.
    pub adb_props: Vec<(u16, String, String, Result<String, String>)>,
    // Answers to log_lines in read order; once empty, the real count file answers.
    pub scripted_log_lines: VecDeque<Option<u64>>,
    pub scripted_host_readings: VecDeque<Option<HostReading>>,
    pub host_read_times: Vec<u64>,
    // (pid, clock ms): spawn_group children the kernel reports as exited from that time on; every other
    // pid is not known to have exited.
    pub exited_children: Vec<(i32, u64)>,
    // Every pid whose exit was asked about, in order.
    pub child_reads: Vec<i32>,
    // Loopback ports that refuse a connection; every other port proves nothing.
    pub refusing_ports: Vec<u16>,
    // Why no command can be given a private terminal; None when one can. Run commands that need one then fail
    // with it unless their script fails already; scripted spawns still succeed.
    pub no_terminal: Option<String>,
    // What left_running answers, once.
    pub left: Option<String>,
    // How long one loopback connect takes on the scripted clock.
    pub connect_takes_ms: u64,
    script: VecDeque<MockExpectation>,
    // Spawn_group logs hold only the withheld line, as in a run with runtime inputs; the
    // recording-started marker still follows the scripted output.
    pub withhold_logs: bool,
    // Shared with scripted children that exit at a clock time.
    now_ms: Arc<AtomicU64>,
}

impl MockRunner {
    pub fn new() -> Self {
        MockRunner {
            environment: Default::default(),
            calls: Vec::new(),
            spawned_logs: Vec::new(),
            held: Vec::new(),
            started_held: Vec::new(),
            piped_stdin: Vec::new(),
            piped_killed: Vec::new(),
            piped_terminated: Vec::new(),
            private_inputs: Vec::new(),
            cancel_after: None,
            cancel_at_ms: None,
            advance_on: None,
            adb_inconclusive: Vec::new(),
            adb_server_after_start: None,
            adb_servers: Vec::new(),
            adb_devices: Vec::new(),
            adb_props: Vec::new(),
            scripted_log_lines: VecDeque::new(),
            scripted_host_readings: VecDeque::new(),
            host_read_times: Vec::new(),
            exited_children: Vec::new(),
            child_reads: Vec::new(),
            refusing_ports: Vec::new(),
            no_terminal: None,
            left: None,
            connect_takes_ms: 0,
            script: VecDeque::new(),
            withhold_logs: false,
            now_ms: Arc::new(AtomicU64::new(1_770_000_000_000)),
        }
    }

    // A child that runs for `after_ms` on the scripted clock, then exits with `code`.
    pub fn expect_spawn_piped_exiting_after(
        &mut self,
        program_hint: &str,
        pid: i32,
        code: i32,
        after_ms: u64,
    ) {
        self.script.push_back(MockExpectation {
            program_hint: program_hint.to_string(),
            result: MockResult::SpawnPiped {
                pid,
                stdout: String::new(),
                exit: None,
                hold: HoldStdout::Close,
                exit_after: Some((code, after_ms)),
                log: String::new(),
            },
        });
    }

    pub fn expect_spawn_piped(
        &mut self,
        program_hint: &str,
        pid: i32,
        stdout: &str,
        exit: Option<i32>,
    ) {
        // A child that never exits on its own keeps its pipe open until it is killed.
        let hold = if exit.is_some() {
            HoldStdout::Close
        } else {
            HoldStdout::UntilKill
        };
        self.expect_spawn_piped_holding(program_hint, pid, stdout, exit, hold);
    }

    pub fn expect_spawn_piped_holding(
        &mut self,
        program_hint: &str,
        pid: i32,
        stdout: &str,
        exit: Option<i32>,
        hold: HoldStdout,
    ) {
        self.script.push_back(MockExpectation {
            program_hint: program_hint.to_string(),
            result: MockResult::SpawnPiped {
                pid,
                stdout: stdout.to_string(),
                exit,
                hold,
                exit_after: None,
                log: String::new(),
            },
        });
    }

    // A child that writes `log` to its stderr log, then exits with `exit`.
    pub fn expect_spawn_piped_logging(
        &mut self,
        program_hint: &str,
        pid: i32,
        log: &str,
        exit: i32,
    ) {
        self.script.push_back(MockExpectation {
            program_hint: program_hint.to_string(),
            result: MockResult::SpawnPiped {
                pid,
                stdout: String::new(),
                exit: Some(exit),
                hold: HoldStdout::Close,
                exit_after: None,
                log: log.to_string(),
            },
        });
    }

    pub fn piped_stdin_text(&self, index: usize) -> String {
        String::from_utf8_lossy(&self.piped_stdin[index].lock().unwrap()).into_owned()
    }

    pub fn expect_run(&mut self, program_hint: &str, output: CmdOutput) {
        self.script.push_back(MockExpectation {
            program_hint: program_hint.to_string(),
            result: MockResult::Run(output),
        });
    }

    pub fn expect_spawn(&mut self, program_hint: &str, spawned: Spawned) {
        self.script.push_back(MockExpectation {
            program_hint: program_hint.to_string(),
            result: MockResult::Spawn(Ok(spawned), None),
        });
    }

    pub fn expect_spawn_failure(&mut self, program_hint: &str, message: &str) {
        self.script.push_back(MockExpectation {
            program_hint: program_hint.to_string(),
            result: MockResult::Spawn(Err(std::io::Error::other(message)), None),
        });
    }

    pub fn expect_spawn_with_log(
        &mut self,
        program_hint: &str,
        spawned: Spawned,
        log_content: &str,
    ) {
        self.script.push_back(MockExpectation {
            program_hint: program_hint.to_string(),
            result: MockResult::Spawn(Ok(spawned), Some(log_content.to_string())),
        });
    }

    pub fn remaining(&self) -> usize {
        self.script.len()
    }

    fn next_for(&mut self, spec: &CmdSpec) -> MockExpectation {
        let expectation = self
            .script
            .pop_front()
            .unwrap_or_else(|| panic!("unexpected command: {}", spec.rendered()));
        let hint = &expectation.program_hint;
        assert!(
            spec.rendered().contains(hint.as_str()),
            "expected command containing {hint:?}, got {:?}",
            spec.rendered()
        );
        expectation
    }
}

impl Default for MockRunner {
    fn default() -> Self {
        Self::new()
    }
}

impl Runner for MockRunner {
    fn private_terminal(&mut self) -> Result<(), String> {
        self.no_terminal.clone().map_or(Ok(()), Err)
    }
    fn left_running(&mut self) -> Option<String> {
        self.left.take()
    }
    fn env_var(&self, name: &str) -> Option<String> {
        self.environment.get(name).cloned()
    }
    fn env_names(&self) -> Vec<String> {
        self.environment.keys().cloned().collect()
    }
    fn adb_server_absent(&self, port: u16) -> bool {
        !self.adb_servers.iter().any(|(p, _)| *p == port) && !self.adb_inconclusive.contains(&port)
    }
    fn loopback_refuses(&self, port: u16) -> bool {
        self.now_ms.fetch_add(self.connect_takes_ms, Ordering::SeqCst);
        self.refusing_ports.contains(&port)
    }
    fn child_exited(&mut self, pid: i32) -> bool {
        self.child_reads.push(pid);
        let now = self.now_ms.load(Ordering::SeqCst);
        self.exited_children
            .iter()
            .any(|(child, at_ms)| *child == pid && now >= *at_ms)
    }
    fn adb_server_version(&self, port: u16) -> Result<u32, String> {
        self.adb_servers
            .iter()
            .find(|(p, _)| *p == port)
            .map(|(_, version)| *version)
            .ok_or_else(|| "connection refused".to_string())
    }
    fn adb_server_devices(&self, port: u16) -> Result<String, String> {
        self.adb_devices
            .iter()
            .find(|(p, _)| *p == port)
            .map(|(_, listed)| listed.clone())
            .ok_or_else(|| "connection refused".to_string())
    }
    fn adb_server_getprop(&self, port: u16, serial: &str, prop: &str) -> Result<String, String> {
        self.adb_props
            .iter()
            .find(|(p, s, name, _)| *p == port && s == serial && name == prop)
            .map(|(_, _, _, answer)| answer.clone())
            .unwrap_or_else(|| Err(format!("no scripted {prop} for {serial} on port {port}")))
    }
    fn execute(&mut self, spec: &CmdSpec, _interruptible: bool) -> CmdOutput {
        // Scripts answer one start-time read per identity, as 2.6.0 and older record it.
        if spec.label == crate::runrecord::UTC_START {
            return CmdOutput::failed(1, "start time in UTC not scripted");
        }
        // Unscripted diagnostics stay unavailable in fixtures for unrelated run behavior.
        if matches!(
            spec.label.as_str(),
            "host-sample"
                | "device-helpers"
                | "driver-preflight"
                | "driver-attach-check"
                | "adb-tcp-tables"
                | crate::runrecord::START_RECHECK
                | crate::host_capacity::BUILD_PROBE
        ) && !self
            .script
            .front()
            .is_some_and(|e| spec.rendered().contains(&e.program_hint))
        {
            return CmdOutput::failed(1, "host sample not scripted");
        }
        self.calls.push(spec.clone());
        if spec.label == "adb-start-server" {
            self.adb_servers.extend(self.adb_server_after_start.take());
        }
        if let Some((hint, ms)) = &self.advance_on {
            if spec.rendered().contains(hint.as_str()) {
                self.now_ms.fetch_add(*ms, Ordering::SeqCst);
            }
        }
        match self.next_for(spec).result {
            MockResult::Run(output) => match &self.no_terminal {
                Some(reason) if spec.private_terminal && output.ok() => {
                    CmdOutput::failed(1, reason)
                }
                _ => output,
            },
            MockResult::Spawn(..) | MockResult::SpawnPiped { .. } => {
                panic!("expected run, script had spawn for {}", spec.rendered())
            }
        }
    }

    fn execute_private(
        &mut self,
        spec: &CmdSpec,
        input: &[u8],
        interruptible: bool,
    ) -> PrivateOutput {
        self.private_inputs.push(input.to_vec());
        let output = self.execute(spec, interruptible);
        let printed = [output.stdout.as_bytes(), output.stderr.as_bytes()];
        let stop = spec.app_start.as_ref().and_then(|start| start.stop(printed, output.exit_code));
        PrivateOutput { output, exact: true, stop }
    }

    fn spawn_piped_unchecked(
        &mut self,
        spec: &CmdSpec,
        stderr_log: &Path,
    ) -> std::io::Result<PipedChild> {
        self.calls.push(spec.clone());
        self.spawned_logs.push(stderr_log.to_path_buf());
        match self.next_for(spec).result {
            MockResult::Spawn(Err(error), _) => Err(error),
            MockResult::SpawnPiped {
                pid,
                stdout,
                exit,
                hold,
                exit_after,
                log,
            } => {
                if !log.is_empty() {
                    use std::io::Write;
                    std::fs::OpenOptions::new()
                        .create(true)
                        .append(true)
                        .open(stderr_log)?
                        .write_all(log.as_bytes())?;
                }
                let spawned_at = self.now_ms.load(Ordering::SeqCst);
                let exit_at = exit_after.map(|(code, after)| (code, spawned_at + after));
                let stdin = Arc::new(Mutex::new(Vec::new()));
                let killed = Arc::new(Mutex::new(false));
                self.piped_stdin.push(stdin.clone());
                self.piped_killed.push(killed.clone());
                let terminated = Arc::new(Mutex::new(false));
                self.piped_terminated.push(terminated.clone());
                Ok(PipedChild {
                    pid,
                    stdin: Box::new(SharedWriter(stdin)),
                    stdout: Box::new(HeldStdout {
                        script: std::io::Cursor::new(stdout.into_bytes()),
                        hold,
                        killed: killed.clone(),
                    }),
                    handle: Box::new(MockChildHandle {
                        exit,
                        exit_at,
                        clock: self.now_ms.clone(),
                        killed,
                        terminated,
                    }),
                })
            }
            _ => panic!(
                "expected spawn_piped, script had another shape for {}",
                spec.rendered()
            ),
        }
    }

    fn spawn_group_unchecked(
        &mut self,
        spec: &CmdSpec,
        log_path: &Path,
    ) -> std::io::Result<Spawned> {
        self.calls.push(spec.clone());
        self.spawned_logs.push(log_path.to_path_buf());
        match self.next_for(spec).result {
            MockResult::Spawn(result, log_content) => {
                if let Some(content) = log_content {
                    let logged = if self.withhold_logs {
                        "[private output withheld]\n"
                    } else {
                        content.as_str()
                    };
                    let _ = std::fs::write(log_path, logged);
                    // As the drain does: the marker follows the child's output, not the log file.
                    if let Some(marker) = &spec.recording_started {
                        if content.contains(log::RECORDING_STARTED) {
                            let _ = std::fs::write(marker, "1\n");
                        }
                    }
                }
                if let (true, Ok(spawned)) = (spec.held, &result) {
                    self.held.push(spawned.pid);
                }
                result
            }
            _ => panic!(
                "expected spawn, script had another shape for {}",
                spec.rendered()
            ),
        }
    }

    fn start_held(&mut self, pid: i32) -> std::io::Result<()> {
        let Some(at) = self.held.iter().position(|held| *held == pid) else {
            return Err(std::io::Error::other("no such held command"));
        };
        self.held.remove(at);
        let run_dir = self.spawned_logs.last().and_then(|log| log.ancestors().nth(2));
        let saved = run_dir.and_then(|dir| std::fs::read_to_string(dir.join("run.json")).ok());
        self.started_held.push((pid, saved.unwrap_or_default()));
        Ok(())
    }

    fn sleep(&mut self, duration: Duration) {
        self.now_ms
            .fetch_add(duration.as_millis() as u64, Ordering::SeqCst);
    }

    fn log_lines(&mut self, log: &Path) -> Option<u64> {
        match self.scripted_log_lines.pop_front() {
            Some(count) => count,
            None => log::read_line_count(log),
        }
    }

    fn now_epoch_ms(&self) -> u64 {
        self.now_ms.load(Ordering::SeqCst)
    }

    fn commands_executed(&self) -> u64 {
        self.calls.len() as u64
    }
    fn host_reading(&mut self) -> Option<HostReading> {
        self.host_read_times.push(self.monotonic_ms());
        self.scripted_host_readings.pop_front().flatten()
    }

    fn cancellation(&self) -> Option<String> {
        if let Some((at, reason)) = &self.cancel_at_ms {
            if self.now_ms.load(Ordering::SeqCst) >= *at {
                return Some(reason.clone());
            }
        }
        let (after, reason) = self.cancel_after.as_ref()?;
        self.calls
            .iter()
            .any(|call| {
                // A recorded owner probe may have a PID such as 900003 while
                // the scripted core is 9000. Keep non-PID hints unchanged, but
                // never turn a PID prefix into an early cancellation.
                if let Some(pid) = after
                    .strip_prefix("-p ")
                    .and_then(|tail| tail.split_whitespace().next())
                {
                    if !call
                        .args
                        .windows(2)
                        .any(|pair| pair[0] == "-p" && pair[1] == pid)
                    {
                        return false;
                    }
                }
                call.rendered().contains(after.as_str())
            })
            .then(|| reason.clone())
    }
}

#[cfg(test)]
mod deadline_tests {
    use super::*;

    #[test]
    fn host_memory_probes_keep_timeouts_and_cancellation_after_build_expiry() {
        let mut inner = MockRunner::new();
        inner.expect_run("vm_stat", CmdOutput::success("Pages free: 2097152."));
        inner.expect_run(
            "sysctl",
            CmdOutput::success("kern.memorystatus_vm_pressure_level: 4"),
        );
        let mut runner = DeadlineRunner {
            inner: &mut inner,
            deadline_ms: 0,
        };
        let sample = crate::host_capacity::sample(&mut runner, "macos");
        assert_eq!(
            sample.pressure,
            Some(crate::host_capacity::Pressure::Critical)
        );
        assert!(sample.memory_constrained());
        assert_eq!(inner.remaining(), 0);
        assert!(inner.calls.iter().all(|call| call.timeout_seconds == 3));
        let calls = inner.calls.len();
        inner.cancel_at_ms = Some((0, "cancelled".into()));
        let mut runner = DeadlineRunner {
            inner: &mut inner,
            deadline_ms: 0,
        };
        let sample = crate::host_capacity::sample(&mut runner, "macos");
        assert!(sample.memory_unread());
        assert_eq!(inner.calls.len(), calls);
    }

    #[test]
    fn admission_retry_child_stays_within_the_original_allowance() {
        let mut inner = RealRunner::new();
        let started = Instant::now();
        let deadline_ms = inner.monotonic_ms() + 30_000;
        let mut runner = DeadlineRunner {
            inner: &mut inner,
            deadline_ms,
        };
        let spec = CmdSpec::new("admission-probe", "sh", &["-c", "sleep 16"], 30);
        assert!(runner.run(&spec).ok());
        runner.sleep(Duration::from_millis(500));
        assert!(runner.run(&spec).timed_out);
        assert!(started.elapsed() < Duration::from_millis(30_200));
    }

    #[test]
    fn build_window_caps_fingerprint_and_all_spawn_paths() {
        let mut inner = MockRunner::new();
        inner
            .environment
            .insert("TOKEN_NAME".into(), "synthetic".into());
        inner.expect_run("fingerprint:generate", CmdOutput::success("{}"));
        inner.expect_run("private-probe", CmdOutput::success("private"));
        inner.expect_spawn(
            "group",
            Spawned {
                pid: 101,
                pgid: 101,
            },
        );
        inner.expect_spawn_piped("piped", 102, "", Some(0));
        let deadline_ms = inner.monotonic_ms() + 1000;
        let mut runner = DeadlineRunner {
            inner: &mut inner,
            deadline_ms,
        };
        assert_eq!(runner.env_var("TOKEN_NAME").as_deref(), Some("synthetic"));
        assert!(runner.env_names().contains(&"TOKEN_NAME".into()));
        assert!(runner
            .run(&CmdSpec::new(
                "fingerprint",
                "node",
                &["fingerprint:generate", "--platform", "ios"],
                120
            ))
            .ok());
        assert!(runner
            .run_private(&CmdSpec::new("private", "private-probe", &[], 20), b"input")
            .clean());
        runner
            .spawn_group(
                &CmdSpec::new("group", "group", &[], 60),
                Path::new("unused"),
            )
            .unwrap();
        runner
            .spawn_piped(
                &CmdSpec::new("piped", "piped", &[], 60),
                Path::new("unused"),
            )
            .unwrap();
        runner.sleep(Duration::from_secs(1));
        let spec = CmdSpec::new("expired", "must-not-start", &[], 60);
        assert!(runner.run(&spec).timed_out);
        assert!(runner.run_private(&spec, b"").timed_out());
        assert_eq!(
            runner
                .spawn_group(&spec, Path::new("unused"))
                .unwrap_err()
                .kind(),
            std::io::ErrorKind::TimedOut
        );
        assert!(runner.spawn_piped(&spec, Path::new("unused")).is_err());
        assert_eq!(inner.calls.len(), 4);
        assert!(inner.calls.iter().all(|spec| spec.timeout_seconds == 1));
        assert_eq!(inner.remaining(), 0);
    }

    #[test]
    fn an_expired_build_window_never_blocks_build_teardown() {
        let mut inner = MockRunner::new();
        inner.expect_run("ps -A", CmdOutput::success("1 1 S\n5000 5000 S\n"));
        inner.expect_run("/bin/kill -TERM -- -5000", CmdOutput::success(""));
        let deadline_ms = inner.monotonic_ms();
        let mut runner = DeadlineRunner {
            inner: &mut inner,
            deadline_ms,
        };
        assert!(
            runner
                .run(&CmdSpec::new("productive", "must-not-start", &[], 60))
                .timed_out
        );
        let mut cleanup = CleanupRunner(&mut runner);
        let inventory = cleanup.run(&CmdSpec::new("ps-groups", "ps", &["-A"], 10));
        let kill = cleanup.run(&CmdSpec::new(
            "kill-group",
            "/bin/kill",
            &["-TERM", "--", "-5000"],
            10,
        ));
        assert!(inventory.ok() && kill.ok());
        assert_eq!(inner.calls.len(), 2);
        assert!(inner.calls.iter().all(|spec| spec.timeout_seconds == 10));
        assert_eq!(inner.remaining(), 0);
    }
}

#[cfg(test)]
mod exited_unreaped_tests {
    use super::exited_unreaped;

    #[test]
    fn a_running_child_an_exited_child_and_a_stranger_are_told_apart() {
        let mut child = std::process::Command::new("sleep").arg("30").spawn().unwrap();
        let pid = child.id() as i32;
        assert!(!exited_unreaped(pid).unwrap());
        child.kill().unwrap();
        let began = std::time::Instant::now();
        while !exited_unreaped(pid).unwrap() {
            assert!(began.elapsed() < std::time::Duration::from_secs(10));
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        // Observing the exit did not collect it: the wait still finds the child.
        assert!(child.wait().is_ok());
        // A reaped child, like any process that is not this one's child, has no answer: the
        // caller must not treat its group id as its own.
        let error = exited_unreaped(pid).unwrap_err();
        assert_eq!(error.raw_os_error(), Some(libc::ECHILD));
        assert_eq!(
            exited_unreaped(1).unwrap_err().raw_os_error(),
            Some(libc::ECHILD)
        );
    }
}

#[cfg(test)]
mod session_tests {
    use super::{settle_session, spawn_leader, still_running, terminal, AllLeft, Left};
    use std::process::Command;

    // The rule for the step that ends what a pnpm call leaves: no KILL without an exited, unreaped child as its proof.
    #[test]
    fn a_leader_that_still_runs_is_named_and_not_killed() {
        let terminal = terminal::open().unwrap();
        let mut sleep = Command::new("/bin/sleep");
        let mut child = spawn_leader(sleep.arg("30"), Some(&terminal)).unwrap();
        let pid = child.id() as i32;
        let left = AllLeft::default();
        settle_session(&left, "pnpm-install", pid, true);
        std::thread::sleep(std::time::Duration::from_millis(200));
        let running = child.try_wait().unwrap().is_none();
        let told = still_running(&left.lock().unwrap());
        child.kill().unwrap();
        child.wait().unwrap();
        assert!(running, "a running leader was killed");
        let told = told.unwrap();
        assert!(told.starts_with("unresolved: 1 still running"), "{told}");
        assert!(
            told.contains(&format!("{pid} (from pnpm-install)")),
            "{told}"
        );
    }

    // The receipt must never read as clean when nobody could look.
    #[test]
    fn a_session_that_could_not_be_listed_is_told_as_unknown() {
        let left = Left {
            label: "pnpm-install".into(),
            leader: 1,
            pids: Err("Too many open files (os error 24)".into()),
        };
        let told = still_running(&[left]).unwrap();
        assert!(
            told.starts_with("unknown: ")
                && told.ends_with(": pnpm-install (Too many open files (os error 24))"),
            "{told}"
        );
    }

    // For a child of fork: its first thread ends, and a second one waits for a signal on the child's copy of `stack`.
    #[cfg(target_os = "linux")]
    fn end_first_thread(stack: &mut [u128]) -> ! {
        extern "C" fn wait(_: *mut libc::c_void) -> libc::c_int {
            loop {
                // SAFETY: pause only waits.
                unsafe { libc::pause() };
            }
        }
        let stack_end = stack.as_mut_ptr_range().end.cast();
        let thread = libc::CLONE_VM | libc::CLONE_SIGHAND | libc::CLONE_THREAD;
        // SAFETY: only system calls, and nothing else uses `stack`.
        unsafe {
            libc::alarm(60); // Ends it when the test cannot. A child of fork does not get its parent's alarm.
            libc::clone(wait, stack_end, thread, std::ptr::null_mut());
            libc::syscall(libc::SYS_exit, 0);
        }
        unreachable!()
    }

    // A child of fork that leads a session. However a test ends, this ends the child and its group, and collects it.
    #[cfg(target_os = "linux")]
    struct Leader(i32);

    #[cfg(target_os = "linux")]
    impl Drop for Leader {
        fn drop(&mut self) {
            // SAFETY: only this collects the child, so nobody else can have its number. The child goes first, because
            // one that was killed adds no process to its group.
            unsafe {
                libc::kill(self.0, libc::SIGKILL);
                libc::kill(-self.0, libc::SIGKILL);
                libc::waitpid(self.0, std::ptr::null_mut(), 0);
            }
        }
    }

    #[cfg(target_os = "linux")]
    fn wait_for(what: &str, mut done: impl FnMut() -> bool) {
        let began = std::time::Instant::now();
        while !done() {
            assert!(
                began.elapsed() < std::time::Duration::from_secs(10),
                "{what}"
            );
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
    }

    #[cfg(target_os = "linux")]
    fn first_thread_has_ended(pid: i32) -> bool {
        std::fs::read_to_string(format!("/proc/{pid}/stat")).is_ok_and(|stat| stat.contains(") Z "))
    }

    // The bug: Linux shows a process as ended when only its first thread is, so a receipt left out a living worker.
    #[test]
    #[cfg(target_os = "linux")]
    fn a_worker_whose_first_thread_has_ended_is_named_until_the_last_one_ends() {
        let mut stack = vec![0u128; 4096];
        // SAFETY: the child only makes system calls.
        let pid = unsafe {
            let pid = libc::fork();
            if pid == 0 {
                libc::setsid();
                end_first_thread(&mut stack);
            }
            pid
        };
        assert!(pid > 0);
        let _ends = Leader(pid);
        let told = || {
            let left = AllLeft::default();
            settle_session(&left, "pnpm-install", pid, true);
            let left = left.lock().unwrap();
            still_running(&left)
        };
        wait_for("the first thread did not end", || {
            first_thread_has_ended(pid)
        });
        let while_it_runs = told();
        // SAFETY: a signal to this process's own child, which is not reaped yet.
        unsafe { libc::kill(pid, libc::SIGKILL) };
        wait_for("the process did not end", || {
            super::exited_unreaped(pid).unwrap()
        });
        let once_ended = told();
        let named = format!("{pid} (from pnpm-install)");
        assert!(
            while_it_runs
                .as_ref()
                .is_some_and(|told| told.contains(&named)),
            "{while_it_runs:?}"
        );
        assert_eq!(once_ended, None);
    }

    // The rule that naming such a worker changes no lock. The bug: QaReN then also waited until the worker had ended, and
    // gave back an install lock that it keeps without that wait.
    #[test]
    #[cfg(target_os = "linux")]
    fn a_worker_that_is_still_ending_is_named_without_a_longer_stop() {
        let mut stack = vec![0u128; 4096];
        // SAFETY: the children only make system calls.
        let leader = unsafe {
            let leader = libc::fork();
            if leader == 0 {
                libc::setsid();
                libc::alarm(60);
                if libc::fork() == 0 {
                    end_first_thread(&mut stack);
                }
                loop {
                    libc::pause();
                }
            }
            leader
        };
        assert!(leader > 0);
        let _ends = Leader(leader);
        let children = format!("/proc/{leader}/task/{leader}/children");
        let mut worker = 0;
        wait_for("the worker did not start", || {
            let listed = std::fs::read_to_string(&children).unwrap();
            worker = listed.split(' ').next().unwrap().parse().unwrap_or(0);
            first_thread_has_ended(worker)
        });
        let threads = std::fs::read_dir(format!("/proc/{worker}/task")).unwrap();
        let mut threads = threads.map(|entry| entry.unwrap().file_name().into_string().unwrap());
        let second = threads.find(|thread| *thread != worker.to_string());
        let second: i32 = second.unwrap().parse().unwrap();
        let none = std::ptr::null_mut::<libc::c_void>();
        // Holds the killed thread before its end, as a slow disk can.
        // SAFETY: ptrace gets no memory of this process.
        let held =
            unsafe { libc::ptrace(libc::PTRACE_SEIZE, second, none, libc::PTRACE_O_TRACEEXIT) };
        assert_eq!(held, 0, "{}", std::io::Error::last_os_error());
        // SAFETY: a signal to this process's own child.
        unsafe { libc::kill(leader, libc::SIGKILL) };
        wait_for("the leader did not end", || {
            super::exited_unreaped(leader).unwrap()
        });
        let left = AllLeft::default();
        let began = std::time::Instant::now();
        settle_session(&left, "pnpm-install", leader, true);
        let took = began.elapsed();
        let left = left.lock().unwrap();
        let while_it_ends = still_running(&left);
        let how = libc::__WALL | libc::WNOHANG;
        wait_for("the worker was not signalled", || {
            // SAFETY: waitpid writes nothing through a null pointer.
            unsafe { libc::waitpid(second, std::ptr::null_mut(), how) == second }
        });
        // SAFETY: ptrace gets no memory of this process.
        unsafe { libc::ptrace(libc::PTRACE_DETACH, second, none, none) };
        wait_for("the worker did not end", || still_running(&left).is_none());
        assert!(took < std::time::Duration::from_secs(2), "{took:?}");
        assert_eq!(
            while_it_ends.unwrap(),
            format!("unresolved: 1 still running in a process group QaReN started: {worker} (from pnpm-install)")
        );
    }

    // The same bug while a thread that is not the first replaces the process: no test can hold these states, so these
    // are lines that Linux 7.0 showed for processes that never ended.
    #[test]
    #[cfg(target_os = "linux")]
    fn a_process_that_one_of_its_threads_replaces_has_not_ended() {
        for stat in [
            "1911073 (exe) Z 1911072 1911073 1911073 0 -1 4228108 23530 0 0 0 1 8 0 0 20 0 2 0 16001997 0 0",
            "1911073 (exe) Z 0 -1 -1 0 -1 4228108 314803 0 0 0 20 94 0 0 20 0 0 0 16001997 0 0",
            "1911073 (exe) X 0 -1 -1 0 -1 4228108 40918 0 0 0 2 13 0 0 20 0 0 0 16001997 0 0",
        ] {
            assert!(
                super::life_in(stat.as_bytes()) == super::Life::InDoubt,
                "{stat}"
            );
        }
    }

    // The kernel refuses `call` to the calling thread from now on, as a security policy can.
    #[cfg(target_os = "linux")]
    fn refuse(call: libc::c_long) {
        use libc::{BPF_ABS, BPF_JEQ, BPF_JMP, BPF_JUMP, BPF_K, BPF_LD, BPF_RET, BPF_STMT, BPF_W};
        let (load, equal, answer) = (
            (BPF_LD | BPF_W | BPF_ABS) as u16,
            (BPF_JMP | BPF_JEQ | BPF_K) as u16,
            (BPF_RET | BPF_K) as u16,
        );
        let refused = libc::SECCOMP_RET_ERRNO | libc::EPERM as u32;
        // SAFETY: the filter reads the number of the call, which comes first, and outlives the prctl that copies it.
        unsafe {
            let mut steps = [
                BPF_STMT(load, 0),
                BPF_JUMP(equal, call as u32, 0, 1),
                BPF_STMT(answer, refused),
                BPF_STMT(answer, libc::SECCOMP_RET_ALLOW),
            ];
            let filter = libc::sock_fprog {
                len: steps.len() as u16,
                filter: steps.as_mut_ptr(),
            };
            let (on, none, mode) = (
                1 as libc::c_ulong,
                0 as libc::c_ulong,
                libc::SECCOMP_MODE_FILTER,
            );
            assert_eq!(
                libc::prctl(libc::PR_SET_NO_NEW_PRIVS, on, none, none, none),
                0
            );
            assert_eq!(
                libc::prctl(libc::PR_SET_SECCOMP, mode as libc::c_ulong, &filter),
                0
            );
        }
    }

    // The bug: a refused lookup counted as a process that is gone, so a receipt could look clean while a worker ran.
    #[test]
    #[cfg(target_os = "linux")]
    fn a_process_that_the_kernel_refuses_to_look_up_is_told_as_unknown() {
        let terminal = terminal::open().unwrap();
        let mut sleep = Command::new("/bin/sleep");
        let mut child = spawn_leader(sleep.arg("30"), Some(&terminal)).unwrap();
        let pid = child.id() as i32;
        let (session, group) = (libc::SYS_getsid, libc::SYS_getpgid);
        // Refused from the look after the command on, or only for the later look for the receipt.
        let told = [
            (session, true),
            (group, true),
            (session, false),
            (group, false),
        ]
        .map(|(call, at_once)| {
            // A thread of its own, because the refusal lasts as long as the thread.
            let looks = std::thread::spawn(move || {
                let left = AllLeft::default();
                if at_once {
                    refuse(call);
                }
                settle_session(&left, "pnpm-install", pid, true);
                if !at_once {
                    refuse(call);
                }
                let left = left.lock().unwrap();
                still_running(&left)
            });
            looks.join().unwrap()
        });
        child.kill().unwrap();
        child.wait().unwrap();
        for told in told {
            let told = told.expect("told as nothing left");
            assert!(
                told.starts_with("unknown: ")
                    && told.ends_with(": pnpm-install (Operation not permitted (os error 1))"),
                "{told}"
            );
        }
    }

    #[test]
    #[cfg(target_os = "linux")]
    fn a_group_that_the_kernel_refuses_to_name_leaves_the_process_list_unknown() {
        use crate::adapters::metro::{group_presence, GroupPresence};
        use crate::exec::{CmdOutput, MockRunner};
        let pid = std::process::id();
        let looks = std::thread::spawn(move || {
            refuse(libc::SYS_getpgid);
            let mut runner = MockRunner::new();
            let list = format!("1 1 Ss\n{pid} 4294967295 S+\n");
            runner.expect_run("ps -A", CmdOutput::success(&list));
            group_presence(&mut runner, 9000)
        });
        assert_eq!(looks.join().unwrap(), GroupPresence::Unknown);
    }
}
