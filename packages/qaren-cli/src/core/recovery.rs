use super::{Budgets, Verdict};
use crate::exec::{CmdSpec, Runner};
use crate::redact::{RECOVERY_FIXTURE, RECOVERY_LEDGER};
use serde::Serialize;
use std::fs::OpenOptions;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};

#[derive(Serialize)]
struct Edge {
    kind: &'static str,
    host: u64,
    ms: u64,
}

pub(super) struct Watchdog {
    ledger: PathBuf,
    events: Vec<Edge>,
}

impl Watchdog {
    pub(super) fn prepare(runner: &dyn Runner, spec: &mut CmdSpec, dir: &Path) -> Option<Self> {
        let ledger = dir.join("recovery-sends.jsonl");
        if runner.env_var_os(RECOVERY_FIXTURE).is_none()
            || !matches!(ledger.try_exists(), Ok(false))
        {
            if runner.env_var_os(RECOVERY_LEDGER).is_some() {
                spec.unset.push(RECOVERY_LEDGER.into());
            }
            return None;
        }
        spec.env
            .push((RECOVERY_LEDGER.into(), ledger.to_str()?.into()));
        Some(Self {
            ledger,
            events: Vec::new(),
        })
    }

    pub(super) fn mark(&mut self, kind: &'static str, ms: u64) {
        // Every progress reset is bounded by the inbox row and driver limits.
        #[cfg(target_os = "macos")]
        let clock = libc::CLOCK_UPTIME_RAW;
        #[cfg(not(target_os = "macos"))]
        let clock = libc::CLOCK_MONOTONIC;
        let mut time = libc::timespec {
            tv_sec: 0,
            tv_nsec: 0,
        };
        let host = if unsafe { libc::clock_gettime(clock, &mut time) } == 0 {
            time.tv_sec as u64 * 1_000_000_000 + time.tv_nsec as u64
        } else {
            0
        };
        self.events.push(Edge { kind, host, ms });
    }

    // Only Core can authenticate the driver. A stray switch must leave no extra run files.
    pub(super) fn save(
        self,
        budgets: Budgets,
        verdict: &Verdict,
        exit: Option<i32>,
    ) -> std::io::Result<()> {
        let meta = self.ledger.symlink_metadata()?;
        if !meta.is_file()
            || meta.nlink() != 1
            || meta.uid() != unsafe { libc::geteuid() }
            || meta.mode() & 0o077 != 0
        {
            return Ok(());
        }
        let file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(self.ledger.with_file_name("recovery-watchdog.json"))?;
        let verdict = match verdict {
            Verdict::Pass => "PASS",
            Verdict::Fail => "FAIL",
            Verdict::Refused { .. } => "REFUSED",
        };
        serde_json::to_writer(
            file,
            &serde_json::json!({
                "walkMs": budgets.walk_seconds.saturating_mul(1000),
                "stepMs": budgets.step_seconds.saturating_mul(1000),
                "events": self.events,
                "verdict": verdict,
                "exit": exit,
            }),
        )?;
        Ok(())
    }
}
