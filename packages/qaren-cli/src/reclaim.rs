// Reclaiming a leased iOS simulator from a foreign UI driver (AI-468). When the driver check finds a runner app
// inside the simulator this run leases, QaReN climbs a bounded ladder: ask the simulator to stop that app, then,
// if the same app is found again, to stop and remove it. A driver found after two actions, a host session, or
// anything QaReN cannot prove refuses with the driver check's code and the wait-for-owner recovery. QaReN never
// signals a host process, never restarts or erases the device, and never touches the app under test or its runner.

use crate::adapters::ios;
use crate::core::{self, DriverBirth, DriverVerdict, ForeignDriver, ForeignDriverClass, HostSession};
use crate::exec::{CmdSpec, Runner};
use crate::failure::Failure;
use std::path::Path;
use std::time::Duration;

// Where in the run the driver check is made.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Stage {
    // Right after the lease, before dependencies.
    Preflight,
    // After the launch, right before the run starts the walk.
    Attach,
}

impl Stage {
    fn label(self) -> &'static str {
        match self {
            Self::Preflight => "driver-preflight",
            Self::Attach => "driver-attach-check",
        }
    }

    fn phase(self) -> &'static str {
        match self {
            Self::Preflight => "preflight",
            Self::Attach => "attach",
        }
    }

    fn when(self) -> &'static str {
        match self {
            Self::Preflight => "before dependencies",
            Self::Attach => "before the walk",
        }
    }

    // The receipt note of this stage's check; its reclaim notes add `_reclaim` and `_reclaim_detail`.
    fn key(self) -> &'static str {
        match self {
            Self::Preflight => "driver_preflight",
            Self::Attach => "driver_attach",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ReclaimAction {
    // `simctl terminate` of the runner app.
    Terminate,
    // `simctl terminate`, then `simctl uninstall` of a runner app this run already stopped.
    Uninstall,
}

impl ReclaimAction {
    fn word(self) -> &'static str {
        match self {
            Self::Terminate => "terminate",
            Self::Uninstall => "uninstall",
        }
    }
}

// One action of the run: what was asked, whether its command exited 0, the runner app it was for (class and host
// pid) with its host session, and the app's bundle, which is kept in memory only and never written anywhere.
struct Taken {
    action: ReclaimAction,
    ok: bool,
    class: ForeignDriverClass,
    pid: u32,
    host: Option<HostSession>,
    bundle: String,
}

// At most this many actions in one run, across both checks.
const RECLAIM_ACTIONS: usize = 2;

// After an action the check waits this long before its first scan, so an owner that starts its runner app again
// within that time is seen by this check: only a complete scan begun after the wait proves the device reclaimed.
pub const RECLAIM_SETTLE_MS: u64 = 5_000;

// The next action when this run can no longer prove it holds the device lease, before any action of the run.
const LEASE_LOST_ADVICE: &str = "run the same command again; this run could no longer prove that it holds the device lease, so QaReN did not act on the device and did not restart or erase it";

// The run's reclaim budget, shared by every driver check of the run. Not `Debug`: it holds bundle identifiers.
#[derive(Default)]
pub struct ReclaimBudget {
    taken: Vec<Taken>,
}

impl ReclaimBudget {
    fn spent(&self) -> bool {
        self.taken.len() >= RECLAIM_ACTIONS
    }

    // A runner app this run already stopped and that is there again is removed; any other is stopped.
    fn rung_for(&self, bundle: &str) -> ReclaimAction {
        if self
            .taken
            .iter()
            .any(|t| t.action == ReclaimAction::Terminate && t.bundle == bundle)
        {
            ReclaimAction::Uninstall
        } else {
            ReclaimAction::Terminate
        }
    }

    fn join(&self, word: impl Fn(&Taken) -> String) -> String {
        if self.taken.is_empty() {
            return "none".to_string();
        }
        self.taken.iter().map(word).collect::<Vec<_>>().join(",")
    }

    // `reclaim=…; reclaim_results=…; reclaim_targets=…`, the actions' value-free record.
    fn fields(&self) -> String {
        format!(
            "reclaim={}; reclaim_results={}; reclaim_targets={}",
            self.join(|t| t.action.word().to_string()),
            self.join(|t| if t.ok { "ok" } else { "failed" }.to_string()),
            self.join(|t| format!("{}:{}", t.class.word(), t.pid)),
        )
    }

    // The detail note of the run's actions: their record and the host session of the last one.
    fn detail(&self) -> String {
        let host = self.taken.last().and_then(|t| t.host);
        format!("{}{}", self.fields(), host_fields(host))
    }

