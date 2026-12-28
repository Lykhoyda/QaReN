// pnpm 11.27.1 and later and 12.6.0 and later move each command they start into a group of its own when they have no
// controlling terminal. QaReN then holds the number of a group that no longer contains its Metro or its build. On a
// private terminal pnpm keeps the command, and every single pnpm call that command makes, in the group it was started in.
//
// One process holds both ends and reads what is printed: the log helper of a logged command, or the capture loop of a
// captured one. Each reads before the command starts and ends with the command's output, so nothing can wait for a
// reader that is not there. The command gets no descriptor of the terminal, only the terminal itself.
use std::fs::File;
use std::io::{self, Read};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::os::unix::process::CommandExt;
use std::process::Command;
use std::sync::Mutex;

pub(super) const UNAVAILABLE: &str = "cannot give the command a private terminal";
// execve never answers this one, so it can only come from `lead`.
const NOT_LED: i32 = libc::ENOTTY;

pub(super) struct Terminal {
    read: File,
    own: OwnedFd,
}

pub(super) fn open() -> io::Result<Terminal> {
    create().map_err(|e| unavailable(&e))
}

const PNPM_ADVICE: &str = "; pnpm is not the cause: end unused terminal sessions or other runs on this computer, then re-run";

fn unavailable(reason: &dyn std::fmt::Display) -> io::Error {
    io::Error::other(format!("{UNAVAILABLE} ({reason}){PNPM_ADVICE}"))
}

// Why a command got no private terminal, without the advice to pnpm users; None for any other error.
pub(crate) fn loss(error: &str) -> Option<&str> {
    error
        .starts_with(UNAVAILABLE)
        .then(|| error.strip_suffix(PNPM_ADVICE).unwrap_or(error))
}

pub(super) fn explain(error: io::Error) -> io::Error {
    match error.raw_os_error() {
        Some(NOT_LED) => unavailable(&"the command could not take it over"),
        _ => error,
    }
}

impl Terminal {
    // The command leads a new session and a new group, both numbered by its pid, as process_group(0) does for the group.
    pub(super) fn lead(&self, cmd: &mut Command) {
        let own = self.own.as_raw_fd();
        // SAFETY: only async-signal-safe calls run between fork and exec.
        unsafe {
            cmd.pre_exec(move || {
                if libc::setsid() < 0 || libc::ioctl(own, libc::TIOCSCTTY as _, 0) < 0 {
                    return Err(io::Error::from_raw_os_error(NOT_LED));
                }
                Ok(())
            });
        }
    }

    // Reads and forgets a bounded part of what is waiting; true when there was something. A terminal that can no longer
    // be read is closed, which hangs it up for the command; the kernel does the same when the command ends.
    pub(super) fn keep_empty(terminal: &mut Option<Self>) -> bool {
        let read = terminal.as_mut().map_or(Ok(false), Self::discard);
        if read.is_err() {
            *terminal = None;
        }
        read.unwrap_or(false)
    }

    fn discard(&mut self) -> io::Result<bool> {
        let mut buf = [0; 8192];
        for turn in 0..128 {
            match self.read.read(&mut buf) {
                Ok(0) => return Ok(turn > 0),
                Ok(_) => {}
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => return Ok(turn > 0),
                Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
                Err(e) => return Err(e),
            }
        }
        Ok(true)
    }

    pub(super) fn descriptors(&self) -> [RawFd; 2] {
        [self.read.as_raw_fd(), self.own.as_raw_fd()]
    }

    // SAFETY: the caller owns both numbers, as `descriptors` gave them to this process.
    pub(super) unsafe fn from_descriptors([read, own]: [RawFd; 2]) -> Self {
        Self {
            read: File::from_raw_fd(read),
            own: OwnedFd::from_raw_fd(own),
        }
    }
}

