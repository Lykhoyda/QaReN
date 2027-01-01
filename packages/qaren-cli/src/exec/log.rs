use super::terminal::Terminal;
use super::StartStop;
use std::io::{self, Read, Write};
use std::os::fd::{AsFd, AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::os::unix::net::UnixStream;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

pub const HELPER_ARG: &str = "--internal-redact-log";
// The helper also drains the child's stderr from fd 3 into the same log.
pub const WITHHOLD_ARG: &str = "--private-output-withheld";
pub const PAIRED_ARG: &str = "--stderr-fd3";
const KEY_CONTROL_ARG: &str = "--redaction-key-control";
const BUNDLE_REQUESTS_ARG: &str = "--bundle-requests";
pub const LINE_COUNT_ARG: &str = "--line-count";
// Two descriptor numbers: the private terminal this helper holds and reads for the command it logs.
const TERMINAL_ARG: &str = "--terminal";
const RECORDING_STARTED_ARG: &str = "--recording-started";
const START_STOP_ARG: &str = "--start-stop";
// What `xcrun simctl io <udid> recordVideo` prints once frames are being captured.
pub const RECORDING_STARTED: &str = "Recording started";
const LINE_COUNT_INTERVAL: Duration = Duration::from_secs(1);
// A command with this DEBUG gets its bundle requests, and the apps whose bundle has run, counted.
pub const METRO_REQUEST_LOG: &str = "Metro:Server,Metro:HMR";
const REQUEST_RECEIVED: &str = "Metro:Server Handling request: ";
// Metro 0.83.2 and later print this when an app registers for updates. An iOS app does that once its bundle has run.
const APP_REGISTERED: &str = "Metro:HMR Registering entry point: ";
const DRAIN_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_LINE: usize = 64 * 1024;

pub(super) struct LogDrain {
    child: Child,
    control: UnixStream,
    // Where the helper keeps why a pnpm app's program was not started. Set only for such a start.
    stop: Option<PathBuf>,
    // The process whose output this is, once a spawn_group start has one.
    pub(super) leader: Option<i32>,
}

impl LogDrain {
    pub(super) fn spawn(
        executable: &Path,
        path: &Path,
        withhold: bool,
        core_log: bool,
        line_count: Option<&Path>,
        app_start: bool,
        terminal: Option<&Terminal>,
    ) -> io::Result<(Self, UnixStream)> {
        let (drain, output, _) = Self::start(
            executable, path, false, withhold, false, core_log, line_count, None, app_start, terminal,
        )?;
        Ok((drain, output))
    }

    // One helper for both streams of a child, so a key mention on either withholds both.
    pub(super) fn spawn_paired(
        executable: &Path,
        path: &Path,
        withhold: bool,
        count_bundle_requests: bool,
        line_count: Option<&Path>,
        recording_started: Option<&Path>,
        app_start: bool,
        terminal: Option<&Terminal>,
    ) -> io::Result<(Self, UnixStream, UnixStream)> {
        let (drain, output, error) = Self::start(
            executable,
            path,
            true,
            withhold,
            count_bundle_requests,
            false,
            line_count,
            recording_started,
            app_start,
            terminal,
        )?;
        Ok((
            drain,
            output,
            error.expect("paired drain has a stderr input"),
        ))
    }

    fn start(
        executable: &Path,
        path: &Path,
        paired: bool,
        withhold: bool,
        count_bundle_requests: bool,
        core_log: bool,
        line_count: Option<&Path>,
        recording_started: Option<&Path>,
        app_start: bool,
        terminal: Option<&Terminal>,
    ) -> io::Result<(Self, UnixStream, Option<UnixStream>)> {
        let stop = app_start.then(|| start_stop_path(path));
        if let Some(stop) = &stop {
            // An earlier start's word must never answer for this one.
            match std::fs::remove_file(stop) {
                Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(e),
                _ => {}
            }
        }
        let mut options = std::fs::OpenOptions::new();
        options.create(true).append(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let log = options.open(path)?;
        // Withholding truncates this command's output away, which only a regular file allows.
        if !log.metadata()?.is_file() {
            return Err(io::Error::other("command log must be a regular file"));
        }
        let (input, output) = UnixStream::pair()?;
        let (control, child_control) = UnixStream::pair()?;
        control.set_read_timeout(Some(DRAIN_TIMEOUT))?;
        control.set_write_timeout(Some(DRAIN_TIMEOUT))?;
        let second = if paired {
            Some(UnixStream::pair()?)
        } else {
            None
        };
        // A separate group drains through target SIGKILL and survives a detached prepare.
        let key = serde_json::to_vec(&std::env::var("TYPESAFE_API_KEY").ok())
            .map_err(io::Error::other)?;
        let key_len = u32::try_from(key.len()).map_err(io::Error::other)?;
        let withheld = withhold
            || if core_log {
                crate::redact::private_output_mode()
            } else {
                crate::redact::withholds_command_output()
            };
        let mut redaction_values = if core_log && !withheld {
            crate::redact::log_redaction_values()
        } else {
            Vec::new()
        };
        let github_values = crate::redact::github_auth_values();
        let withheld = withheld
            || github_values
                .iter()
                .any(|value| value.contains(['\r', '\n']));
        redaction_values.extend(github_values);
        let values = serde_json::to_vec(&redaction_values).map_err(io::Error::other)?;
        let values_len = u32::try_from(values.len()).map_err(io::Error::other)?;
        let listed =
            serde_json::to_vec(&crate::redact::listed_texts()).map_err(io::Error::other)?;
        let listed_len = u32::try_from(listed.len()).map_err(io::Error::other)?;
        let mut command = Command::new(executable);
        command
            .arg(HELPER_ARG)
            .arg(KEY_CONTROL_ARG)
            .stdin(Stdio::from(OwnedFd::from(input)))
            .stdout(Stdio::from(OwnedFd::from(child_control)))
            .stderr(log)
            .process_group(0);
        if let Some((stderr_input, _)) = &second {
            let fd = stderr_input.as_raw_fd();
            command.arg(PAIRED_ARG);
            // SAFETY: only async-signal-safe dup2/fcntl run between fork and exec.
            unsafe {
                command.pre_exec(move || {
                    if fd == 3 {
                        if libc::fcntl(3, libc::F_SETFD, 0) < 0 {
                            return Err(io::Error::last_os_error());
                        }
                    } else if libc::dup2(fd, 3) < 0 {
                        return Err(io::Error::last_os_error());
                    }
                    Ok(())
                });
            }
        }
        if let Some(terminal) = terminal {
            let ends = terminal.descriptors();
            command
                .arg(TERMINAL_ARG)
                .args(ends.map(|fd| fd.to_string()));
            // SAFETY: only async-signal-safe fcntl runs between fork and exec, on the child's own copies.
            unsafe {
                command.pre_exec(move || {
                    for fd in ends {
                        if libc::fcntl(fd, libc::F_SETFD, 0) < 0 {
                            return Err(io::Error::last_os_error());
                        }
                    }
                    Ok(())
                });
            }
        }
        if withheld {
            command.arg(WITHHOLD_ARG);
        }
        if count_bundle_requests {
            command
                .arg(BUNDLE_REQUESTS_ARG)
                .arg(bundle_requests_path(path));
        }
        if let Some(count) = line_count {
            command.arg(LINE_COUNT_ARG).arg(count);
        }
        if let Some(marker) = recording_started {
            command.arg(RECORDING_STARTED_ARG).arg(marker);
        }
        if let Some(stop) = &stop {
            command.arg(START_STOP_ARG).arg(stop);
        }
        crate::redact::scrub_secret_env(&mut command, "", &[]);
        let child = command.spawn()?;
        let error = second.map(|(stderr_input, stderr_output)| {
            drop(stderr_input);
            stderr_output
        });
        let mut drain = Self { child, control, stop, leader: None };
        let initialized = drain
            .control
            .write_all(&key_len.to_be_bytes())
            .and_then(|_| drain.control.write_all(&key))
            .and_then(|_| drain.control.write_all(&values_len.to_be_bytes()))
            .and_then(|_| drain.control.write_all(&values))
            .and_then(|_| drain.control.write_all(&listed_len.to_be_bytes()))
            .and_then(|_| drain.control.write_all(&listed))
            .and_then(|_| drain.flush());
        if let Err(failure) = initialized {
            drop(output);
            return Err(failure);
        }
        Ok((drain, output, error))
    }

    pub(super) fn flush(&mut self) -> io::Result<()> {
        let deadline = Instant::now() + DRAIN_TIMEOUT;
        if let Some(status) = self.child.try_wait()? {
            return if status.success() {
                Ok(())
            } else {
                Err(io::Error::other("log redactor failed"))
            };
        }
        let sent = self.control.write_all(&[1]);
        let mut ack = [0];
        if sent.is_ok() && self.control.read_exact(&mut ack).is_ok() && ack == [1] {
            return Ok(());
        }
        // EOF can race the checkpoint when the target just closed both streams.
        while Instant::now() < deadline {
            if let Some(status) = self.child.try_wait()? {
                return if status.success() {
                    Ok(())
                } else {
                    Err(io::Error::other("log redactor failed"))
                };
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        Err(io::Error::new(
            io::ErrorKind::TimedOut,
            "log redactor did not drain",
        ))
    }

    // `exit` is that of the start whose output this is. The helper ends once it has read everything, so its end makes the
    // answer final; a checkpoint proves only what was read by then. A process that the start left behind can hold the
    // output open, so the wait has a limit.
    pub(super) fn start_stop(&mut self, exit: Option<i32>) -> Option<StartStop> {
        let path = self.stop.as_ref()?;
        if !StartStop::may_exit_with(exit) {
            return None;
        }
        let deadline = Instant::now() + DRAIN_TIMEOUT;
        while !path.exists() && Instant::now() < deadline && matches!(self.child.try_wait(), Ok(None)) {
            std::thread::sleep(Duration::from_millis(10));
        }
        let word = std::fs::read_to_string(path).ok()?;
        StartStop::of(StartStop::from_word(word.trim_end()), exit)
    }
}

impl Drop for LogDrain {
    fn drop(&mut self) {
        let _ = self.flush();
    }
}

fn start_stop_path(log: &Path) -> PathBuf {
    log.with_extension("start-stop")
}

pub fn bundle_requests_path(log: &Path) -> PathBuf {
    log.with_extension("bundle-requests")
}

pub fn read_bundle_requests(log: &Path) -> Option<u64> {
    std::fs::read_to_string(bundle_requests_path(log))
        .ok()?
        .trim()
        .parse()
        .ok()
}

pub fn bundle_registrations_path(log: &Path) -> PathBuf {
    log.with_extension("bundle-registrations")
}

// Written as zero when the drain starts, so no file means unknown.
pub fn read_bundle_registrations(log: &Path) -> Option<u64> {
    std::fs::read_to_string(bundle_registrations_path(log))
        .ok()?
        .trim()
        .parse()
        .ok()
}

pub fn line_count_path(log: &Path) -> PathBuf {
    log.with_extension("lines")
}

// Digits and a line feed, nothing else; anything else, or no file, means unknown.
pub fn read_line_count(log: &Path) -> Option<u64> {
    let text = std::fs::read_to_string(line_count_path(log)).ok()?;
    let digits = text.strip_suffix('\n')?;
    if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    digits.parse().ok()
}

pub fn bundle_outcomes_path(log: &Path) -> PathBuf {
    log.with_extension("bundle-outcomes")
}

// "<completed> <failed>"; absent until Metro logged a request or an outcome.
pub fn read_bundle_outcomes(log: &Path) -> Option<(u64, u64)> {
    let text = std::fs::read_to_string(bundle_outcomes_path(log)).ok()?;
    let (completed, failed) = text.trim().split_once(' ')?;
    Some((completed.parse().ok()?, failed.parse().ok()?))
}

// The Expo CLI's own outcome line, `<platform> Bundled 150ms index.ts (10 modules)` or
// `Bundling failed`; a multipart HTTP 200 carries no outcome, so status codes are never read.
fn bundle_outcome(line: &str) -> Option<usize> {
    let mut plain = String::with_capacity(line.len());
    let mut chars = line.chars();
    while let Some(c) = chars.next() {
        if c == '\u{1b}' {
            if chars.next() == Some('[') {
                for c in chars.by_ref() {
                    if ('\u{40}'..='\u{7e}').contains(&c) {
                        break;
                    }
                }
            }
            continue;
        }
        plain.push(c);
    }
    let plain = plain.trim();
    if !(plain.ends_with(" module)") || plain.ends_with(" modules)")) {
        return None;
    }
    let word = |word: &str| plain.starts_with(word) || plain.contains(&format!(" {word}"));
    if word("Bundled ") {
        Some(0)
    } else if word("Bundling failed ") {
        Some(1)
    } else {
        None
    }
}

// Value-free counts, present only once Metro logged a request, so an absent file means unknown.
struct BundleRequests {
    path: PathBuf,
    count: Option<u64>,
    outcomes: Option<[u64; 2]>,
    registrations: u64,
}

impl BundleRequests {
    fn write(path: &Path, text: String) -> io::Result<()> {
        let mut partial = path.as_os_str().to_owned();
        partial.push(".partial");
        std::fs::write(&partial, text)?;
        std::fs::rename(&partial, path)
    }

    fn outcomes_path(&self) -> PathBuf {
        self.path.with_extension("bundle-outcomes")
    }

    fn registrations_path(&self) -> PathBuf {
        self.path.with_extension("bundle-registrations")
    }

    fn write_registrations(&self) -> io::Result<()> {
        Self::write(
            &self.registrations_path(),
            format!("{}\n", self.registrations),
        )
    }

    fn retire(&self) {
        for path in [
            &self.path,
            &self.outcomes_path(),
            &self.registrations_path(),
        ] {
            let _ = std::fs::remove_file(path);
        }
    }

    fn observe(&mut self, line: &[u8]) -> io::Result<()> {
        let line = String::from_utf8_lossy(line);
        if line.contains(APP_REGISTERED) {
            self.registrations += 1;
            self.write_registrations()?;
        }
        let request = line
            .split_once(REQUEST_RECEIVED)
            .map(|(_, request)| request);
        let outcome = bundle_outcome(&line);
        if request.is_some() || outcome.is_some() {
            let mut outcomes = self.outcomes.unwrap_or([0, 0]);
            if let Some(index) = outcome {
                outcomes[index] += 1;
            }
            if self.outcomes != Some(outcomes) {
                Self::write(
                    &self.outcomes_path(),
                    format!("{} {}\n", outcomes[0], outcomes[1]),
                )?;
                self.outcomes = Some(outcomes);
            }
        }
        let Some(request) = request else {
            return Ok(());
        };
        let bundle = request.split_whitespace().next().is_some_and(|url| {
            let path = url.split('?').next().unwrap_or(url);
            let path = path.split("//&").next().unwrap_or(path);
            path.ends_with(".bundle")
        });
        let count = self.count.unwrap_or(0) + u64::from(bundle);
        if self.count == Some(count) {
            return Ok(());
        }
        Self::write(&self.path, format!("{count}\n"))?;
        self.count = Some(count);
        Ok(())
    }
}

// A value-free count of drained lines, kept through withholding: a build's progress signal.
struct LineCount {
    path: PathBuf,
    count: u64,
    written: Option<(u64, Instant)>,
}

impl LineCount {
    fn publish(&mut self, now: Instant, last: bool) -> io::Result<()> {
        if let Some((count, at)) = self.written {
            if count == self.count || (!last && now.duration_since(at) < LINE_COUNT_INTERVAL) {
                return Ok(());
            }
        }
        BundleRequests::write(&self.path, format!("{}\n", self.count))?;
        self.written = Some((self.count, now));
        Ok(())
    }
}

// The whole command's output is withheld once either stream names a private key.
struct Sink {
    file: std::fs::File,
    start: u64,
    withheld: bool,
    bundles: Option<BundleRequests>,
    lines: Option<LineCount>,
    // A value-free fact kept through withholding: the marker is created once, holding no output.
    recording_started: Option<PathBuf>,
    // The same for the word of a pnpm start that stopped itself. The cause on that line stays withheld.
    start_stop: Option<PathBuf>,
}

impl Sink {
    fn count_line(&mut self, content: bool) {
        if let (true, Some(lines)) = (content, &mut self.lines) {
            lines.count += 1;
        }
    }

    // An absent count means unknown, so a failed write retires the signal instead of lagging.
    fn publish_lines(&mut self, last: bool) {
        if let Some(lines) = &mut self.lines {
            if lines.publish(Instant::now(), last).is_err() {
                let _ = std::fs::remove_file(&lines.path);
                self.lines = None;
            }
        }
    }

    fn withhold(&mut self) -> io::Result<()> {
        self.withheld = true;
        self.file.set_len(self.start)?;
        // One write: qaren adds its own notes to a reader's log from another process.
        self.file
            .write_all(format!("{}\n", crate::redact::PRIVATE_KEY_WITHHELD).as_bytes())
    }

    fn observe_recording_started(&mut self, bytes: &[u8]) {
        let Some(marker) = &self.recording_started else {
            return;
        };
        if !String::from_utf8_lossy(bytes).contains(RECORDING_STARTED) {
            return;
        }
        // A failed write leaves no marker, which reads as not started rather than as a false start.
        let _ = BundleRequests::write(marker, "1\n".to_string());
        self.recording_started = None;
    }

    fn observe_start_stop(&mut self, line: &[u8]) {
        let Some(stop) = StartStop::in_line(line) else {
            return;
        };
        if let Some(path) = self.start_stop.take() {
            // A failed write leaves no word, so the run ends with the command's own failure.
            let _ = BundleRequests::write(&path, format!("{}\n", stop.word()));
        }
    }

    fn line(&mut self, bytes: &[u8], open: &mut String) -> io::Result<()> {
        self.observe_recording_started(bytes);
        self.observe_start_stop(bytes);
        if let Some(bundles) = &mut self.bundles {
            // A count that may lag reads as no request, so a failed write retires the signal instead.
            if bundles.observe(bytes).is_err() {
                bundles.retire();
                self.bundles = None;
            }
        }
        if self.withheld {
            return Ok(());
        }
        let line = String::from_utf8_lossy(bytes);
        self.file
            .write_all(crate::redact::redact_output_line(&line, open).as_bytes())
    }
}

#[derive(Default)]
struct Lines {
    pending: Vec<u8>,
    oversized: bool,
    // Per stream: a line of the other stream between two of its lines does not end a listed text.
    open: String,
}

impl Lines {
    // Checked per byte, so a mention still waiting for its newline withholds before any checkpoint.
    fn write(&mut self, bytes: &[u8], sink: &mut Sink) -> io::Result<()> {
        for &byte in bytes {
            if sink.withheld
                && sink.bundles.is_none()
                && sink.lines.is_none()
                && sink.recording_started.is_none()
                && sink.start_stop.is_none()
            {
                return Ok(());
            }
            self.pending.push(byte);
            if !sink.withheld
                && self.pending.len() >= 11
                && self.pending[self.pending.len() - 11..].eq_ignore_ascii_case(b"private key")
            {
                sink.withhold()?;
            }
            if self.pending.len() == MAX_LINE {
                if !std::mem::replace(&mut self.oversized, true) {
                    sink.line(b"[oversized log line withheld]\n", &mut String::new())?;
                }
                self.pending.drain(..MAX_LINE - 10);
            }
            if byte == b'\n' || byte == b'\r' {
                // A lone delimiter (the second half of CRLF, a blank line) is no update.
                sink.count_line(self.oversized || self.pending.len() > 1);
                self.finish(sink)?;
            }
        }
        Ok(())
    }

    // End of a stream: unterminated output left in the buffer is one more update.
    fn end(&mut self, sink: &mut Sink) -> io::Result<()> {
        sink.count_line(self.oversized || !self.pending.is_empty());
        self.finish(sink)
    }

    fn finish(&mut self, sink: &mut Sink) -> io::Result<()> {
        let pending = std::mem::take(&mut self.pending);
        if std::mem::take(&mut self.oversized) {
            self.open.clear();
            return Ok(());
        }
        sink.line(&pending, &mut self.open)
    }
}

/// A command log written in this process with the drain helper's policy: each line redacted, a
/// line longer than 64 KiB dropped, and the command's whole output withheld from the first mention
/// of private key material. For a caller that also reads the same output itself.
pub(crate) struct CommandLog {
    sink: Sink,
    lines: Lines,
}

impl CommandLog {
    /// Creates `path` for this log only: a new file this user alone can read, opened for append so
    /// withholding, which truncates the file, leaves the marker at its start rather than after a
    /// gap of zero bytes.
    pub(crate) fn create(path: &Path) -> io::Result<Self> {
        use std::os::unix::fs::OpenOptionsExt;
        let file = std::fs::OpenOptions::new()
            .append(true)
            .create_new(true)
            .mode(0o600)
            .open(path)?;
        Ok(CommandLog {
            sink: Sink {
                start: 0,
                file,
                withheld: false,
                bundles: None,
                lines: None,
                recording_started: None,
                start_stop: None,
            },
            lines: Lines::default(),
        })
    }

    pub(crate) fn write(&mut self, bytes: &[u8]) -> io::Result<()> {
        self.lines.write(bytes, &mut self.sink)
    }

    pub(crate) fn finish(&mut self) -> io::Result<()> {
        self.lines.end(&mut self.sink)?;
        self.sink.file.flush()
    }

    /// The output named private key material, so nothing of it may be shown either.
    pub(crate) fn withheld(&self) -> bool {
        self.sink.withheld
    }
}

fn read_framed(control: &mut UnixStream) -> io::Result<Vec<u8>> {
    let mut length = [0; 4];
    control.read_exact(&mut length)?;
    let mut bytes = vec![0; u32::from_be_bytes(length) as usize];
    control.read_exact(&mut bytes)?;
    Ok(bytes)
}

pub fn run_helper(paired: bool) -> io::Result<()> {
    let mut control = UnixStream::from(std::io::stdout().as_fd().try_clone_to_owned()?);
    let (key, values, listed) = if std::env::args().any(|arg| arg == KEY_CONTROL_ARG) {
        let key = serde_json::from_slice::<Option<String>>(&read_framed(&mut control)?)
            .map_err(io::Error::other)?;
        let values = serde_json::from_slice::<Vec<String>>(&read_framed(&mut control)?)
            .map_err(io::Error::other)?;
        let listed = serde_json::from_slice::<Vec<String>>(&read_framed(&mut control)?)
            .map_err(io::Error::other)?;
        (key, values, listed)
    } else {
        (
            std::env::var("TYPESAFE_API_KEY").ok(),
            Vec::new(),
            Vec::new(),
        )
    };
    let scope = crate::redact::InputValues::from_values(values);
    let scope = std::sync::Arc::new(scope.with_listed(listed));
    crate::redact::with_input_scope(scope, || drain(paired, control, key))
}

fn drain(paired: bool, mut control: UnixStream, key: Option<String>) -> io::Result<()> {
    if key.as_ref().is_some_and(|key| key.contains(['\r', '\n'])) {
        return Err(io::Error::other(
            "cannot stream-redact a multiline configured key",
        ));
    }
    crate::redact::set_redaction_key(key);
    let mut inputs = vec![UnixStream::from(
        std::io::stdin().as_fd().try_clone_to_owned()?,
    )];
    if paired {
        // SAFETY: the paired drain's parent installs the child's stderr pipe as fd 3.
        inputs.push(UnixStream::from(unsafe { OwnedFd::from_raw_fd(3) }));
    }
    let mut streams: Vec<(UnixStream, Lines, bool)> = inputs
        .into_iter()
        .map(|input| (input, Lines::default(), false))
        .collect();
    for (input, _, _) in &streams {
        input.set_nonblocking(true)?;
    }
    control.set_nonblocking(true)?;
    let file = std::fs::File::from(std::io::stderr().as_fd().try_clone_to_owned()?);
    let args: Vec<String> = std::env::args().collect();
    let bundles = args
        .iter()
        .position(|arg| arg == BUNDLE_REQUESTS_ARG)
        .and_then(|at| args.get(at + 1))
        .map(|path| BundleRequests {
            path: PathBuf::from(path),
            count: None,
            outcomes: None,
            registrations: 0,
        })
        .filter(|bundles| {
            let written = bundles.write_registrations().is_ok();
            if !written {
                bundles.retire();
            }
            written
        });
    let lines = args
        .iter()
        .position(|arg| arg == LINE_COUNT_ARG)
        .and_then(|at| args.get(at + 1))
        .map(|path| LineCount {
            path: PathBuf::from(path),
            count: 0,
            written: None,
        });
    let recording_started = args
        .iter()
        .position(|arg| arg == RECORDING_STARTED_ARG)
        .and_then(|at| args.get(at + 1))
        .map(PathBuf::from);
    let start_stop = args
        .iter()
        .position(|arg| arg == START_STOP_ARG)
        .and_then(|at| args.get(at + 1))
        .map(PathBuf::from);
    let ends: Option<[RawFd; 2]> = args
        .iter()
        .position(|arg| arg == TERMINAL_ARG)
        .and_then(|at| {
            Some([
                args.get(at + 1)?.parse().ok()?,
                args.get(at + 2)?.parse().ok()?,
            ])
        });
    // SAFETY: this process inherited both numbers for this one use. The terminal closes when the helper ends.
    let mut terminal = ends.map(|ends| unsafe { Terminal::from_descriptors(ends) });
    let mut log = Sink {
        start: file.metadata()?.len(),
        file,
        withheld: false,
        bundles,
        lines,
        recording_started,
        start_stop,
    };
    if std::env::args().any(|arg| arg == WITHHOLD_ARG) {
        log.withheld = true;
        log.file.write_all(b"[private output withheld]\n")?;
    }
    let mut buf = [0; 8192];
    let mut checkpoint = false;
    loop {
        if !checkpoint {
            match control.read(&mut buf[..1]) {
                Ok(1) => checkpoint = true,
                Ok(_) => {}
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => {}
                Err(e) if e.kind() == io::ErrorKind::ConnectionReset => {}
                Err(e) => return Err(e),
            }
        }
        let mut progress = Terminal::keep_empty(&mut terminal);
        for _ in 0..128 {
            let mut read_any = false;
            for (input, lines, eof) in streams.iter_mut().filter(|(_, _, eof)| !*eof) {
                match input.read(&mut buf) {
                    Ok(0) => {
                        *eof = true;
                        lines.end(&mut log)?;
                    }
                    Ok(n) => {
                        lines.write(&buf[..n], &mut log)?;
                        read_any = true;
                    }
                    Err(e) if e.kind() == io::ErrorKind::WouldBlock => {}
                    Err(e) if e.kind() == io::ErrorKind::Interrupted => read_any = true,
                    Err(e) => return Err(e),
                }
            }
            progress |= read_any;
            if !read_any {
                break;
            }
        }
        let done = streams.iter().all(|(_, _, eof)| *eof);
        log.publish_lines(done);
        // A checkpoint covers this bounded prefix, not eventual producer silence.
        if checkpoint {
            if let Err(e) = control.write_all(&[1]) {
                if !matches!(
                    e.kind(),
                    io::ErrorKind::BrokenPipe | io::ErrorKind::ConnectionReset
                ) {
                    return Err(e);
                }
            }
            checkpoint = false;
        }
        if done {
            return Ok(());
        }
        if progress {
            std::thread::yield_now();
        } else {
            std::thread::sleep(Duration::from_millis(10));
        }
    }
}

#[cfg(test)]
mod command_log_tests {
    use super::{CommandLog, Lines, MAX_LINE};

    // Truncation does not move a non-append write offset, so a log withheld after earlier
    // lines would keep the marker behind a gap of zero bytes.
    #[test]
    fn a_withheld_log_holds_only_the_marker() {
        let dir = crate::test_tmp::TestDir::new("command-log-withheld");
        let path = dir.join("build.log");
        let mut log = CommandLog::create(&path).unwrap();
        log.write(b"yarn install\nbuilding qaren-core\n").unwrap();
        log.write(b"-----BEGIN PRIVATE KEY-----\nbody\n").unwrap();
        log.finish().unwrap();
        assert!(log.withheld());
        assert_eq!(
            std::fs::read(&path).unwrap(),
            format!("{}\n", crate::redact::PRIVATE_KEY_WITHHELD).into_bytes()
        );
    }

    #[test]
    fn a_log_never_reuses_an_existing_path() {
        let dir = crate::test_tmp::TestDir::new("command-log-exists");
        let path = dir.join("build.log");
        std::fs::write(&path, "someone else's\n").unwrap();
        assert!(CommandLog::create(&path).is_err());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "someone else's\n");
    }

    // Source: AI-799. A listed name that shares words with a test input leaves none of its own words in a kept log,
    // whichever of the two starts first.
    #[test]
    fn a_listed_text_and_a_test_input_that_overlap_share_one_mask() {
        let dir = crate::test_tmp::TestDir::new("log-overlap");
        let path = dir.join("core.log");
        let scope = std::sync::Arc::new(
            crate::redact::InputValues::from_values(vec!["Robin".into(), "Marian Lee".into()])
                .with_listed(vec!["Robin Hood".into(), "Lady Marian".into()]),
        );
        crate::redact::with_input_scope(scope, || {
            let mut log = CommandLog::create(&path).unwrap();
            log.write(b"greeting Robin Hood end\nfor Lady Marian Lee now\n")
                .unwrap();
            log.finish().unwrap();
        });
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            "greeting [REDACTED_INPUT] end\nfor [REDACTED_INPUT] now\n"
        );
    }

    // Source: AI-799. A test input that is also listed, or holds a listed text, is hidden whole in a kept log in every
    // letter case.
    #[test]
    fn a_test_input_that_is_listed_too_is_hidden_whole_in_every_letter_case() {
        let dir = crate::test_tmp::TestDir::new("log-listed-input");
        let path = dir.join("core.log");
        let scope = std::sync::Arc::new(
            crate::redact::InputValues::from_values(vec!["Weiß-4711".into(), "Elif".into()])
                .with_listed(vec!["Weiß".into(), "Elif".into()]),
        );
        crate::redact::with_input_scope(scope, || {
            let mut log = CommandLog::create(&path).unwrap();
            log.write("a WEIẞ-4711 b WEISS-4711 c weiß-4711 d\ne ELİF f elif g Ｅｌｉｆ h\n".as_bytes())
                .unwrap();
            log.finish().unwrap();
        });
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            "a [REDACTED_INPUT] b [REDACTED_INPUT] c [REDACTED_INPUT] d\n\
             e [REDACTED_INPUT] f [REDACTED_INPUT] g [REDACTED_INPUT] h\n"
        );
    }

    fn kept_log(listed: &[&str], chunks: &[&str]) -> Vec<String> {
        let dir = crate::test_tmp::TestDir::new("log-lines");
        let path = dir.join("core.log");
        let listed = listed.iter().map(|text| text.to_string()).collect();
        let scope = crate::redact::InputValues::from_values(vec![]).with_listed(listed);
        crate::redact::with_input_scope(std::sync::Arc::new(scope), || {
            let mut log = CommandLog::create(&path).unwrap();
            let read = |log: &mut CommandLog, chunk: &str| {
                log.write(chunk.as_bytes()).unwrap();
                std::fs::read_to_string(&path).unwrap()
            };
            let mut seen: Vec<String> = chunks.iter().map(|c| read(&mut log, c)).collect();
            log.finish().unwrap();
            seen.push(std::fs::read_to_string(&path).unwrap());
            seen
        })
    }

    // Source: AI-799. A program can break a listed text of several words over lines, and no part of it may stay readable
    // in the log.
    #[test]
    fn a_listed_text_broken_over_lines_is_masked_on_each_of_them() {
        for (printed, kept) in [
            (
                "by Robin\nHood, ok\n",
                "by [REDACTED_INPUT]\n[REDACTED_INPUT], ok\n",
            ),
            (
                "by Robin\r\n\r\n  Hood\r\nok\n",
                "by [REDACTED_INPUT]\r\n\r\n  [REDACTED_INPUT]\r\nok\n",
            ),
            (
                "by lady marian\nLee, ok\n",
                "by [REDACTED_INPUT]\n[REDACTED_INPUT], ok\n",
            ),
            (
                "by Lady\nMarian\nLee, ok\n",
                "by [REDACTED_INPUT]\n[REDACTED_INPUT]\n[REDACTED_INPUT], ok\n",
            ),
            // What follows is no part of the name, so it stays.
            (
                "by Lady\nMarian\nsaid ok\n",
                "by [REDACTED_INPUT]\n[REDACTED_INPUT]\nsaid ok\n",
            ),
            ("Hood\nRobin went\nHood\n", "Hood\nRobin went\nHood\n"),
            // "Al" is short: it opens a name only as a word of its own.
            (
                "critical\nby Al\nMoore\n",
                "critical\nby [REDACTED_INPUT]\n[REDACTED_INPUT]\n",
            ),
        ] {
            let listed = ["Robin Hood", "Lady Marian Lee", "Al Moore"];
            assert_eq!(
                kept_log(&listed, &[printed]).pop().unwrap(),
                kept,
                "{printed:?}"
            );
        }
    }

    // Source: AI-799. Someone who follows the log, or finds it after QaReN was killed, has every finished line.
    #[test]
    fn a_line_that_may_open_a_listed_text_is_in_the_log_before_the_next_one_comes() {
        let seen = kept_log(
            &["Robin Hood"],
            &["one\nby Robin\n", "Hood\ntwo\n", "by Robin"],
        );
        let first = "one\nby [REDACTED_INPUT]\n";
        let second = format!("{first}[REDACTED_INPUT]\ntwo\n");
        assert_eq!(
            seen,
            [
                first.to_string(),
                second.clone(),
                second.clone(),
                format!("{second}by [REDACTED_INPUT]")
            ]
        );
    }

    // Source: AI-799. A listed name is hidden in logs whatever the length of the lines it stands on.
    #[test]
    fn a_listed_text_broken_after_a_long_line_is_masked_and_a_dropped_line_opens_none() {
        let long = "x".repeat(60 * 1024);
        let kept = kept_log(&["Robin Hood"], &[&format!("{long} Robin\nHood\n")])
            .pop()
            .unwrap();
        assert_eq!(kept, format!("{long} [REDACTED_INPUT]\n[REDACTED_INPUT]\n"));

        let dropped = "x".repeat(MAX_LINE);
        let kept = kept_log(
            &["Robin Hood"],
            &[&format!("by Robin\n{dropped} Robin\nHood up\n")],
        )
        .pop()
        .unwrap();
        assert_eq!(
            kept,
            "by [REDACTED_INPUT]\n[oversized log line withheld]\nHood up\n"
        );
    }

    // Source: AI-799. A listed text may start with any sign. A log helper that stops on one takes every later command of
    // the run with it, cleanup included.
    #[test]
    fn a_listed_text_that_starts_with_a_lone_accent_leaves_empty_and_unfinished_output_alone() {
        for (printed, kept) in [
            ("", ""),
            ("tail", "tail"),
            ("by ˚Robin\nHood", "by [REDACTED_INPUT]\n[REDACTED_INPUT]"),
        ] {
            let log = kept_log(&["˚Robin Hood"], &[printed]);
            assert_eq!(log.last().unwrap(), kept, "{printed:?}");
        }
    }

    // Source: AI-799. Both streams of a command share its log, in the order their lines come.
    #[test]
    fn a_line_of_the_other_stream_does_not_end_a_listed_text() {
        let dir = crate::test_tmp::TestDir::new("log-streams");
        let path = dir.join("core.log");
        let scope =
            crate::redact::InputValues::from_values(vec![]).with_listed(vec!["Robin Hood".into()]);
        crate::redact::with_input_scope(std::sync::Arc::new(scope), || {
            let mut log = CommandLog::create(&path).unwrap();
            let mut errors = Lines::default();
            log.write(b"by Robin\n").unwrap();
            errors.write(b"warn\n", &mut log.sink).unwrap();
            log.write(b"Hood\n").unwrap();
            log.finish().unwrap();
        });
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            "by [REDACTED_INPUT]\nwarn\n[REDACTED_INPUT]\n"
        );
    }
}