    // What QaReN asked the simulator to do in this run, once it acted.
    fn what(&self) -> &'static str {
        match self.taken.as_slice() {
            [_] => "to stop the runner app it found there",
            [_, second] if second.action == ReclaimAction::Uninstall => {
                "to stop the runner app it found there and then to remove it"
            }
            _ => "to stop the two runner apps it found there",
        }
    }

    // The next action once QaReN acted.
    fn advice(&self) -> String {
        format!("wait for the other automation session on this device to finish, then run the same command again; QaReN asked the simulator {}, and a UI driver was found again; QaReN did not stop any host process and did not restart or erase the device", self.what())
    }

    // The next action when the lease is lost after an action of the run.
    fn lease_lost_advice(&self) -> String {
        format!("run the same command again; this run could no longer prove that it holds the device lease, so QaReN took no further action; earlier in this run QaReN asked the simulator {}; it did not stop any host process and did not restart or erase the device", self.what())
    }
}

// What the reclaim needs to know about this run: the scan's runtime and the device, the app under test.
pub struct ReclaimScope<'a> {
    pub node: &'a Path,
    pub runtime_dir: &'a Path,
    pub worktree: &'a Path,
    pub udid: &'a str,
    pub app_id: &'a str,
}

// A refusal of a driver check, with the receipt notes that record what this run did before it (fixed words and
// numbers only).
#[derive(Debug)]
pub struct Refusal {
    pub failure: Failure,
    pub notes: Vec<(String, String)>,
}

impl From<Failure> for Refusal {
    fn from(failure: Failure) -> Self {
        Self {
            failure,
            notes: Vec::new(),
        }
    }
}

// `; host_session=<class>; host_session_pid=<pid>` or `; host_session=none`.
fn host_fields(host: Option<HostSession>) -> String {
    match host {
        Some(host) => format!("; host_session={}; host_session_pid={}", host.class.word(), host.pid),
        None => "; host_session=none".to_string(),
    }
}

// A driver check of `stage` on the leased simulator, with the reclaim. `lease_held` proves, right before each
// action, that this run still holds the device lease. Returns the receipt notes when the run may go on; a refusal
// or a cancellation carries the notes of the actions the run took.
pub fn check_and_reclaim(
    runner: &mut dyn Runner,
    stage: Stage,
    scope: &ReclaimScope,
    budget: &mut ReclaimBudget,
    lease_held: &mut dyn FnMut() -> bool,
) -> Result<Vec<(String, String)>, Refusal> {
    let started = runner.monotonic_ms();
    let (mut scans, mut driver_scans) = (0u32, 0u32);
    // Whether this check acted, and so saw a driver.
    let mut acted = false;
    // The run's actions so far, as notes of this stage.
    let trace = |budget: &ReclaimBudget, word: &str| {
        if budget.taken.is_empty() {
            return Vec::new();
        }
        vec![
            (format!("{}_reclaim", stage.key()), word.to_string()),
            (format!("{}_reclaim_detail", stage.key()), budget.detail()),
        ]
    };
    loop {
        let check = match core::observe_foreign_driver(
            runner,
            stage.label(),
            stage.phase(),
            scope.node,
            scope.runtime_dir,
            scope.worktree,
            scope.udid,
            None,
        ) {
            Ok(check) => check,
            Err(failure) => {
                return Err(Refusal {
                    failure,
                    notes: trace(budget, "cancelled"),
                })
            }
        };
        scans += u32::from(check.scans);
        let elapsed_ms = runner.monotonic_ms().saturating_sub(started);
        let driver = match check.verdict {
            DriverVerdict::Continue(result) => {
                // After an action only a complete scan without a UI driver reclaims the device.
                let (result, reclaim) = match (acted, result) {
                    (false, result) => (result, None),
                    (true, "unproven") => ("unproven", Some("unproven")),
                    (true, _) => ("clear_after_recheck", Some("reclaimed")),
                };
                let mut notes = core::driver_check_notes(
                    stage.key(),
                    result,
                    scans,
                    elapsed_ms,
                    &check.last_answer,
                );
                if let Some(word) = reclaim {
                    notes.extend(trace(budget, word));
                }
                return Ok(notes);
            }
            DriverVerdict::Persisting {
                driver,
                driver_scans: found,
            } => {
                driver_scans += u32::from(found);
                driver
            }
        };
        let refuse = |reason: &str, budget: &ReclaimBudget| {
            let mut suffix = String::new();
            if driver.class.runner_app() {
                suffix.push_str(&host_fields(driver.host));
            }
            if budget.taken.is_empty() {
                suffix.push_str("; reclaim=none");
            } else {
                suffix.push_str(&format!("; {}", budget.fields()));
            }
            suffix.push_str(&format!("; reclaim_reason={reason}"));
            let advice = if reason == "lease_unproven" {
                Some(if budget.taken.is_empty() {
                    LEASE_LOST_ADVICE.to_string()
                } else {
                    budget.lease_lost_advice()
                })
            } else {
                (!budget.taken.is_empty()).then(|| budget.advice())
            };
            Refusal {
                failure: core::driver_refusal(
                    stage.phase(),
                    stage.when(),
                    &driver,
                    scans,
                    driver_scans,
                    &check.last_answer,
                    elapsed_ms,
                    &suffix,
                    advice.as_deref(),
                ),
                notes: trace(budget, "refused"),
            }
        };
        // QaReN stops only an app inside the simulator; a host session is another program's process.
        if !driver.class.runner_app() {
            return Err(refuse("host_session", budget));
        }
        if budget.spent() {
            return Err(refuse("came_back", budget));
        }
        let bundle = match prove_runner_app(runner, scope, &driver) {
            Ok(bundle) => bundle,
            Err(reason) => return Err(refuse(reason, budget)),
        };
        if !lease_held() {
            return Err(refuse("lease_unproven", budget));
        }
        // `run_private` would not dispatch after a signal either; this ends the check as a cancellation before an
        // action that would not run is recorded.
        if let Some(reason) = runner.cancellation() {
            return Err(Refusal {
                failure: Failure::cancelled(stage.phase(), &reason),
                notes: trace(budget, "cancelled"),
            });
        }
        let (action, ok) = act(runner, scope.udid, &bundle, budget.rung_for(&bundle));
        budget.taken.push(Taken {
            action,
            ok,
            class: driver.class,
            pid: driver.pid.unwrap_or_default(),
            host: driver.host,
            bundle,
        });
        acted = true;
        runner.sleep(Duration::from_millis(RECLAIM_SETTLE_MS));
    }
}