fn create() -> io::Result<Terminal> {
    // ptsname answers from one buffer per process on Linux.
    static NAME: Mutex<()> = Mutex::new(());
    let checked = |n: i32| {
        if n < 0 {
            Err(io::Error::last_os_error())
        } else {
            Ok(n)
        }
    };
    // Above the numbers the log helper gives to its own streams. Close-on-exec from the first moment, so a command that
    // another thread starts meanwhile cannot inherit an end.
    let lift = |fd: OwnedFd| -> io::Result<OwnedFd> {
        // SAFETY: fcntl returns a new descriptor that nothing else owns.
        unsafe {
            Ok(OwnedFd::from_raw_fd(checked(libc::fcntl(
                fd.as_raw_fd(),
                libc::F_DUPFD_CLOEXEC,
                10,
            ))?))
        }
    };
    let flags = libc::O_RDWR | libc::O_NOCTTY | libc::O_CLOEXEC;
    let _one = NAME.lock().unwrap_or_else(|e| e.into_inner());
    // SAFETY: each number is checked and owned at once; the name is copied by open before the lock ends.
    unsafe {
        let master = lift(OwnedFd::from_raw_fd(checked(libc::posix_openpt(flags))?))?;
        checked(libc::grantpt(master.as_raw_fd()))?;
        checked(libc::unlockpt(master.as_raw_fd()))?;
        let name = libc::ptsname(master.as_raw_fd());
        if name.is_null() {
            return Err(io::Error::last_os_error());
        }
        let own = lift(OwnedFd::from_raw_fd(checked(libc::open(name, flags))?))?;
        let mut mode: libc::termios = std::mem::zeroed();
        checked(libc::tcgetattr(own.as_raw_fd(), &mut mode))?;
        // Nobody types here: a plain read gets end of input at once instead of waiting.
        mode.c_lflag &= !(libc::ICANON | libc::ECHO);
        mode.c_cc[libc::VMIN] = 0;
        mode.c_cc[libc::VTIME] = 0;
        checked(libc::tcsetattr(own.as_raw_fd(), libc::TCSANOW, &mode))?;
        let nonblocking =
            checked(libc::fcntl(master.as_raw_fd(), libc::F_GETFL))? | libc::O_NONBLOCK;
        checked(libc::fcntl(master.as_raw_fd(), libc::F_SETFL, nonblocking))?;
        Ok(Terminal {
            read: File::from(master),
            own,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // A terminal that cannot be taken over is QaReN's problem, not pnpm's: nothing runs and the error says so.
    #[test]
    fn a_terminal_the_command_cannot_take_over_starts_nothing_and_does_not_blame_pnpm() {
        let null = || OwnedFd::from(File::open("/dev/null").unwrap());
        let broken = Terminal {
            read: null().into(),
            own: null(),
        };
        let dir = crate::test_tmp::TestDir::new("terminal");
        let started = dir.join("started");
        let mut cmd = Command::new("/usr/bin/touch");
        cmd.arg(&started);
        let error = super::super::spawn_leader(&mut cmd, Some(&broken))
            .unwrap_err()
            .to_string();
        assert!(
            error.starts_with("cannot give the command a private terminal"),
            "{error}"
        );
        assert!(error.contains("pnpm is not the cause"), "{error}");
        assert!(!started.exists());
        let missing = super::super::spawn_leader(
            &mut Command::new("/no/such/program"),
            Some(&open().unwrap()),
        );
        assert_eq!(missing.unwrap_err().kind(), io::ErrorKind::NotFound);
    }

    // Intent: an npm run without a terminal names that cause without pnpm, and blames no other error on it.
    #[test]
    fn a_lost_terminal_is_told_from_other_errors_and_its_reason_leaves_out_pnpm() {
        let full = unavailable(&io::Error::from_raw_os_error(libc::ENOSPC)).to_string();
        assert!(full.contains("pnpm is not the cause"), "{full}");
        assert_eq!(
            loss(&full),
            Some("cannot give the command a private terminal (No space left on device (os error 28))")
        );
        let missing = super::super::spawn_leader(&mut Command::new("/no/such/program"), None).unwrap_err();
        assert_eq!(loss(&missing.to_string()), None);
    }

    // No command inherits an end: a server that kept one would keep the terminal of another command open.
    #[test]
    fn a_command_gets_the_terminal_and_none_of_its_ends() {
        let mut terminal = Some(open().unwrap());
        let ends = terminal.as_ref().unwrap().descriptors();
        let mut cmd = Command::new("/bin/sh");
        let test = format!(
            "[ ! -e /dev/fd/{} ] && [ ! -e /dev/fd/{} ] && : < /dev/tty",
            ends[0], ends[1]
        );
        cmd.args(["-c", &test]);
        let mut child = super::super::spawn_leader(&mut cmd, terminal.as_ref()).unwrap();
        assert!(child.wait().unwrap().success());
        Terminal::keep_empty(&mut terminal);
    }
}