#[derive(serde::Deserialize)]
struct KernelIdentity {
    v: u8,
    pid: u32,
    birth: DriverBirth,
    executable: String,
}

// The app to stop: the one app job the simulator's launchd lists with the runner's pid, a test runner app (its
// bundle ends in .xctrunner) that is neither the app under test nor QaReN's own runner; and the process is still
// the one the scan classified (the same pid and kernel birth, inside this simulator). Only fixed words leave.
fn prove_runner_app(
    runner: &mut dyn Runner,
    scope: &ReclaimScope,
    driver: &ForeignDriver,
) -> Result<String, &'static str> {
    if ios::canonical_udid(scope.udid).as_deref() != Some(scope.udid) {
        return Err("device_ineligible");
    }
    let (Some(pid), Some(birth)) = (driver.pid, driver.birth) else {
        return Err("identity_unproven");
    };
    let listing = runner.run_private(&ios::launchctl_list_spec(scope.udid), b"");
    let bundle = listing
        .clean()
        .then(|| ios::app_bundle_for_pid(listing.stdout(), pid))
        .flatten()
        .ok_or("bundle_unproven")?;
    if !bundle.ends_with(".xctrunner")
        || bundle == scope.app_id
        || bundle == ios::RUNNER_HOST_BUNDLE_ID
        || bundle == ios::RUNNER_TEST_HOST_BUNDLE_ID
    {
        return Err("bundle_unproven");
    }
    let observer = std::env::current_exe()
        .ok()
        .filter(|path| path.is_absolute())
        .ok_or("identity_unproven")?;
    let pid_arg = pid.to_string();
    let observed = runner.run_private(
        &CmdSpec::new(
            "driver-identity",
            &observer.to_string_lossy(),
            &[crate::process_observation::HELPER_ARG, &pid_arg],
            5,
        ),
        b"",
    );
    if !observed.clean() || observed.stdout().len() > 32_768 {
        return Err("identity_unproven");
    }
    let seen: KernelIdentity =
        serde_json::from_str(observed.stdout()).map_err(|_| "identity_unproven")?;
    if seen.v != 1
        || seen.pid != pid
        || seen.birth != birth
        || !seen
            .executable
            .contains(&format!("/CoreSimulator/Devices/{}/", scope.udid))
    {
        return Err("identity_unproven");
    }
    Ok(bundle)
}

// Asks the simulator to stop (and for the second rung also to remove) the runner app, and returns the action it
// took with whether that command exited 0. A signal that arrives during the stop leaves the app installed, so the
// action taken is then the stop. Its output is never read: it can name the app. Whether it worked is judged by the
// next driver check, not by the exit code.
fn act(
    runner: &mut dyn Runner,
    udid: &str,
    bundle: &str,
    action: ReclaimAction,
) -> (ReclaimAction, bool) {
    let stop = runner.run_private(&ios::terminate_spec(udid, bundle), b"");
    let stopped = stop.exit_code() == Some(0) && !stop.timed_out();
    if action == ReclaimAction::Terminate || runner.cancellation().is_some() {
        return (ReclaimAction::Terminate, stopped);
    }
    let removed = runner.run_private(&ios::uninstall_app_spec(udid, bundle), b"");
    (
        ReclaimAction::Uninstall,
        removed.exit_code() == Some(0) && !removed.timed_out(),
    )
}
