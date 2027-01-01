mod iphone;
mod remove_runner;
mod runner;
pub(crate) use iphone::{
    remove_runner_log as remove_iphone_runner_log, retire as retire_iphone_runner,
};
pub use remove_runner::remove_runner;
pub use runner::RunnerCleanupPolicy;

use crate::adapters::{android, ios, metro};
use crate::exec::{CmdOutput, CmdSpec, Runner};
use crate::failure::{Failure, FailureCode};
use crate::receipt::{Receipt, ReceiptResult};
use crate::runrecord::{
    probe_pid_identity, AppRemoval, GroupCleanupResult, Phase, PidIdentity, PidLiveness, RunRecord,
};
use crate::scenario::Platform;
use crate::timefmt;
use std::path::Path;
use std::time::Duration;

// The Node step, to add to a helper's failure only when the Node it ran on is too old or missing.
fn node_next_step(runner: &mut dyn Runner, node: &Path) -> String {
    crate::run::preflight_node(runner, node)
        .err()
        .map(|failure| format!("; {}", failure.next_action))
        .unwrap_or_default()
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Outcome {
    Removed,
    RemovedBytes(Option<u64>),
    Absent,
    // A borrowed resource this run never owned; left exactly as found.
    Kept,
    // Kept alive for inspection after a failed walk; unclean so the lease and record stay with the run.
    Held(String),
    Refused(String),
    Unresolved(String),
}

impl Outcome {
    pub fn render(&self) -> String {
        match self {
            Outcome::Removed => "removed".to_string(),
            Outcome::RemovedBytes(Some(bytes)) => format!("removed (reclaimed {bytes} bytes)"),
            Outcome::RemovedBytes(None) => "removed (reclaimed bytes unknown)".into(),
            Outcome::Absent => "absent".to_string(),
            Outcome::Kept => "kept".to_string(),
            Outcome::Held(reason) => format!("held: {reason}"),
            Outcome::Refused(reason) => format!("refused: {reason}"),
            Outcome::Unresolved(reason) => format!("unresolved: {reason}"),
        }
    }

    pub fn clean(&self) -> bool {
        matches!(
            self,
            Outcome::Removed | Outcome::RemovedBytes(_) | Outcome::Absent | Outcome::Kept
        )
    }

    fn group_result(&self) -> GroupCleanupResult {
        match self {
            Outcome::Removed | Outcome::RemovedBytes(_) => GroupCleanupResult::Removed,
            Outcome::Absent => GroupCleanupResult::Absent,
            Outcome::Refused(_) => GroupCleanupResult::Refused,
            _ => GroupCleanupResult::Unresolved,
        }
    }
}

pub fn cleanup_deps_cache(runner: &mut dyn Runner, runs_root: &Path) -> Receipt {
    let mut receipt = Receipt::new(
        "cleanup",
        "deps-cache",
        ReceiptResult::Cleaned,
        "cleanup",
        timefmt::iso8601_utc(runner.now_epoch_ms()),
    );
    match crate::deps_cache::cleanup_cache(runner, runs_root) {
        Ok(()) => {
            receipt.cleanup.insert(
                "deps_cache".into(),
                "removed entries without live or unknown readers; retained unproven owners".into(),
            );
        }
        Err(_) => {
            receipt.result = ReceiptResult::Unknown;
            receipt.failure = Some(Failure::new(
                "cleanup",
                FailureCode::CleanupIncomplete,
                "dependency cache cleanup is incomplete",
                "retry qaren cleanup --deps-cache when cache owners are idle",
            ));
        }
    }
    receipt.commands_executed = runner.commands_executed();
    receipt
}

pub fn cleanup(runner: &mut dyn Runner, runs_root: &Path, run_id: &str) -> Receipt {
    cleanup_with(runner, runs_root, run_id, None)
}

// A dead holder's device lease is reclaimed only through that run's own cleanup proofs.
pub fn reclaim_dead_holder(
    runner: &mut dyn Runner,
    runs_root: &Path,
    busy: &crate::lease::Busy,
) -> Result<String, Failure> {
    reclaim_dead_holder_with_runtime(runner, runs_root, busy, None)
}

// The dead holder's run id when reclaiming it would run a cleanup that can delete its simulator.
pub fn dead_holder_owns_simulator(runs_root: &Path, busy: &crate::lease::Busy) -> Option<String> {
    let (Some(holder), Some(PidLiveness::Dead | PidLiveness::AliveForeign)) =
        (busy.holder.as_ref(), busy.liveness)
    else {
        return None;
    };
    let record = RunRecord::load(runs_root, &holder.run_id).ok()?;
    (record.resources.ios_simulator.is_some() && !record.resources.device_borrowed)
        .then(|| holder.run_id.clone())
}

pub fn reclaim_dead_holder_with_runtime(
    runner: &mut dyn Runner,
    runs_root: &Path,
    busy: &crate::lease::Busy,
    runtime_context: Option<(&Path, &Path)>,
) -> Result<String, Failure> {
    let mut cleanup_runner = crate::exec::CleanupRunner(runner);
    let runner: &mut dyn Runner = &mut cleanup_runner;
    let (Some(holder), Some(PidLiveness::Dead | PidLiveness::AliveForeign)) =
        (busy.holder.as_ref(), busy.liveness)
    else {
        return Err(busy.failure.clone());
    };
    // No cleanup can run without the holder's records; keep the lease's own release advice.
    if crate::lease::records_gone(holder) {
        return Err(busy.failure.clone());
    }
    let run_id = holder.run_id.clone();
    let refuse = |detail: String| {
        Failure::new(
            "lease",
            FailureCode::DeviceBusy,
            format!("the device lease is held by run {run_id}, whose qaren process is gone, but {detail}"),
            format!(
                "run {} once its resources are accounted for",
                crate::lease::cleanup_command(&run_id, holder)
            ),
        )
    };
    let mut record = RunRecord::load(runs_root, &run_id)
        .map_err(|f| refuse(format!("its run record is not readable here: {}", f.detail)))?;
    let owned_by_holder = matches!(
        (&record.prepare, &holder.identity),
        (Some(a), Some(b)) if a.pid == b.pid && a.started_at == b.started_at
    ) && record
        .resources
        .lease
        .as_ref()
        .is_some_and(|l| l.holder == holder.holder && l.run_id == holder.run_id);
    if !owned_by_holder {
        return Err(refuse(
            "its run record does not name the lease holder's process; nothing was cleaned".into(),
        ));
    }
    // An owner that died before its own core cleanup never read the core's wire to the end: an announced driver may
    // be missing from its record.
    if record.scenario.platform == Platform::Ios
        && record.resources.core.is_some()
        && !record.resources.runner_driver_unproven
    {
        record.resources.runner_driver_unproven = true;
        if let Err(f) = record.save(runs_root) {
            return Err(refuse(format!(
                "its run record could not be marked before cleanup: {}",
                f.detail
            )));
        }
    }
    // The runner recovery of `qaren cleanup <run>`, except that a host the dead run did not record stays untouched.
    let receipt = if record.scenario.platform == Platform::Ios {
        cleanup_with_authority(
            runner,
            runs_root,
            &run_id,
            None,
            runtime_context,
            RunnerCleanupPolicy::ReapRecordedDriver,
            HostAuthority::DeadHolderReclaim,
        )
    } else {
        cleanup_with_runtime(runner, runs_root, &run_id, None, runtime_context)
    };
    if receipt.result != ReceiptResult::Cleaned {
        let unproven: Vec<String> = receipt
            .cleanup
            .iter()
            .filter(|(_, outcome)| {
                !matches!(outcome.as_str(), "removed" | "absent" | "kept")
                    && !outcome.starts_with("removed (reclaimed ")
            })
            .map(|(leg, outcome)| format!("{leg}={outcome}"))
            .collect();
        let detail = format!("its cleanup is not proven ({})", unproven.join(", "));
        let busy = |next: String| {
            Failure::new(
                "lease",
                FailureCode::DeviceBusy,
                format!("the device lease is held by run {run_id}, whose qaren process is gone, but {detail}"),
                next,
            )
        };
        let cleanup = crate::lease::cleanup_command(&run_id, holder);
        // Steps that keep the simulator apply only to one QaReN borrowed; a created simulator is cleanup's to delete.
        let udid = record
            .resources
            .ios_simulator
            .as_ref()
            .filter(|_| record.resources.device_borrowed)
            .map(|sim| sim.udid.clone());
        let unrecorded_host = record.resources.runner_host.is_none()
            && receipt.cleanup.get("runner_host").map(String::as_str)
                == Some("unresolved: runner host present without exact process ownership; left untouched");
        // QaReN already ran that run's runner recovery here, so it names the step that recovery left, not a rerun.
        let shutdown_sequence = |udid: &str| {
            busy(format!(
                "shut down only simulator {udid} (xcrun simctl shutdown {udid}; ask its owner first if it is lent), then run {cleanup} once, then boot it again (xcrun simctl boot {udid}, or pass --boot-device with --device {udid}) before the next run"
            ))
        };
        let driver_unproven = record.resources.runner_driver_unproven;
        return Err(match (udid, receipt.recovery.clone()) {
            (Some(udid), _) if unrecorded_host && !driver_unproven => busy(format!(
                "QaReN's runner app is running on simulator {udid} and run {run_id} did not prove it absent before its walk started, so QaReN does not stop it on its own; if no other tool is driving that simulator, run {cleanup} once (it stops only QaReN's own runner apps there; if it refuses, follow its next_action), then run this command again"
            )),
            (Some(udid), Some(recovery))
                if recovery.action == crate::failure::RecoveryAction::RequestExactSimulatorShutdown =>
            {
                shutdown_sequence(&udid).with_recovery(recovery)
            }
            (Some(udid), _) if unrecorded_host => shutdown_sequence(&udid),
            (_, Some(recovery)) if recovery.key.as_deref() == Some("ios_runner_cleanup") => {
                busy(recovery.runner_next_action(&run_id)).with_recovery(recovery)
            }
            _ => refuse(detail),
        });
    }
    Ok(run_id)
}

// A run that never wrote run.json, or whose records were deleted, can still hold locks; only the orphan gate may release them.
pub fn cleanup_with_orphan_locks(
    runner: &mut dyn Runner,
    runs_root: &Path,
    lock_root: Option<&Path>,
    run_id: &str,
    remove_app: Option<&str>,
) -> Receipt {
    cleanup_with_orphan_locks_policy(
        runner,
        runs_root,
        lock_root,
        run_id,
        remove_app,
        RunnerCleanupPolicy::GracefulOnly,
    )
}

pub fn cleanup_with_orphan_locks_policy(
    runner: &mut dyn Runner,
    runs_root: &Path,
    lock_root: Option<&Path>,
    run_id: &str,
    remove_app: Option<&str>,
    policy: RunnerCleanupPolicy,
) -> Receipt {
    let mut receipt =
        cleanup_with_orphan_locks_inner(runner, runs_root, lock_root, run_id, remove_app, policy);
    // A refused removal confirmation touches nothing, helpers included.
    if receipt
        .failure
        .as_ref()
        .is_some_and(|f| f.code == FailureCode::AppRemovalNotConfirmed)
    {
        return receipt;
    }
    // This entry belongs to command-line cleanup; cleanup invoked by a run stays unchanged.
    let os = runner.host_os();
    let mut cleanup_runner = crate::exec::CleanupRunner(runner);
    name_unclear_processes(
        &mut cleanup_runner,
        &mut receipt,
        runs_root,
        lock_root,
        run_id,
        remove_app,
    );
    let helpers = crate::device_helpers::stop_orphans(&mut cleanup_runner, os, true);
    super::attach_device_helpers(&mut receipt, &helpers);
    receipt.commands_executed = cleanup_runner.commands_executed();
    receipt
}

// A record of 2.6.0 or older cannot always tell its process from another program that got the same number. Such a
// process keeps the run's locks, so the caller has to learn which one it is and what frees them.
fn name_unclear_processes(
    runner: &mut dyn Runner,
    receipt: &mut Receipt,
    runs_root: &Path,
    lock_root: Option<&Path>,
    run_id: &str,
    remove_app: Option<&str>,
) {
    if receipt.result == ReceiptResult::Cleaned {
        return;
    }
    // The removal is repeated only while it was not tried: a second try is refused, and without a readable record only
    // the plain command frees the locks.
    let untried = remove_app.filter(|_| !receipt.cleanup.contains_key("app_install"));
    let (recorded, repeat): (Vec<_>, _) = match RunRecord::load(runs_root, run_id) {
        Ok(record) => (crate::runrecord::recorded_processes(&record), untried),
        Err(_) => (
            lock_root
                .map(|root| held_by(root, run_id))
                .unwrap_or_default()
                .into_iter()
                .filter_map(|(_, held)| held.identity)
                .collect(),
            None,
        ),
    };
    let mut unclear: Vec<i32> = recorded
        .iter()
        .filter(|identity| crate::runrecord::start_is_unclear(runner, identity))
        .map(|identity| identity.pid)
        .collect();
    unclear.sort_unstable();
    unclear.dedup();
    if unclear.is_empty() {
        return;
    }
    let pids = unclear
        .iter()
        .map(i32::to_string)
        .collect::<Vec<_>>()
        .join(",");
    let retry = cleanup_command(run_id, repeat);
    let advice = format!(
        "QaReN 2.6.0 or older recorded this run without its time zone and system language, so what runs as process {pids} may be the run's or another program; QaReN sent it no signal and keeps the locks that depend on it. `ps -p {pids} -o pid=,lstart=,command=` shows what it is. If it is the run's, run `{retry}` in the time zone and system language the run started in. If it is another program, run it once that program has ended or the computer has restarted; that frees the locks"
    );
    let with_advice = |next: &str| format!("{}. {advice}", next.trim_end_matches('.'));
    receipt.next_action = with_advice(&receipt.next_action);
    if let Some(failure) = &mut receipt.failure {
        failure.next_action =
            crate::redact::OutputText::from_output(&with_advice(failure.next_action.as_str()));
    }
}

fn cleanup_with_orphan_locks_inner(
    runner: &mut dyn Runner,
    runs_root: &Path,
    lock_root: Option<&Path>,
    run_id: &str,
    remove_app: Option<&str>,
    policy: RunnerCleanupPolicy,
) -> Receipt {
    let mut receipt = cleanup_with_policy(runner, runs_root, run_id, remove_app, None, policy);
    let unavailable = receipt
        .failure
        .as_ref()
        .is_some_and(|f| f.code == FailureCode::RunRecordUnavailable);
    let Some(lock_root) = lock_root.filter(|_| unavailable && remove_app.is_none()) else {
        return receipt;
    };
    let mut cleanup_runner = crate::exec::CleanupRunner(runner);
    let runner: &mut dyn Runner = &mut cleanup_runner;
    let outcomes = release_orphan_locks(runner, lock_root, run_id);
    if outcomes.is_empty() {
        return receipt;
    }
    let refused: Vec<&str> = outcomes
        .iter()
        .filter_map(|(_, outcome)| match outcome {
            Outcome::Refused(reason) => Some(reason.as_str()),
            _ => None,
        })
        .collect();
    if refused.is_empty() {
        receipt.result = ReceiptResult::Cleaned;
        receipt.failure = None;
        receipt.next_action = String::new();
    } else {
        receipt.next_action = refused.join("; ");
    }
    receipt.cleanup.extend(
        outcomes
            .iter()
            .map(|(leg, outcome)| (leg.clone(), outcome.render())),
    );
    receipt.commands_executed = runner.commands_executed();
    receipt
}

fn held_by(
    lock_root: &Path,
    run_id: &str,
) -> Vec<(std::path::PathBuf, crate::buildplan::LockHolder)> {
    let Ok(entries) = std::fs::read_dir(lock_root) else {
        return Vec::new();
    };
    // Probe in name order so the receipt and the probe sequence never depend on readdir order.
    let mut dirs: Vec<_> = entries.flatten().map(|entry| entry.path()).collect();
    dirs.sort();
    dirs.into_iter()
        .filter_map(|dir| {
            let held = crate::buildplan::read_holder(&dir).filter(|held| held.run_id == run_id)?;
            Some((dir, held))
        })
        .collect()
}

fn release_orphan_locks(
    runner: &mut dyn Runner,
    lock_root: &Path,
    run_id: &str,
) -> Vec<(String, Outcome)> {
    let mut outcomes = Vec::new();
    for (dir, held) in held_by(lock_root, run_id) {
        let liveness = held
            .identity
            .as_ref()
            .map(|identity| probe_pid_identity(runner, identity));
        let outcome = if crate::lease::release_orphan(runner, &dir, &held, liveness) {
            Outcome::Removed
        } else {
            Outcome::Refused(crate::lease::contended_advice(&dir, Some(&held)))
        };
        let name = dir.file_name().unwrap_or_default().to_string_lossy();
        outcomes.push((format!("lock:{name}"), outcome));
    }
    outcomes
}

// `remove_app` confirms "<run-id>/<remote-serial>/<app-id>"; None skips uninstall.
pub fn cleanup_with(
    runner: &mut dyn Runner,
    runs_root: &Path,
    run_id: &str,
    remove_app: Option<&str>,
) -> Receipt {
    cleanup_with_runtime(runner, runs_root, run_id, remove_app, None)
}

pub fn cleanup_with_runtime(
    runner: &mut dyn Runner,
    runs_root: &Path,
    run_id: &str,
    remove_app: Option<&str>,
    runtime_context: Option<(&Path, &Path)>,
) -> Receipt {
    cleanup_with_policy(
        runner,
        runs_root,
        run_id,
        remove_app,
        runtime_context,
        RunnerCleanupPolicy::GracefulOnly,
    )
}

pub fn cleanup_with_policy(
    runner: &mut dyn Runner,
    runs_root: &Path,
    run_id: &str,
    remove_app: Option<&str>,
    runtime_context: Option<(&Path, &Path)>,
    policy: RunnerCleanupPolicy,
) -> Receipt {
    cleanup_with_authority(
        runner,
        runs_root,
        run_id,
        remove_app,
        runtime_context,
        policy,
        HostAuthority::OwnerGone,
    )
}

// The next step repeats the removal the caller confirmed, or following it would clean the run up and keep the app.
fn cleanup_command(run_id: &str, remove_app: Option<&str>) -> String {
    match remove_app {
        Some(confirmation) => {
            let confirmation = super::doctor::sh(confirmation);
            format!("qaren cleanup {run_id} --remove-app --confirm-remove-app {confirmation}")
        }
        None => format!("qaren cleanup {run_id}"),
    }
}

// A refusal's own next step sends the reader to resolve the resources by hand, which would end a run that still uses them.
fn name_owner_step(
    receipt: &mut Receipt,
    owner: PidLiveness,
    prepare: &crate::runrecord::PidIdentity,
    remove_app: Option<&str>,
) {
    let run_id = &receipt.run_id;
    let pid = prepare.pid;
    let retry = cleanup_command(run_id, remove_app);
    // The number can be another program's by the time someone follows this step, so the start time decides there too.
    let (zone, started) = match &prepare.started_utc {
        Some(utc) => ("TZ=UTC0 LC_ALL=C ", utc),
        None => ("", &prepare.started_at),
    };
    let look = format!("`{zone}ps -p {pid} -o pid=,lstart=,command=`");
    let next = match owner {
        PidLiveness::AliveMatching => format!(
            "run {run_id} is still going in its qaren process {pid}: wait until it ends, or end it with Ctrl+C in its terminal; if you cannot reach that terminal, use `kill {pid}` only right after {look} still shows the run's qaren, started {started}; then run {retry} --json"
        ),
        _ => format!(
            "qaren could not tell whether process {pid} is still run {run_id}, so it left the run alone: look with {look}; if it shows the run's qaren, started {started}, wait until it ends or end it; then run {retry} --json again"
        ),
    };
    if let Some(failure) = &mut receipt.failure {
        failure.next_action = crate::redact::OutputText::from_output(&next);
    }
    receipt.next_action = next;
}

fn ask_owner(
    runner: &mut dyn Runner,
    runs_root: &Path,
    record: &mut RunRecord,
) -> Result<Option<PidLiveness>, Failure> {
    let Some(prepare) = &record.prepare else {
        return Ok(None);
    };
    let owner = Some(probe_pid_identity(runner, prepare));
    // The owner may have saved one more resource and died since this record was read. Cleanup saves the record it works
    // on, so the older view would erase that resource from the record and leave it held.
    if owner_is_gone(owner) {
        *record = RunRecord::load(runs_root, &record.run_id)?;
    }
    Ok(owner)
}

fn owner_is_gone(owner: Option<PidLiveness>) -> bool {
    matches!(owner, Some(PidLiveness::Dead | PidLiveness::AliveForeign))
}

fn cleanup_with_authority(
    runner: &mut dyn Runner,
    runs_root: &Path,
    run_id: &str,
    remove_app: Option<&str>,
    runtime_context: Option<(&Path, &Path)>,
    policy: RunnerCleanupPolicy,
    host_authority: HostAuthority,
) -> Receipt {
    let mut cleanup_runner = crate::exec::CleanupRunner(runner);
    let runner: &mut dyn Runner = &mut cleanup_runner;
    let unreadable = |runner: &mut dyn Runner, failure: Failure| {
        let mut receipt = Receipt::new(
            "cleanup",
            run_id,
            ReceiptResult::Refused,
            "load",
            timefmt::iso8601_utc(runner.now_epoch_ms()),
        );
        receipt.next_action = failure.next_action.to_string();
        receipt.failure = Some(failure);
        receipt.commands_executed = runner.commands_executed();
        receipt
    };
    let mut record = match RunRecord::load(runs_root, run_id) {
        Ok(record) => record,
        Err(failure) => return unreadable(runner, failure),
    };
    if let Some(confirmation) = remove_app {
        if let Err(detail) = removal_confirmed(&record, confirmation) {
            let mut receipt = Receipt::new(
                "cleanup",
                run_id,
                ReceiptResult::Refused,
                record.phase.as_str(),
                timefmt::iso8601_utc(runner.now_epoch_ms()),
            );
            receipt.scenario = Some(super::scenario_identity(&record));
            receipt.machine = record.machine.clone();
            receipt.candidate = Some(record.candidate.clone());
            receipt.device = Some(super::device_identity(&record));
            let next_action = match record.resources.borrowed_android() {
                Some(borrowed) => format!(
                    "omit --remove-app; to remove the app, run adb -s {} uninstall {} yourself",
                    borrowed.serial, record.candidate.app_id
                ),
                None => "re-run with --remove-app --confirm-remove-app <run-id>/<remote-serial>/<app-id> naming exactly this run, its leased emulator serial and its app id, or omit --remove-app for legacy cleanup".to_string(),
            };
            receipt.failure = Some(Failure::new(
                "cleanup",
                FailureCode::AppRemovalNotConfirmed,
                detail,
                next_action.clone(),
            ));
            receipt.next_action = next_action;
            receipt.commands_executed = runner.commands_executed();
            return receipt;
        }
    }
    let owner = match ask_owner(runner, runs_root, &mut record) {
        Ok(owner) => owner,
        Err(failure) => return unreadable(runner, failure),
    };
    record.resources.runner_cleanup_cause = None;

    let owner_refusal =
        || Outcome::Refused("the run's qaren process is alive or unproven gone".to_string());
    let had_runner =
        !record.resources.runner_drivers.is_empty() || record.resources.runner_host.is_some();
    let producers = record.resources.core.is_some() || !record.resources.runner_drivers.is_empty();
    // A held pool creation lock means the creator may still be counting, creating or enrolling.
    let guarded_simulator = !record.resources.can_release_borrowed_ios_stop()
        || record.resources.pool_create_lock.is_some()
        || (record.resources.device_borrowed
            && record.resources.ios_simulator.is_some()
            && record.resources.lease.is_some());
    let guarded_phone = record.resources.android_device.is_some();
    // Runner products on a person's iPhone are retired only once the run's own process is proven gone.
    let guarded_iphone = record
        .resources
        .ios_physical
        .as_ref()
        .is_some_and(crate::runrecord::IosPhysicalResource::cleanup_owed);
    let cache_owned = record
        .resources
        .deps_cache
        .as_ref()
        .is_some_and(|r| r.reader || r.staging);
    let guarded_build_slot = record.resources.build_slot.is_some();
    // A dependency install's lock is the run's build lock while the install runs; until the run's own qaren
    // process is proven gone, cleanup neither signals its installer nor releases the claim from this snapshot.
    let guarded_install = record.resources.build_lock.as_ref().is_some_and(|lock| {
        lock.lock_dir
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| name.starts_with("deps-install-"))
    });
    let owner_gone = owner_is_gone(owner);
    // A recorded owner decides for the whole run, whatever it holds: a live run also has what no leg here names, and
    // saves its next resource while cleanup works. One that was never recorded can never be proven gone, so it keeps
    // only what a live run would lose for good.
    if !owner_gone
        && (owner.is_some()
            || guarded_simulator
            || guarded_phone
            || guarded_iphone
            || guarded_build_slot
            || guarded_install)
    {
        // Retired drivers can leave their host on the simulator: the receipt names why it stays.
        let runner_host_owed = record.resources.runner_driver_cleanup.is_some()
            && !record.resources.runner_host_absent;
        if had_runner || runner_host_owed {
            mark_runner_reason(&mut record, crate::failure::RecoveryReason::OwnerUnproven);
        }
        let held = [
            (guarded_simulator, "simulator"),
            (guarded_phone, "android_device"),
            (guarded_iphone, "iphone_runner"),
            (guarded_build_slot, "build_slot"),
            (guarded_install, "build_lock"),
            (producers || cache_owned, "core"),
            (record.resources.lease.is_some(), "device_lease"),
            (record.resources.build_lock.is_some(), "build_lock"),
            (record.resources.usb_device.is_some(), "usb_device_claim"),
            (record.resources.farm.is_some(), "farm_lease"),
            (record.resources.ios_simulator.is_some(), "simulator"),
            (record.resources.metro.is_some(), "metro"),
            (record.resources.recorder.is_some(), "recorder"),
            (record.resources.pr_worktree.is_some(), "pr_worktree"),
        ]
        .into_iter()
        .find_map(|(held, leg)| held.then_some(leg));
        let mut legs = vec![(held.unwrap_or("run").to_string(), owner_refusal())];
        if record.resources.device_borrowed && record.resources.ios_simulator.is_some() {
            legs.push((
                "simulator_log".to_string(),
                recorded_log_outcome(&record.resources),
            ));
        }
        let mut receipt =
            finish_cleanup(runner, runs_root, run_id, remove_app, &mut record, legs, false);
        if let (Some(owner), Some(prepare)) = (owner, &record.prepare) {
            name_owner_step(&mut receipt, owner, prepare, remove_app);
        }
        return receipt;
    }

    let mut outcomes: Vec<(String, Outcome)> = Vec::new();

    if let Some(outcome) = cleanup_build(runner, &mut record, runs_root) {
        outcomes.push(("build_process".to_string(), outcome));
    }

    if record.resources.core.is_some() {
        let outcome = if owner_gone {
            cleanup_core(runner, &mut record, runs_root, false)
        } else {
            Some(owner_refusal())
        };
        if let Some(outcome) = outcome {
            outcomes.push(("core".to_string(), outcome));
        }
    }
    if let Some(m) = record.resources.metro.clone() {
        outcomes.push(("metro".to_string(), cleanup_metro_group(runner, &m)));
    }

    if let Some(outcome) = cleanup_build_slot(runner, &mut record) {
        outcomes.push(("build_slot".into(), outcome));
    }

    if !record.resources.runner_drivers.is_empty() {
        let outcome = if owner_gone {
            cleanup_runner_drivers_with_policy(runner, &mut record, runs_root, policy)
        } else {
            mark_runner_reason(&mut record, crate::failure::RecoveryReason::OwnerUnproven);
            Some(owner_refusal())
        };
        if let Some(outcome) = outcome {
            outcomes.push(("runner_driver".to_string(), outcome));
        }
    }

    if let Some(outcome) =
        cleanup_runner_host_with_policy(runner, &mut record, runs_root, policy, host_authority)
    {
        // A reclaim that met a host the dead run did not record as its own tried no recovery that failed.
        let reclaim_left_unrecorded = host_authority == HostAuthority::DeadHolderReclaim
            && !record.resources.runner_host.as_ref().is_some_and(|host| {
                record
                    .resources
                    .ios_simulator
                    .as_ref()
                    .is_some_and(|sim| sim.udid == host.udid)
            });
        if policy == RunnerCleanupPolicy::ReapRecordedDriver
            && !reclaim_left_unrecorded
            && !outcome.clean()
            && record.resources.runner_drivers.is_empty()
            && runner::core_quiescent(&record)
            && record.resources.runner_cleanup_cause.is_none()
        {
            mark_runner_reason(
                &mut record,
                crate::failure::RecoveryReason::HostCleanupFailed,
            );
        }
        outcomes.push(("runner_host".to_string(), outcome));
    }

    let owner_alive = !owner_gone
        && (record.resources.recorder.is_some() || record.resources.pr_worktree.is_some());
    if record.resources.recorder.is_some() {
        let outcome = if owner_alive {
            owner_refusal()
        } else {
            crate::record::stop(runner, &mut record, runs_root)
        };
        outcomes.push(("recorder".to_string(), outcome));
    }

    match record.scenario.platform {
        Platform::Ios => {
            if let Some(sim) = record.resources.ios_simulator.clone() {
                // A --new simulator is deleted whole, so it has no log leg.
                let (outcome, log) = if record.resources.device_borrowed {
                    cleanup_borrowed_ios(
                        runner,
                        &mut record,
                        runs_root,
                        &outcomes,
                        owner_alive,
                        runtime_context,
                    )
                } else {
                    let destruction_refusal = if !record.resources.can_release_build_ownership() {
                        Some(Outcome::Unresolved(
                            "build process cleanup is unproven; simulator retained".into(),
                        ))
                    } else if !producers_quiescent(&outcomes)
                        || record.resources.core.is_some()
                        || !record.resources.runner_drivers.is_empty()
                        || (had_runner
                            && !outcomes
                                .iter()
                                .any(|(leg, outcome)| leg == "runner_host" && outcome.clean()))
                    {
                        Some(Outcome::Unresolved(
                            "producer cleanup or runner host absence is unproven; simulator retained"
                                .into(),
                        ))
                    } else {
                        None
                    };
                    (
                        cleanup_simulator(runner, &sim.udid, &sim.name, destruction_refusal),
                        None,
                    )
                };
                outcomes.push(("simulator".to_string(), outcome));
                if let Some(log) = log {
                    outcomes.push(("simulator_log".to_string(), log));
                }
            }
            let producers_gone = producers_quiescent(&outcomes)
                && record.resources.core.is_none()
                && record.resources.runner_drivers.is_empty();
            let (node, runtime_dir) = match runtime_context {
                Some((node, runtime_dir)) => (node.to_path_buf(), runtime_dir.to_path_buf()),
                None => (
                    crate::run::node_from_env(runner),
                    crate::run::default_runtime_dir(),
                ),
            };
            if let Some(outcome) =
                remove_iphone_runner_log(runner, &mut record, producers_gone, &node, &runtime_dir)
            {
                outcomes.push(("iphone_runner_log".to_string(), outcome));
            }
            if let Some(outcome) = retire_iphone_runner(runner, &mut record, producers_gone) {
                outcomes.push(("iphone_runner".to_string(), outcome));
            }
        }
        // A borrowed device has no owned server or tunnel; a phone's claim and the lease below gate on its legs.
        Platform::Android if record.resources.borrowed_android().is_some() => {
            outcomes.extend(release_borrowed_android(runner, &record));
            outcomes.extend(release_runner_packages(
                runner,
                &mut record,
                runs_root,
                &outcomes,
                false,
            ));
            release_borrowed_phone_claim(&mut record, runs_root, &mut outcomes);
        }
        Platform::Android => {
            let server = record.resources.adb_server.clone();
            let is_usb =
                record.resources.usb_device.is_some() || record.scenario.android_usb.is_some();
            let mut removal_evidence_persisted = true;
            // Removal needs the lease, tunnel and private server alive to prove ownership.
            if remove_app.is_some() {
                let (mut outcome, removal) = remove_app_install(runner, &record);
                if let (Some(removal), Some(install)) =
                    (removal, record.resources.app_install.as_mut())
                {
                    install.removal = Some(removal);
                    // The removal must be durable before any lease release.
                    if let Err(failure) = record.save(runs_root) {
                        removal_evidence_persisted = false;
                        outcome = Outcome::Unresolved(format!(
                            "{} but the removal record could not be persisted: {}",
                            outcome.render(),
                            failure.detail
                        ));
                    }
                }
                outcomes.push(("app_install".to_string(), outcome));
            }
            // A recorded reverse mapping lives device-side; it can only be
            // removed through the run's own live adb server.
            if let Some(reverse_port) = record.resources.adb_reverse_port {
                match (
                    record.resources.adb_local_serial.clone(),
                    record.resources.adb_path.clone(),
                    &server,
                ) {
                    (Some(serial), Some(adb), Some(srv)) => {
                        push_reverse_outcome(
                            runner,
                            &record,
                            &mut outcomes,
                            reverse_port,
                            serial,
                            adb,
                            srv,
                            is_usb,
                        );
                    }
                    // A mapping was recorded but the path to remove it was
                    // never fully persisted; it cannot be proven gone.
                    _ => outcomes.push((
                        "adb_reverse".to_string(),
                        Outcome::Unresolved(format!(
                            "a reverse mapping tcp:{reverse_port} is recorded but the run's adb serial/path/server record is incomplete; remove it manually if present"
                        )),
                    )),
                }
            }
            if !is_usb {
                match (
                    record.resources.adb_local_serial.clone(),
                    record.resources.adb_path.clone(),
                    &server,
                ) {
                    (Some(serial), Some(adb), Some(srv)) => {
                        // Disconnecting is only meaningful while the run's own adb
                        // server is still alive; killing the server below drops the
                        // connection either way.
                        let server_alive = srv.identity.as_ref().is_some_and(|i| {
                            probe_pid_identity(runner, i) == PidLiveness::AliveMatching
                        });
                        let outcome = if !android::is_tunneled_serial(&serial) {
                            Outcome::Refused(format!(
                                "recorded serial {serial:?} is not a loopback tunnel endpoint"
                            ))
                        } else if server_alive {
                            disconnect_adb(runner, &adb, srv.server_port, &serial)
                        } else {
                            Outcome::Absent
                        };
                        outcomes.push(("adb_connection".to_string(), outcome));
                    }
                    // A recorded adb path without a serial means connect never
                    // succeeded; there is no connection resource to remove.
                    (None, _, _) => {}
                    _ => outcomes.push((
                        "adb_connection".to_string(),
                        Outcome::Refused(
                            "record carries an adb serial without a path/server; not touching adb"
                                .to_string(),
                        ),
                    )),
                }
            }
            if let Some(srv) = server {
                outcomes.push((
                    "adb_server".to_string(),
                    cleanup_process_group(
                        runner,
                        srv.identity.as_ref(),
                        srv.spawned.pgid,
                        Some(srv.server_port),
                    ),
                ));
            }
            // Keyed off its own resource, not the server: prepare can die
            // between writing the key and spawning the server.
            if let Some(vendor_key) = record.resources.adb_vendor_key.clone() {
                let run_dir = RunRecord::run_dir(runs_root, run_id);
                let key_normal = vendor_key
                    .components()
                    .all(|c| !matches!(c, std::path::Component::ParentDir));
                let key_outcome = if !key_normal || !vendor_key.starts_with(&run_dir) {
                    Outcome::Refused(format!(
                        "recorded vendor key {} is outside the run directory; not deleting",
                        vendor_key.display()
                    ))
                } else {
                    match std::fs::remove_file(&vendor_key) {
                        Ok(()) => Outcome::Removed,
                        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Outcome::Absent,
                        Err(e) => Outcome::Unresolved(format!("cannot remove vendor key: {e}")),
                    }
                };
                outcomes.push(("adb_vendor_key".to_string(), key_outcome));
            }
            let mut tunnel_clean = true;
            let mut tunnel_port = None;
            if let Some(tunnel) = record.resources.tunnel.clone() {
                let outcome = cleanup_process_group(
                    runner,
                    tunnel.identity.as_ref(),
                    tunnel.spawned.pgid,
                    Some(tunnel.local_port),
                );
                tunnel_clean = outcome.clean();
                tunnel_port = Some(tunnel.local_port);
                outcomes.push(("tunnel".to_string(), outcome));
            }
            if let Some(farm) = record.resources.farm.clone() {
                // The lease invariant is about the forwarded port, not the
                // process group: an unresolvable group whose port probes
                // positively free still cannot expose the next lease, while a
                // foreign, shared or indeterminate port keeps the slot held.
                let forward_gone = tunnel_clean
                    || tunnel_port.is_some_and(|p| {
                        let output = runner.run(&metro::port_owner_spec(p));
                        metro::parse_port_owner(&output) == metro::PortOwners::Free
                    });
                // Releasing the lease while our forward may still be live would
                // let the next lease's device be exposed through the old run's
                // local port; the slot stays held until the port is proven free.
                let outcome = if !removal_evidence_persisted {
                    Outcome::Refused(
                        "app removal evidence could not be persisted; retaining the farm lease"
                            .to_string(),
                    )
                } else if forward_gone {
                    cleanup_farm(
                        runner,
                        &farm.ssh_host,
                        &farm.farm_path,
                        farm.slot,
                        &farm.holder,
                    )
                } else {
                    Outcome::Refused(
                        "the tunnel is neither proven removed nor its local port proven \
                         free; retaining the farm lease so the forwarded port cannot \
                         expose the next lease"
                            .to_string(),
                    )
                };
                outcomes.push(("farm_lease".to_string(), outcome));
            }
            release_usb_claim(
                &record,
                &mut outcomes,
                &["adb_reverse", "adb_server", "metro"],
            );
        }
    }

    if let Some(lease) = record.resources.lease.clone() {
        let unclean = unclean_legs(&outcomes);
        let outcome = if record.resources.can_release_build_ownership()
            && record.resources.can_release_borrowed_ios_stop()
            && unclean.is_empty()
        {
            if owner_gone {
                release_lease_outcome(crate::lease::release(&lease))
            } else {
                owner_refusal()
            }
        } else {
            retained_lease_outcome(&unclean, &record.run_id)
        };
        if outcome.clean() {
            record.resources.lease = None;
        }
        outcomes.push(("device_lease".to_string(), outcome));
    }

    if let Some(mut cache) = record
        .resources
        .deps_cache
        .clone()
        .filter(|r| r.reader || r.staging)
    {
        // An unknown owner keeps its markers.
        let outcome = if !owner_gone {
            owner_refusal()
        } else {
            let cleanup_identity =
                crate::runrecord::capture_pid_identity(runner, std::process::id() as i32);
            match crate::deps_cache::cleanup_run(
                runner,
                runs_root,
                run_id,
                cleanup_identity.as_ref(),
                &mut cache,
            ) {
                Ok(()) => {
                    record.resources.deps_cache = Some(cache);
                    Outcome::Removed
                }
                Err(reason) => Outcome::Unresolved(reason),
            }
        };
        outcomes.push(("deps_cache".into(), outcome));
    }
    if let Some(wt) = record.resources.pr_worktree.clone() {
        let expected = crate::worktree::pr_worktree_path(&RunRecord::run_dir(runs_root, run_id));
        let outcome = if owner_alive {
            owner_refusal()
        } else if !producers_quiescent(&outcomes) {
            Outcome::Unresolved("producer cleanup is unproven; PR worktree retained".into())
        } else if !record.resources.can_release_borrowed_ios_stop() {
            Outcome::Unresolved("simulator stop is incomplete; PR worktree retained".into())
        } else if wt.path != expected {
            Outcome::Refused(format!(
                "recorded worktree {} is not this run's; not removing it",
                wt.path.display()
            ))
        } else {
            crate::worktree::remove(runner, &wt.repo_root, &wt.path)
        };
        if outcome.clean() {
            record.resources.pr_worktree = None;
        }
        outcomes.push(("pr_worktree".to_string(), outcome));
    }

    if let Some(lock) = record.resources.build_lock.clone() {
        let outcome = if !record.resources.can_release_build_ownership() {
            Outcome::Unresolved("build process cleanup is unproven; build lock retained".into())
        } else if !owner_gone {
            owner_refusal()
        } else {
            release_recorded_lock(&lock, &record.run_id)
        };
        outcomes.push(("build_lock".to_string(), outcome));
    }
    // Cleanup ran the simulator legs first, so a crashed creation's unrecorded simulator is gone before the count is.
    if let Some(lock) = record.resources.pool_create_lock.clone() {
        let simulator_clean = outcomes
            .iter()
            .all(|(leg, outcome)| leg != "simulator" || outcome.clean());
        let outcome = if simulator_clean {
            release_recorded_lock(&lock, &record.run_id)
        } else {
            Outcome::Unresolved("simulator cleanup is unproven; pool creation lock retained".into())
        };
        outcomes.push(("pool_create_lock".to_string(), outcome));
    }

    finish_cleanup(
        runner,
        runs_root,
        run_id,
        remove_app,
        &mut record,
        outcomes,
        true,
    )
}

pub(crate) fn cleanup_build_slot(
    runner: &mut dyn Runner,
    record: &mut RunRecord,
) -> Option<Outcome> {
    let slot = record.resources.build_slot.as_ref()?;
    let absent = matches!(std::fs::symlink_metadata(&slot.lock.lock_dir), Err(error) if error.kind() == std::io::ErrorKind::NotFound);
    let foreign = crate::buildplan::read_holder(&slot.lock.lock_dir)
        .is_some_and(|held| held.holder != slot.lock.holder || held.run_id != record.run_id);
    let outcome = if absent || foreign {
        Outcome::Absent
    } else {
        let retired_metro = match slot.work {
            crate::runrecord::BuildSlotWork::Metro { pgid } if pgid >= 2 => {
                let mut cleanup_runner = crate::exec::CleanupRunner(runner);
                (metro::group_presence(&mut cleanup_runner, pgid) == metro::GroupPresence::Absent)
                    .then_some(pgid)
            }
            _ => None,
        };
        if record.resources.can_release_build_slot(retired_metro) {
            release_recorded_lock(&slot.lock, &record.run_id)
        } else {
            Outcome::Unresolved(
                "build process cleanup is unproven; native-build-slot retained".into(),
            )
        }
    };
    if outcome.clean() {
        record.resources.build_slot = None;
    }
    Some(outcome)
}

fn release_recorded_lock(lock: &crate::runrecord::BuildLockResource, run_id: &str) -> Outcome {
    let outcome = if lock
        .lock_dir
        .file_name()
        .is_some_and(|name| name == "native-build-slot")
    {
        crate::native_build_slot::release(lock, run_id)
    } else {
        crate::buildplan::release_lock(&lock.lock_dir, &lock.holder, run_id)
    };
    match outcome {
        crate::buildplan::ReleaseOutcome::Removed => Outcome::Removed,
        crate::buildplan::ReleaseOutcome::Absent => Outcome::Absent,
        // Foreign: this run never won the lock, or a later build adopted it after this run died (AdoptDead).
        crate::buildplan::ReleaseOutcome::Foreign(_) => Outcome::Absent,
        crate::buildplan::ReleaseOutcome::Refused(reason) => Outcome::Refused(reason),
        crate::buildplan::ReleaseOutcome::Unresolved(reason) => Outcome::Unresolved(reason),
    }
}

#[allow(clippy::too_many_arguments)]
fn finish_cleanup(
    runner: &mut dyn Runner,
    runs_root: &Path,
    run_id: &str,
    remove_app: Option<&str>,
    record: &mut RunRecord,
    outcomes: Vec<(String, Outcome)>,
    persist: bool,
) -> Receipt {
    use crate::failure::RecoveryReason;
    let runner_reason = record.resources.runner_cleanup_cause.or_else(|| {
        record
            .resources
            .runner_driver_cleanup
            .as_ref()
            .and_then(|e| {
                e.details
                    .drivers
                    .iter()
                    .filter_map(|d| d.reason)
                    .find(|r| {
                        matches!(
                            r,
                            RecoveryReason::IdentityMismatch
                                | RecoveryReason::IdentityUnknown
                                | RecoveryReason::CommandIneligible
                                | RecoveryReason::LeaseUnproven
                                | RecoveryReason::OwnerUnproven
                                | RecoveryReason::CoreUnproven
                        )
                    })
                    .or_else(|| e.details.drivers.iter().find_map(|d| d.reason))
            })
    });
    let independent_refusal = outcomes.iter().any(|(leg, outcome)| {
        matches!(outcome, Outcome::Refused(_))
            && (runner_reason.is_none()
                || !matches!(
                    leg.as_str(),
                    "runner_driver" | "runner_host" | "device_lease" | "simulator"
                ))
    });
    if runner_reason.is_none()
        && (record.resources.runner_driver_cleanup.is_some()
            || record.resources.runner_host.is_some())
        && outcomes
            .iter()
            .any(|(leg, o)| leg == "runner_host" && !o.clean())
    {
        mark_runner_reason(record, RecoveryReason::HostRemaining);
    }
    let all_clean = outcomes.iter().all(|(_, o)| o.clean());
    let any_refused = outcomes
        .iter()
        .any(|(_, o)| matches!(o, Outcome::Refused(_)));
    let result = if all_clean {
        ReceiptResult::Cleaned
    } else if independent_refusal
        || (any_refused && runner_reason == Some(RecoveryReason::HostCleanupFailed))
        || (any_refused && runner_reason.is_none())
        || runner_reason.is_some_and(|r| {
            matches!(
                r,
                RecoveryReason::IdentityMismatch
                    | RecoveryReason::IdentityUnknown
                    | RecoveryReason::CommandIneligible
                    | RecoveryReason::LeaseUnproven
                    | RecoveryReason::OwnerUnproven
                    | RecoveryReason::CoreUnproven
            )
        })
    {
        ReceiptResult::Refused
    } else {
        ReceiptResult::Failed
    };

    let at = timefmt::iso8601_utc(runner.now_epoch_ms());
    let prev_phase = record.phase;
    let save_result = if persist {
        let note: Vec<String> = outcomes
            .iter()
            .map(|(n, o)| format!("{n}={}", o.render()))
            .collect();
        record.push_history(at.clone(), &format!("cleanup: {}", note.join(" ")));
        if all_clean {
            record.phase = Phase::Cleaned;
        } else if remove_app.is_some() && record.phase == Phase::Cleaned {
            record.phase = Phase::Failed;
        }
        record.save(runs_root)
    } else {
        Ok(())
    };
    // A failed save cannot make a cleaned phase durable.
    let result = match (&save_result, result) {
        (Err(_), ReceiptResult::Cleaned) => {
            record.phase = prev_phase;
            ReceiptResult::Failed
        }
        (_, r) => r,
    };

    let mut receipt = Receipt::new("cleanup", run_id, result, record.phase.as_str(), at);
    receipt.scenario = Some(super::scenario_identity(&record));
    receipt.machine = record.machine.clone();
    receipt.candidate = Some(record.candidate.clone());
    receipt.device = Some(super::device_identity(&record));
    receipt.build = record.build.clone();
    receipt.build_lock = record.build_lock.clone();
    receipt.build_lock_waits = record.build_lock_waits.clone();
    receipt.core_cleanup = record.resources.core_cleanup.clone();
    receipt.fresh_install = record.resources.fresh_install.clone();
    receipt.lane = record.resources.lane.clone();
    for (name, outcome) in &outcomes {
        receipt.cleanup.insert(name.clone(), outcome.render());
    }
    if let (Some(_), Some(removal)) = (
        remove_app,
        record
            .resources
            .app_install
            .as_ref()
            .and_then(|i| i.removal.as_ref()),
    ) {
        receipt
            .outcomes
            .insert("app_removal_at".to_string(), removal.at.clone());
        receipt.outcomes.insert(
            "app_removal_outcome".to_string(),
            removal.outcome.to_string(),
        );
        receipt.outcomes.insert(
            "app_installed_sha256".to_string(),
            removal.installed_sha256.clone(),
        );
        receipt.outcomes.insert(
            "app_removal_uninstall".to_string(),
            removal.uninstall.to_string(),
        );
        receipt.outcomes.insert(
            "app_removal_pm_path".to_string(),
            removal.pm_path_after.to_string(),
        );
        receipt.outcomes.insert(
            "app_removal_package_list".to_string(),
            removal.package_list_after.to_string(),
        );
    }
    receipt.failure = match result {
        ReceiptResult::Refused => Some(Failure::new(
            "cleanup",
            FailureCode::OwnershipUnproven,
            format!(
                "not proven ours or unresolved: {}",
                outcomes
                    .iter()
                    .filter(|(_, o)| !o.clean())
                    .map(|(n, o)| format!("{n} ({})", o.render()))
                    .collect::<Vec<_>>()
                    .join(", ")
            ),
            "resolve the listed resources manually; qaren will not touch them",
        )),
        ReceiptResult::Failed => Some(Failure::new(
            "cleanup",
            FailureCode::CleanupIncomplete,
            format!(
                "some resources could not be resolved: {}",
                outcomes
                    .iter()
                    .filter(|(_, o)| matches!(o, Outcome::Unresolved(_)))
                    .map(|(n, o)| format!("{n} ({})", o.render()))
                    .collect::<Vec<_>>()
                    .join(", ")
            ),
            format!("re-run qaren cleanup {run_id} --json"),
        )),
        _ => None,
    };
    if record.resources.runner_cleanup_cause == Some(RecoveryReason::StorageFailed) {
        receipt.result = ReceiptResult::Failed;
        receipt.failure = Some(Failure::new(
            "cleanup",
            FailureCode::RunRecordUpdateFailed,
            "runner cleanup evidence could not be persisted; ownership was retained",
            "restore run record storage",
        ));
    }
    if let Err(save_failure) = save_result {
        if record.resources.runner_driver_cleanup.is_some()
            || !record.resources.runner_drivers.is_empty()
        {
            mark_runner_reason(record, RecoveryReason::StorageFailed);
            receipt.result = ReceiptResult::Failed;
        }
        receipt.outcomes.insert(
            "record_saved".to_string(),
            format!("failed: {}", save_failure.detail),
        );
        receipt.failure = Some(Failure::new(
            "cleanup",
            FailureCode::RunRecordUpdateFailed,
            format!(
                "cleanup outcomes were computed but the run record could not be persisted: {}",
                save_failure.detail
            ),
            format!("fix .qaren permissions, then re-run qaren cleanup {run_id} --json"),
        ));
    }
    receipt.next_action = match result {
        ReceiptResult::Cleaned => "nothing left; the run is fully cleaned".to_string(),
        _ => receipt
            .failure
            .as_ref()
            .map(|f| f.next_action.to_string())
            .unwrap_or_default(),
    };
    project_runner_recovery(&mut receipt, record);
    receipt.commands_executed = runner.commands_executed();
    super::attach_artifacts(&mut receipt, runs_root, &record);
    receipt
}

// The recorded serial must match the adapter that owns it: a loopback endpoint
// for farm runs, the exclusively claimed serial for USB runs. Anything else is
// not ours to address.
#[allow(clippy::too_many_arguments)]
fn push_reverse_outcome(
    runner: &mut dyn Runner,
    record: &RunRecord,
    outcomes: &mut Vec<(String, Outcome)>,
    reverse_port: u16,
    serial: String,
    adb: std::path::PathBuf,
    srv: &crate::runrecord::AdbServerResource,
    is_usb: bool,
) {
    let serial_legal = if is_usb {
        record
            .resources
            .usb_device
            .as_ref()
            .is_some_and(|usb| usb.serial == serial)
    } else {
        android::is_tunneled_serial(&serial)
    };
    let liveness = srv.identity.as_ref().map(|i| probe_pid_identity(runner, i));
    let outcome = if !serial_legal {
        Outcome::Refused(format!(
            "recorded serial {serial:?} does not match the run's device adapter; not addressing it"
        ))
    } else {
        match liveness {
            Some(PidLiveness::AliveMatching) => {
                let mut extra_ms = SLOW_DEVICE_EXTRA_MS;
                release_reverse(
                    runner,
                    &adb,
                    srv.server_port,
                    &serial,
                    reverse_port,
                    &mut extra_ms,
                )
            }
            // Reverse forwards live on the device keyed to the transport of
            // the run's own adb server; that server proven gone means the
            // transport closed and adbd dropped the mapping with it.
            Some(PidLiveness::Dead) | Some(PidLiveness::AliveForeign) => Outcome::Absent,
            Some(PidLiveness::Unknown) | None => Outcome::Unresolved(
                "the run's adb server liveness is unprovable; the reverse mapping cannot be resolved"
                    .to_string(),
            ),
        }
    };
    outcomes.push(("adb_reverse".to_string(), outcome));
}

// Every leg of a borrowed phone that can still address it: the claim waits for all of them.
pub(crate) const BORROWED_PHONE_LEGS: &[&str] = &[
    "recorder",
    "adb_reverse",
    "android_runner",
    "android_runner_packages",
    "metro",
    "core",
];

pub(crate) fn release_borrowed_phone_claim(
    record: &mut RunRecord,
    runs_root: &Path,
    outcomes: &mut Vec<(String, Outcome)>,
) {
    if record.resources.android_device.is_none() {
        return;
    }
    if !record.resources.can_release_build_ownership()
        || outcomes.iter().any(|(_, outcome)| !outcome.clean())
    {
        let reason = "resources that can still address the device are not proven gone; retaining the exclusive claim".into();
        let outcome = if outcomes
            .iter()
            .any(|(_, o)| matches!(o, Outcome::Refused(_)))
        {
            Outcome::Refused(reason)
        } else {
            Outcome::Unresolved(reason)
        };
        outcomes.push(("usb_device_claim".into(), outcome));
        return;
    }
    if !record.resources.android_cleanup_complete {
        record.resources.android_cleanup_complete = true;
        if let Err(failure) = record.save(runs_root) {
            record.resources.android_cleanup_complete = false;
            outcomes.push((
                "usb_device_claim".into(),
                Outcome::Unresolved(format!(
                    "device cleanup completion could not be persisted; claims retained: {}",
                    failure.detail
                )),
            ));
            return;
        }
    }
    release_usb_claim(record, outcomes, BORROWED_PHONE_LEGS);
}

// The exclusive device claim is released last, and only once every resource
// capable of addressing the device (for the private-server route: reverse
// mapping, adb server, and the build/metro process group that drives adb with
// this run's server socket and serial; for a borrowed phone: BORROWED_PHONE_LEGS)
// is proven removed or absent — releasing earlier could hand the phone to the
// next run while this run still reaches it.
// A foreign holder proves this run's claim never succeeded (persist-before-claim;
// Strict claims are never adopted), so it reads as absent.
pub(crate) fn release_usb_claim(
    record: &RunRecord,
    outcomes: &mut Vec<(String, Outcome)>,
    legs: &[&str],
) {
    let Some(usb) = record.resources.usb_device.clone() else {
        return;
    };
    let unclean: Vec<&Outcome> = outcomes
        .iter()
        .filter(|(name, o)| legs.contains(&name.as_str()) && !o.clean())
        .map(|(_, o)| o)
        .collect();
    let outcome = if !unclean.is_empty() {
        let reason = "resources that can still address the device are not proven gone; retaining the exclusive claim"
            .to_string();
        // A borrowed phone's claim refuses only with a refused leg, so a transient failure stays
        // unresolved like its lease; the private-server route keeps refusing.
        if record.resources.borrowed_android().is_some()
            && !unclean.iter().any(|o| matches!(o, Outcome::Refused(_)))
        {
            Outcome::Unresolved(reason)
        } else {
            Outcome::Refused(reason)
        }
    } else {
        match crate::buildplan::release_lock(&usb.lock_dir, &usb.holder, &record.run_id) {
            crate::buildplan::ReleaseOutcome::Removed => Outcome::Removed,
            crate::buildplan::ReleaseOutcome::Absent => Outcome::Absent,
            // Foreign proves this run's Strict claim never
            // succeeded; nothing of ours remains to release.
            crate::buildplan::ReleaseOutcome::Foreign(_) => Outcome::Absent,
            crate::buildplan::ReleaseOutcome::Refused(reason) => Outcome::Refused(reason),
            crate::buildplan::ReleaseOutcome::Unresolved(reason) => Outcome::Unresolved(reason),
        }
    };
    outcomes.push(("usb_device_claim".to_string(), outcome));
}

// Once a phone's runner is proven stopped, a passing, uncancelled run whose every leg so far is
// clean keeps the complete runner pair installed for the next run, saving that disposition before
// any claim or lease is released. Anything else uninstalls the two runner packages (QaReN's own,
// no user data) and proves them absent. Emulators keep them, as before.
pub(crate) fn release_runner_packages(
    runner: &mut dyn Runner,
    record: &mut RunRecord,
    runs_root: &Path,
    outcomes: &[(String, Outcome)],
    keep: bool,
) -> Option<(String, Outcome)> {
    let phone = record.resources.android_device.clone()?;
    // The runner leg passed the lease, serial and server checks moments ago and proved it stopped;
    // otherwise this leg takes that leg's kind, so only a refused ownership refuses.
    let runner_leg = outcomes
        .iter()
        .find(|(leg, _)| leg == "android_runner")
        .map(|(_, o)| o)?;
    if !matches!(runner_leg, Outcome::Removed | Outcome::Absent) {
        let reason = "the runner is not proven stopped; its apps are left installed".to_string();
        let outcome = if matches!(runner_leg, Outcome::Refused(_)) {
            Outcome::Refused(reason)
        } else {
            Outcome::Unresolved(reason)
        };
        return Some(("android_runner_packages".to_string(), outcome));
    }
    // Saved before the claim release, so a retry releases only what is left.
    if record.resources.android_runner_packages_kept {
        return Some(("android_runner_packages".to_string(), Outcome::Kept));
    }
    if let Err(reason) = record.require_android_cleanup_ownership() {
        return Some((
            "android_runner_packages".to_string(),
            Outcome::Refused(reason.into()),
        ));
    }
    let adb = record.resources.adb_path.clone()?;
    let mut cleanup_runner = crate::exec::CleanupRunner(runner);
    if keep
        && outcomes.iter().all(|(_, outcome)| outcome.clean())
        && runner_pair_installed(&mut cleanup_runner, &adb, phone.server_port, &phone.serial)
        && cleanup_runner.0.cancellation().is_none()
    {
        record.resources.android_runner_packages_kept = true;
        if record.save(runs_root).is_ok() {
            return Some(("android_runner_packages".to_string(), Outcome::Kept));
        }
        record.resources.android_runner_packages_kept = false;
    }
    let runner: &mut dyn Runner = &mut cleanup_runner;
    let mut removed = false;
    for package in android::RUNNER_PACKAGES {
        let uninstalled = runner.run(&android::uninstall_spec(
            &adb,
            phone.server_port,
            &phone.serial,
            package,
        ));
        removed |= uninstalled.ok() && uninstalled.stdout.contains("Success");
        // "Not installed" counts as absent: only the package list decides.
        let listed = runner.run(&android::pm_list_packages_spec(
            &adb,
            phone.server_port,
            &phone.serial,
            package,
        ));
        if !listed.ok() {
            return Some((
                "android_runner_packages".to_string(),
                Outcome::Unresolved(format!("pm list packages {package}: {}", listed.summary())),
            ));
        }
        if android::package_list_has_exact(&listed.stdout, package) {
            return Some((
                "android_runner_packages".to_string(),
                Outcome::Unresolved(format!(
                    "{package} is still installed after adb uninstall ({})",
                    uninstalled.summary()
                )),
            ));
        }
    }
    let outcome = if removed {
        Outcome::Removed
    } else {
        Outcome::Absent
    };
    Some(("android_runner_packages".to_string(), outcome))
}

// Both exact runner packages in one successful read (the filter matches the test package too);
// anything less is not a pair to keep.
fn runner_pair_installed(runner: &mut dyn Runner, adb: &Path, port: u16, serial: &str) -> bool {
    let [_, app] = android::RUNNER_PACKAGES;
    let listed = runner.run(&android::pm_list_packages_spec(adb, port, serial, app));
    listed.ok()
        && android::RUNNER_PACKAGES
            .iter()
            .all(|package| android::package_list_has_exact(&listed.stdout, package))
}

fn removal_confirmed(record: &RunRecord, confirmation: &str) -> Result<(), String> {
    if let Some(borrowed) = record.resources.borrowed_android() {
        let kind = if borrowed.physical {
            "device"
        } else {
            "emulator"
        };
        return Err(format!(
            "a borrowed {kind} keeps the app; uninstall it yourself"
        ));
    }
    let farm_route = record.scenario.platform == Platform::Android
        && record.resources.usb_device.is_none()
        && record.scenario.android_usb.is_none();
    let Some(farm) = record.resources.farm.as_ref().filter(|_| farm_route) else {
        return Err(
            "app removal is supported only for the leased Android emulator route; this run records no farm lease"
                .to_string(),
        );
    };
    let expected = format!(
        "{}/{}/{}",
        record.run_id, farm.remote_serial, record.candidate.app_id
    );
    if confirmation == expected {
        Ok(())
    } else {
        Err(format!(
            "confirmation {confirmation:?} does not name this run, its leased emulator serial and its app id as <run-id>/<remote-serial>/<app-id>; nothing was touched"
        ))
    }
}

fn probe_evidence(output: &CmdOutput) -> crate::redact::OutputText {
    let code = output
        .exit_code
        .map_or("none".to_string(), |c| c.to_string());
    crate::redact::OutputText::from_output(&format!(
        "exit={code} timed_out={} stdout={:?} stderr={:?}",
        output.timed_out, output.stdout, output.stderr
    ))
}

// A silent `pm path` exit 1 can mean absence; require an independent package-list read that also names kept data.
fn absence_proven(path: &CmdOutput, list: &CmdOutput, app_id: &str) -> Result<bool, String> {
    if path.timed_out || path.exit_code.is_none() {
        return Err(format!("pm path: {}", path.summary()));
    }
    if !list.ok() || !list.stderr.is_empty() {
        return Err(format!("pm list packages: {}", list.summary()));
    }
    if !path.stderr.is_empty() {
        return Err(format!("pm path: {}", path.summary()));
    }
    if !android::pm_path_packages(&path.stdout).is_empty()
        || android::package_list_has_exact(&list.stdout, app_id)
    {
        return Ok(false);
    }
    Ok(true)
}

fn identity_owned(
    runner: &mut dyn Runner,
    what: &str,
    identity: Option<&PidIdentity>,
) -> Result<(), Outcome> {
    match identity.map(|i| probe_pid_identity(runner, i)) {
        Some(PidLiveness::AliveMatching) => Ok(()),
        Some(PidLiveness::Dead) | Some(PidLiveness::AliveForeign) => Err(Outcome::Refused(
            format!("the run's {what} is no longer this run's process; the device path is not proven ours"),
        )),
        Some(PidLiveness::Unknown) => Err(Outcome::Unresolved(format!(
            "{what} liveness probe was inconclusive"
        ))),
        None => Err(Outcome::Refused(format!(
            "the run's {what} was recorded without a process identity"
        ))),
    }
}

// Re-prove ownership at the destructive boundary; preserve any prior removal evidence.
fn remove_app_install(
    runner: &mut dyn Runner,
    record: &RunRecord,
) -> (Outcome, Option<AppRemoval>) {
    let Some(install) = record.resources.app_install.as_ref() else {
        return (
            Outcome::Refused(
                "no successful installation is recorded for this run; a legacy record cannot prove which package it owns"
                    .to_string(),
            ),
            None,
        );
    };
    if let Some(removal) = &install.removal {
        return (
            if removal.outcome == "removed" || removal.outcome == "absent" {
                Outcome::Absent
            } else {
                Outcome::Refused(format!(
                    "a prior removal attempt remains {}; preserving its evidence without retrying removal",
                    removal.outcome
                ))
            },
            None,
        );
    }
    let (Some(farm), Some(tunnel), Some(server), Some(serial), Some(adb)) = (
        record.resources.farm.as_ref(),
        record.resources.tunnel.as_ref(),
        record.resources.adb_server.as_ref(),
        record.resources.adb_local_serial.as_ref(),
        record.resources.adb_path.as_ref(),
    ) else {
        return (
            Outcome::Refused(
                "the run record lacks the farm lease, tunnel, adb server, serial or adb path needed to prove ownership"
                    .to_string(),
            ),
            None,
        );
    };
    let app_id = record.candidate.app_id.as_str();
    let artifact_sha = install.artifact.sha256.to_ascii_lowercase();
    if install.app_id != app_id
        || install.serial != *serial
        || install.server_port != server.server_port
        || install.artifact.kind != crate::buildplan::ArtifactKind::Apk
        || artifact_sha.len() != 64
    {
        return (
            Outcome::Refused(
                "the recorded installation is bound to a different app id, serial, adb server or artifact than this run's resources"
                    .to_string(),
            ),
            None,
        );
    }
    if !record.farm_serial_consistent() {
        return (
            Outcome::Refused(format!(
                "recorded serial {serial:?} is not the tunnel endpoint of farm port {}",
                farm.adb_port
            )),
            None,
        );
    }

    let status = runner.run(&android::farm_status_spec(&farm.ssh_host, &farm.farm_path));
    if !status.ok() {
        return (
            Outcome::Unresolved(format!("farm status unreachable: {}", status.summary())),
            None,
        );
    }
    let Some(slot) = android::parse_slot_status(&status.stdout, farm.slot) else {
        return (
            Outcome::Unresolved(format!(
                "farm status has no parseable line for slot {}",
                farm.slot
            )),
            None,
        );
    };
    if !farm.matches_live(&slot) {
        return (
            Outcome::Refused(format!(
                "slot {} is live as lease={:?} avd={} serial={} adb_port={} state={}, not this run's {:?} {} {} {} device",
                farm.slot,
                android::lease_holder_token(&slot.lease),
                slot.avd,
                slot.serial,
                slot.adb_port,
                slot.state,
                farm.holder,
                farm.avd,
                farm.remote_serial,
                farm.adb_port
            )),
            None,
        );
    }
    if let Err(outcome) = identity_owned(runner, "tunnel", tunnel.identity.as_ref()) {
        return (outcome, None);
    }
    if let Err(outcome) = identity_owned(runner, "adb server", server.identity.as_ref()) {
        return (outcome, None);
    }
    let port = server.server_port;
    let state = runner.run(&android::adb_get_state_spec(adb, port, serial));
    if !state.ok() || state.stdout.trim() != "device" {
        return (
            Outcome::Unresolved(format!(
                "device state through the run's adb server: {}",
                state.summary()
            )),
            None,
        );
    }

    let path_before = runner.run(&android::pm_path_spec(adb, port, serial, app_id, 30));
    if path_before.timed_out || path_before.exit_code.is_none() {
        return (
            Outcome::Unresolved(format!("pm path: {}", path_before.summary())),
            None,
        );
    }
    let paths = android::pm_path_packages(&path_before.stdout);
    if !paths.is_empty() && (!path_before.ok() || !path_before.stderr.is_empty()) {
        return (
            Outcome::Unresolved(format!("pm path: {}", path_before.summary())),
            None,
        );
    }
    let apk_path = match paths.as_slice() {
        [] => {
            let list = runner.run(&android::pm_list_packages_with_kept_data_spec(
                adb, port, serial, app_id,
            ));
            return match absence_proven(&path_before, &list, app_id) {
                Ok(true) => (
                    Outcome::Absent,
                    Some(AppRemoval {
                        at: timefmt::iso8601_utc(runner.now_epoch_ms()),
                        outcome: crate::redact::OutputText::from_output("absent"),
                        installed_sha256: String::new(),
                        uninstall: crate::redact::OutputText::from_output("not issued: package absent before removal"),
                        pm_path_after: probe_evidence(&path_before),
                        package_list_after: probe_evidence(&list),
                    }),
                ),
                Ok(false) => (
                    Outcome::Refused(format!(
                        "Android still lists {app_id} without an APK, as it does while it keeps a removed app's data; with no APK to match to this run, nothing was uninstalled; to delete that data, start {remote} on {host} and run adb -s {remote} uninstall {app_id} there",
                        remote = farm.remote_serial,
                        host = farm.ssh_host,
                    )),
                    None,
                ),
                Err(reason) => (
                    Outcome::Unresolved(format!("installed state could not be read: {reason}")),
                    None,
                ),
            };
        }
        [path] if android::is_user_base_apk_path(path) => path.clone(),
        [path] => {
            return (
                Outcome::Refused(format!(
                    "installed path {path:?} is not a user base.apk under /data/app; not addressing it"
                )),
                None,
            )
        }
        many => {
            return (
                Outcome::Refused(format!(
                    "{} package paths reported; split or multiple APKs are outside the supported single-APK installation path",
                    many.len()
                )),
                None,
            )
        }
    };
    let hash_out = runner.run(&android::sha256sum_spec(adb, port, serial, &apk_path));
    if !hash_out.ok() {
        return (
            Outcome::Unresolved(format!(
                "installed APK hash could not be read: {}",
                hash_out.summary()
            )),
            None,
        );
    }
    let Some(installed_sha) = android::parse_sha256sum(&hash_out.stdout, &apk_path) else {
        return (
            Outcome::Unresolved(format!(
                "sha256sum output was unparseable: {}",
                hash_out.summary()
            )),
            None,
        );
    };
    if installed_sha != artifact_sha {
        return (
            Outcome::Refused(format!(
                "installed base.apk sha256 {installed_sha} does not match this run's installed artifact {artifact_sha}"
            )),
            None,
        );
    }

    let at = timefmt::iso8601_utc(runner.now_epoch_ms());
    let uninstall = runner.run(&android::uninstall_spec(adb, port, serial, app_id));
    let path_after = runner.run(&android::pm_path_spec(adb, port, serial, app_id, 30));
    let list_after = runner.run(&android::pm_list_packages_with_kept_data_spec(
        adb, port, serial, app_id,
    ));
    let reported_success = uninstall.ok() && uninstall.stdout.contains("Success");
    let outcome = match (
        reported_success,
        absence_proven(&path_after, &list_after, app_id),
    ) {
        (true, Ok(true)) => Outcome::Removed,
        (_, Ok(false)) => Outcome::Unresolved(
            "package or its kept data still present after uninstall".to_string(),
        ),
        (false, Ok(true)) => Outcome::Unresolved(format!(
            "uninstall did not report Success ({}) although the package now probes absent",
            uninstall.summary()
        )),
        (_, Err(reason)) => Outcome::Unresolved(format!("absence could not be proven: {reason}")),
    };
    let removal = AppRemoval {
        at,
        outcome: crate::redact::OutputText::from_output(&outcome.render()),
        installed_sha256: installed_sha,
        uninstall: probe_evidence(&uninstall),
        pm_path_after: probe_evidence(&path_after),
        package_list_after: probe_evidence(&list_after),
    };
    (outcome, Some(removal))
}

// Neither record carries exact host PID/birth ownership, so observation cannot authorize signals.
pub(crate) fn cleanup_scoped_runner_hosts(runner: &mut dyn Runner, udid: &str) -> Outcome {
    let mut cleanup_runner = crate::exec::CleanupRunner(runner);
    let runner: &mut dyn Runner = &mut cleanup_runner;
    match settled_runner_hosts(runner, udid, false, RunnerCleanupPolicy::GracefulOnly) {
        ios::RunnerHostPresence::Absent => Outcome::Absent,
        ios::RunnerHostPresence::Present => Outcome::Unresolved(
            "runner host present without exact process ownership; left untouched".into(),
        ),
        ios::RunnerHostPresence::Unknown => Outcome::Unresolved(
            "exact simulator runner host absence is unknown; left untouched".into(),
        ),
    }
}

fn settled_runner_hosts(
    runner: &mut dyn Runner,
    udid: &str,
    after_terminate: bool,
    policy: RunnerCleanupPolicy,
) -> ios::RunnerHostPresence {
    let mut presence = ios::RunnerHostPresence::Unknown;
    for attempt in 0..3 {
        presence = if policy == RunnerCleanupPolicy::ReapRecordedDriver {
            match ios::probe_runner_host_inventory(runner, udid) {
                Some(inventory) if inventory.foreign_runner => {
                    return ios::RunnerHostPresence::Unknown
                }
                Some(inventory) => inventory.presence(),
                None => return ios::RunnerHostPresence::Unknown,
            }
        } else {
            ios::probe_runner_hosts(runner, udid)
        };
        if presence == ios::RunnerHostPresence::Absent
            || (presence == ios::RunnerHostPresence::Present && !after_terminate)
        {
            return presence;
        }
        if attempt < 2 {
            runner.sleep(std::time::Duration::from_millis(200));
        }
    }
    presence
}

// A bundle id cannot prove whether XCTest is still initializing; only observe a leftover host.
#[cfg(test)]
fn cleanup_owned_runner_host(
    runner: &mut dyn Runner,
    host: &crate::runrecord::RunnerHostResource,
) -> Outcome {
    observe_owned_runner_host(runner, host).unwrap_or_else(cleanup_owned_runner_host_remains)
}

fn cleanup_owned_runner_host_remains() -> Outcome {
    Outcome::Unresolved("runner host remains; automation shutdown is unproven; left untouched".into())
}

// None: the recorded host is still listed after the settle polls.
fn observe_owned_runner_host(
    runner: &mut dyn Runner,
    host: &crate::runrecord::RunnerHostResource,
) -> Option<Outcome> {
    let mut cleanup_runner = crate::exec::CleanupRunner(runner);
    let runner: &mut dyn Runner = &mut cleanup_runner;
    match settled_runner_hosts(runner, &host.udid, false, RunnerCleanupPolicy::GracefulOnly) {
        ios::RunnerHostPresence::Absent => return Some(Outcome::Absent),
        ios::RunnerHostPresence::Unknown => {
            return Some(Outcome::Unresolved(
                "exact simulator runner host absence is unknown; left untouched".into(),
            ))
        }
        ios::RunnerHostPresence::Present => {}
    }
    match settled_runner_hosts(runner, &host.udid, true, RunnerCleanupPolicy::GracefulOnly) {
        ios::RunnerHostPresence::Absent => Some(Outcome::Absent),
        ios::RunnerHostPresence::Present => None,
        ios::RunnerHostPresence::Unknown => Some(Outcome::Unresolved(
            "runner host absence is unknown; left untouched".into(),
        )),
    }
}

// Who may terminate the fixed runner host bundles, always after the run's core and drivers are proven gone.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum HostAuthority {
    // `qaren cleanup <run>`: the run's qaren process is proven gone; any listed fixed bundle on its simulator.
    OwnerGone,
    // A later run's reclaim of a dead holder: as OwnerGone, but only the host the dead run recorded as its own.
    DeadHolderReclaim,
    // The run's own teardown: the saved owner is this process; only the host it recorded as its own.
    OwnTeardown,
}

fn runner_host_reap_proof(
    runner: &mut dyn Runner,
    record: &RunRecord,
    runs_root: &Path,
    authority: HostAuthority,
) -> Result<(), crate::failure::RecoveryReason> {
    use crate::failure::RecoveryReason;
    let Ok(saved) = RunRecord::load(runs_root, &record.run_id) else {
        return Err(RecoveryReason::LeaseUnproven);
    };
    let drivers_retired = |record: &RunRecord| {
        record.resources.runner_drivers.is_empty()
            && record
                .resources
                .runner_driver_cleanup
                .as_ref()
                .is_some_and(|e| {
                    !e.retired.is_empty()
                        && e.retired.len() == e.details.drivers.len()
                        && e.retired.iter().all(|retired| *retired)
                        && e.details.drivers.iter().all(|d| {
                            matches!(
                                d.result,
                                crate::runrecord::RunnerDriverResult::Absent
                                    | crate::runrecord::RunnerDriverResult::Removed
                                    | crate::runrecord::RunnerDriverResult::Reaped
                            )
                        })
                })
    };
    if !runner::device_lease_matches(record, &saved) {
        return Err(RecoveryReason::LeaseUnproven);
    }
    let Some(owner) = saved.prepare.as_ref() else {
        return Err(RecoveryReason::OwnerUnproven);
    };
    let owner_proven = match authority {
        HostAuthority::OwnerGone | HostAuthority::DeadHolderReclaim => matches!(
            probe_pid_identity(runner, owner),
            PidLiveness::Dead | PidLiveness::AliveForeign
        ),
        // The saved owner is this process, with the identity this teardown holds in memory.
        HostAuthority::OwnTeardown => {
            u32::try_from(owner.pid).is_ok_and(|pid| pid == std::process::id())
                && record.prepare.as_ref().is_some_and(|own| {
                    own.pid == owner.pid && own.started_at == owner.started_at
                })
        }
    };
    if !owner_proven {
        return Err(RecoveryReason::OwnerUnproven);
    }
    // No cleanup terminates a host while a runner driver the run could not record may still be driving XCTest.
    if record.resources.runner_driver_unproven || saved.resources.runner_driver_unproven {
        return Err(RecoveryReason::HostCleanupFailed);
    }
    // Automatic cleanup terminates only the host the run proved absent before its core started (callers
    // already check this; kept here as defence in depth).
    if authority != HostAuthority::OwnerGone && record.resources.runner_host.is_none() {
        return Err(RecoveryReason::HostCleanupFailed);
    }
    if !runner::core_quiescent(record) || !runner::core_quiescent(&saved) {
        return Err(RecoveryReason::CoreUnproven);
    }
    if !drivers_retired(record) || !drivers_retired(&saved) {
        return Err(RecoveryReason::HostCleanupFailed);
    }
    if record.resources.runner_host.as_ref().is_some_and(|host| {
        record
            .resources
            .ios_simulator
            .as_ref()
            .is_none_or(|sim| host.udid != sim.udid)
    }) {
        return Err(RecoveryReason::LeaseUnproven);
    }
    Ok(())
}

fn cleanup_explicit_runner_hosts(
    runner: &mut dyn Runner,
    record: &mut RunRecord,
    runs_root: &Path,
    udid: &str,
    authority: HostAuthority,
) -> Outcome {
    let Some(inventory) = ios::probe_runner_host_inventory(runner, udid) else {
        return Outcome::Refused("runner host inventory is unreadable; left untouched".into());
    };
    if inventory.foreign_runner {
        return Outcome::Refused(
            "runner host inventory includes a foreign runner candidate; left untouched".into(),
        );
    }
    if inventory.bundle_ids.is_empty() {
        return Outcome::Absent;
    }
    for (index, bundle) in inventory.bundle_ids.into_iter().enumerate() {
        if index > 0 {
            let Some(current) = ios::probe_runner_host_inventory(runner, udid) else {
                return Outcome::Refused(
                    "runner host inventory is unreadable; lease retained".into(),
                );
            };
            if current.foreign_runner {
                return Outcome::Refused(
                    "runner host inventory includes a foreign runner candidate; lease retained"
                        .into(),
                );
            }
            if !current.bundle_ids.contains(&bundle) {
                continue;
            }
        }
        if let Err(reason) = runner_host_reap_proof(runner, record, runs_root, authority) {
            mark_runner_reason(record, reason);
            return Outcome::Refused(
                "runner host cleanup authority is unproven; left untouched".into(),
            );
        }
        let output = runner.run(&ios::terminate_spec(udid, bundle));
        // The host left between the inventory and the terminate; the settle probes below prove it.
        let already_gone = !output.timed_out && output.stderr.contains("found nothing to terminate");
        if !already_gone && (!output.ok() || !output.stderr.is_empty()) {
            return Outcome::Unresolved(
                "runner host termination did not complete; lease retained".into(),
            );
        }
    }
    let presence =
        settled_runner_hosts(runner, udid, true, RunnerCleanupPolicy::ReapRecordedDriver);
    if let Err(reason) = runner_host_reap_proof(runner, record, runs_root, authority) {
        mark_runner_reason(record, reason);
        return Outcome::Refused("runner host cleanup authority changed; lease retained".into());
    }
    match presence {
        ios::RunnerHostPresence::Absent => Outcome::Removed,
        ios::RunnerHostPresence::Present => {
            Outcome::Unresolved("runner host remains after termination; lease retained".into())
        }
        ios::RunnerHostPresence::Unknown => Outcome::Refused(
            "runner host inventory is unreadable or includes a foreign runner candidate after termination; lease retained".into(),
        ),
    }
}

pub(crate) fn cleanup_runner_drivers(
    runner: &mut dyn Runner,
    record: &mut RunRecord,
    runs_root: &Path,
) -> Option<Outcome> {
    cleanup_runner_drivers_with_policy(runner, record, runs_root, RunnerCleanupPolicy::GracefulOnly)
}

fn cleanup_runner_drivers_with_policy(
    runner: &mut dyn Runner,
    record: &mut RunRecord,
    runs_root: &Path,
    policy: RunnerCleanupPolicy,
) -> Option<Outcome> {
    use crate::runrecord::{RunnerDriverCleanup, RunnerDriverResult};
    if record.resources.runner_drivers.is_empty() {
        return None;
    }
    let mut outcomes = Vec::new();
    let mut kept = Vec::new();
    let mut details = Vec::new();
    let mut retired = Vec::new();
    for driver in record.resources.runner_drivers.clone() {
        let detail = match policy {
            RunnerCleanupPolicy::GracefulOnly => {
                runner::graceful(runner, Some(&driver.identity), driver.pgid)
            }
            RunnerCleanupPolicy::ReapRecordedDriver => {
                runner::reap(runner, record, runs_root, &driver)
            }
        };
        let outcome = runner::outcome(&detail);
        retired.push(outcome.clean());
        if !outcome.clean() {
            kept.push(driver);
        }
        outcomes.push(outcome);
        details.push(detail);
    }
    let mut prior_retired = vec![false; details.len()];
    if let Some(previous) = record.resources.runner_driver_cleanup.as_ref().filter(|p| {
        p.retired.len() == p.details.drivers.len()
            && p.retired.iter().filter(|retired| !**retired).count() == details.len()
    }) {
        prior_retired = previous.retired.clone();
        let mut pending = details.into_iter().zip(retired);
        let merged: Vec<_> = previous
            .details
            .drivers
            .iter()
            .zip(&previous.retired)
            .map(|(old, retired)| {
                if *retired {
                    return (old.clone(), true);
                }
                let (mut detail, retired) = pending.next().unwrap();
                detail.identity_matched = (old.signals.is_empty() || old.identity_matched)
                    && (detail.signals.is_empty() || detail.identity_matched);
                if runner::outcome(&detail).clean()
                    && old.signals.iter().any(|s| {
                        matches!(
                            s,
                            crate::runrecord::RunnerSignal::Term
                                | crate::runrecord::RunnerSignal::Kill
                        )
                    })
                {
                    detail.result = RunnerDriverResult::Reaped;
                }
                let mut signals = old.signals.clone();
                signals.extend(detail.signals);
                detail.signals = signals;
                (detail, retired)
            })
            .collect();
        (details, retired) = merged.into_iter().unzip();
    }
    record.resources.runner_host_absent = false;
    let previous_drivers = std::mem::replace(&mut record.resources.runner_drivers, kept);
    let aggregate = aggregate_driver_details(details);
    record.resources.runner_driver_cleanup = Some(RunnerDriverCleanup {
        details: aggregate,
        retired,
    });
    if record.save(runs_root).is_err() {
        record.resources.runner_drivers = previous_drivers;
        let evidence = record.resources.runner_driver_cleanup.as_mut().unwrap();
        evidence.retired = prior_retired;
        mark_runner_reason(record, crate::failure::RecoveryReason::StorageFailed);
        return Some(Outcome::Unresolved(
            "runner driver retirement could not be persisted".into(),
        ));
    }
    Some(
        outcomes
            .into_iter()
            .find(|o| !o.clean())
            .unwrap_or_else(|| {
                if record
                    .resources
                    .runner_driver_cleanup
                    .as_ref()
                    .unwrap()
                    .details
                    .result
                    == RunnerDriverResult::Absent
                {
                    Outcome::Absent
                } else {
                    Outcome::Removed
                }
            }),
    )
}

fn aggregate_driver_details(
    drivers: Vec<crate::runrecord::RunnerDriverDetail>,
) -> crate::runrecord::RunnerDriverDetails {
    use crate::runrecord::RunnerDriverResult::*;
    let result = if drivers.iter().any(|d| d.result == Refused) {
        Refused
    } else if drivers.iter().any(|d| d.result == Unresolved) {
        Unresolved
    } else if drivers.iter().any(|d| d.result == Reaped) {
        Reaped
    } else if drivers.iter().any(|d| d.result == Removed) {
        Removed
    } else {
        Absent
    };
    let signals = drivers
        .iter()
        .flat_map(|d| d.signals.iter().copied())
        .collect();
    let identity_matched = drivers
        .iter()
        .filter(|d| !d.signals.is_empty())
        .all(|d| d.identity_matched);
    crate::runrecord::RunnerDriverDetails {
        result,
        signals,
        identity_matched,
        drivers,
    }
}

fn mark_runner_reason(record: &mut RunRecord, reason: crate::failure::RecoveryReason) {
    record.resources.runner_cleanup_cause = Some(reason);
}

pub(crate) fn project_runner_recovery(receipt: &mut Receipt, record: &RunRecord) {
    use crate::failure::{Recovery, RecoveryReason};
    if let Some(evidence) = &record.resources.runner_driver_cleanup {
        receipt.cleanup_details = Some(crate::receipt::CleanupDetails {
            runner_driver: evidence.details.clone(),
        });
    }
    let reason = record.resources.runner_cleanup_cause.or_else(|| {
        record
            .resources
            .runner_driver_cleanup
            .as_ref()
            .and_then(|e| {
                e.details
                    .drivers
                    .iter()
                    .filter_map(|d| d.reason)
                    .min_by_key(|reason| match reason {
                        RecoveryReason::StorageFailed => 0,
                        RecoveryReason::IdentityMismatch
                        | RecoveryReason::IdentityUnknown
                        | RecoveryReason::CommandIneligible
                        | RecoveryReason::LeaseUnproven
                        | RecoveryReason::OwnerUnproven
                        | RecoveryReason::CoreUnproven => 1,
                        _ => 2,
                    })
            })
    });
    let Some(reason) = reason else {
        return;
    };
    let Some(failure) = &mut receipt.failure else {
        return;
    };
    let destroys_state = record.resources.ios_simulator.is_some()
        && (!record.resources.device_borrowed || !record.resources.can_release_borrowed_ios_stop());
    let recovery = Recovery::ios_runner(
        reason,
        &record.run_id,
        destroys_state,
        false,
        record.resources.device_borrowed,
    );
    failure.next_action = crate::redact::OutputText::from_output(&crate::run::cleanup_first(
        &recovery.runner_next_action(&record.run_id),
        failure,
    ));
    *failure = failure.clone().with_recovery(recovery.clone());
    receipt.recovery = Some(recovery);
    receipt.next_action = failure.next_action.to_string();
}

pub(crate) fn cleanup_ios_automation_group(
    runner: &mut dyn Runner,
    identity: Option<&PidIdentity>,
    pgid: i32,
) -> Outcome {
    runner::outcome(&runner::graceful(runner, identity, pgid))
}

// The run's own teardown. `terminate_own`: it may terminate the host it recorded as its own once its core and
// drivers are gone (a held run passes false and only observes).
pub(crate) fn cleanup_runner_host(
    runner: &mut dyn Runner,
    record: &mut RunRecord,
    runs_root: &Path,
    terminate_own: bool,
) -> Option<Outcome> {
    let authority = if terminate_own {
        HostAuthority::OwnTeardown
    } else {
        HostAuthority::OwnerGone
    };
    cleanup_runner_host_with_policy(
        runner,
        record,
        runs_root,
        RunnerCleanupPolicy::GracefulOnly,
        authority,
    )
}

fn cleanup_runner_host_with_policy(
    runner: &mut dyn Runner,
    record: &mut RunRecord,
    runs_root: &Path,
    policy: RunnerCleanupPolicy,
    authority: HostAuthority,
) -> Option<Outcome> {
    let mut cleanup_runner = crate::exec::CleanupRunner(runner);
    let runner: &mut dyn Runner = &mut cleanup_runner;
    let udid = record.resources.ios_simulator.as_ref()?.udid.clone();
    if record.resources.core.is_none()
        && record.resources.core_cleanup.is_none()
        && record.resources.runner_host.is_none()
        && record.resources.runner_driver_cleanup.is_none()
        && record.resources.runner_drivers.is_empty()
    {
        return None;
    }
    let completed = record.resources.runner_host_absent
        && record.resources.runner_drivers.is_empty()
        && runner::core_quiescent(record)
        && record
            .resources
            .runner_driver_cleanup
            .as_ref()
            .is_none_or(|e| {
                e.retired.len() == e.details.drivers.len()
                    && e.retired.iter().all(|retired| *retired)
            });
    let Some(lease) = record.resources.lease.as_ref() else {
        return if completed {
            None
        } else {
            if policy == RunnerCleanupPolicy::ReapRecordedDriver {
                mark_runner_reason(record, crate::failure::RecoveryReason::LeaseUnproven);
            }
            Some(Outcome::Refused(
                "runner host lease proof is missing; left untouched".into(),
            ))
        };
    };
    let held = crate::buildplan::read_holder(&lease.lock_dir)
        .is_some_and(|h| h.holder == lease.holder && h.run_id == record.run_id);
    if !held {
        return if completed {
            None
        } else {
            if policy == RunnerCleanupPolicy::ReapRecordedDriver {
                mark_runner_reason(record, crate::failure::RecoveryReason::LeaseUnproven);
            }
            Some(Outcome::Refused(
                "runner host lease proof does not match; left untouched".into(),
            ))
        };
    }
    if record.resources.core.is_some()
        || record
            .resources
            .core_cleanup
            .as_ref()
            .is_some_and(|evidence| {
                !matches!(
                    evidence.outcome,
                    crate::runrecord::GroupCleanupResult::Removed
                        | crate::runrecord::GroupCleanupResult::Absent
                )
            })
    {
        return Some(Outcome::Refused(
            "core quiescence is unproven; runner host left untouched".into(),
        ));
    }
    if !record.resources.runner_drivers.is_empty() {
        return Some(Outcome::Refused(
            "runner driver quiescence is unproven; runner host left untouched".into(),
        ));
    }
    let recorded = record
        .resources
        .runner_host
        .clone()
        .filter(|host| host.udid == udid);
    let outcome = match (policy, recorded) {
        // A reclaim never terminates a host the dead run did not prove absent before its core started.
        (RunnerCleanupPolicy::ReapRecordedDriver, None)
            if authority == HostAuthority::DeadHolderReclaim =>
        {
            cleanup_scoped_runner_hosts(runner, &udid)
        }
        (RunnerCleanupPolicy::ReapRecordedDriver, _) => {
            cleanup_explicit_runner_hosts(runner, record, runs_root, &udid, authority)
        }
        (RunnerCleanupPolicy::GracefulOnly, Some(host)) => {
            match observe_owned_runner_host(runner, &host) {
                Some(outcome) => outcome,
                // The run's own host outlived its retired driver: terminate it on the explicit cleanup's proofs.
                None if authority == HostAuthority::OwnTeardown => {
                    match runner_host_reap_proof(runner, record, runs_root, authority) {
                        Ok(()) => cleanup_explicit_runner_hosts(
                            runner, record, runs_root, &udid, authority,
                        ),
                        Err(_) => {
                            // Beside an unproven driver no cleanup may terminate it: name the step that is left.
                            if record.resources.runner_driver_unproven {
                                mark_runner_reason(
                                    record,
                                    crate::failure::RecoveryReason::HostCleanupFailed,
                                );
                            }
                            cleanup_owned_runner_host_remains()
                        }
                    }
                }
                None => cleanup_owned_runner_host_remains(),
            }
        }
        (RunnerCleanupPolicy::GracefulOnly, None) => cleanup_scoped_runner_hosts(runner, &udid),
    };
    record.resources.runner_host_absent = outcome.clean();
    if outcome.clean() && record.save(runs_root).is_err() {
        record.resources.runner_host_absent = false;
        mark_runner_reason(record, crate::failure::RecoveryReason::StorageFailed);
        return Some(Outcome::Unresolved(
            "runner host absence could not be persisted".into(),
        ));
    }
    Some(outcome)
}

// Borrowed-device teardown keeps the adb server, installed app and device.
pub(crate) fn release_borrowed_android(
    runner: &mut dyn Runner,
    record: &RunRecord,
) -> Vec<(String, Outcome)> {
    let mut cleanup_runner = crate::exec::CleanupRunner(runner);
    let runner: &mut dyn Runner = &mut cleanup_runner;
    let Some(emulator) = record.resources.borrowed_android() else {
        return Vec::new();
    };
    if record.borrowed_android_cleanup_complete() {
        return Vec::new();
    }
    let mut legs: Vec<&str> = Vec::new();
    if record.resources.adb_reverse_port.is_some() {
        legs.push("adb_reverse");
    }
    // Only a walk starts a runner. Walking is saved before the core spawns, so a run killed
    // while spawning it is probed too.
    if record.phase == Phase::Walking
        || record.resources.core.is_some()
        || record.resources.core_cleanup.is_some()
        || record.resources.android_runner_removal
    {
        legs.push("android_runner");
    }
    if legs.is_empty() {
        return Vec::new();
    }
    let every = |outcome: Outcome| {
        legs.iter()
            .map(|leg| (leg.to_string(), outcome.clone()))
            .collect::<Vec<_>>()
    };
    if let Err(reason) = record.require_android_cleanup_ownership() {
        return every(Outcome::Refused(reason.into()));
    }
    let (Some(adb), Some(serial)) = (
        record.resources.adb_path.clone(),
        record.resources.adb_local_serial.clone(),
    ) else {
        return every(Outcome::Unresolved(
            "the run's adb path or serial is not recorded; remove its reverse and runner manually"
                .into(),
        ));
    };
    if serial != emulator.serial {
        let kind = if emulator.physical {
            "device"
        } else {
            "emulator"
        };
        return every(Outcome::Refused(format!(
            "recorded serial {serial:?} is not the borrowed {kind} {:?}; not addressing it",
            emulator.serial
        )));
    }
    let port = emulator.server_port;
    if let Err(reason) = android::borrowed_server_compatible(runner, &adb, port) {
        return every(Outcome::Unresolved(reason));
    }
    // One allowance for the whole release bounds how long a slow device can hold it.
    let mut extra_ms = SLOW_DEVICE_EXTRA_MS;
    legs.iter()
        .map(|leg| {
            let outcome = match *leg {
                "adb_reverse" => {
                    let reverse_port = record.resources.adb_reverse_port.expect("leg recorded");
                    release_reverse(runner, &adb, port, &serial, reverse_port, &mut extra_ms)
                }
                _ => release_android_runner(runner, record, &adb, port, &serial, &mut extra_ms),
            };
            (leg.to_string(), outcome)
        })
        .collect()
}

// The guard goes up before the Metro mapping's removal and comes down only once the device answered
// that removal, since until then an app can still open the port. An unanswered removal leaves the
// guard up; the next cleanup starts over and removes both.
fn release_reverse(
    runner: &mut dyn Runner,
    adb: &Path,
    port: u16,
    serial: &str,
    reverse_port: u16,
    extra_ms: &mut u64,
) -> Outcome {
    let mut step = |spec: CmdSpec| {
        let (output, ladder) = run_slow_aware(
            runner,
            adb,
            port,
            serial,
            &|scale| scaled(spec.clone(), scale),
            extra_ms,
        );
        let failure = step_failure(&output, &ladder);
        (output, failure)
    };
    let (guarded, failure) = step(android::adb_reverse_guard_spec(
        adb,
        port,
        serial,
        reverse_port,
    ));
    if !guarded.ok() {
        return Outcome::Unresolved(format!(
            "adb reverse tcp:{reverse_port} is left in place: its guard, which keeps the adb server running during the removal, could not be added: {failure}"
        ));
    }
    let (removed, failure) = step(android::adb_reverse_remove_spec(
        adb,
        port,
        serial,
        reverse_port,
    ));
    let absent = listener_not_found(&removed);
    if !removed.ok() && !absent {
        return Outcome::Unresolved(format!(
            "adb reverse --remove tcp:{reverse_port}: {failure}"
        ));
    }
    let (unguarded, failure) = step(android::adb_reverse_guard_remove_spec(
        adb,
        port,
        serial,
        reverse_port,
    ));
    if !unguarded.ok() && !listener_not_found(&unguarded) {
        return Outcome::Unresolved(format!(
            "adb reverse tcp:{reverse_port} is gone but its guard is not: {failure}"
        ));
    }
    if absent {
        return Outcome::Absent;
    }
    // A reported removal counts only once the device no longer lists the mapping.
    let (listed, failure) = step(android::adb_reverse_list_spec(adb, port, serial));
    if !listed.ok() {
        Outcome::Unresolved(format!("adb reverse --list: {failure}"))
    } else if android::reverse_listed(&listed.stdout, reverse_port) {
        Outcome::Unresolved(format!(
            "adb reported tcp:{reverse_port} and its guard removed but the device still lists one of them"
        ))
    } else {
        Outcome::Removed
    }
}

// adb's own "listener 'tcp:<port>' not found": the mapping is positively absent. A missing *device*
// error, or an answer cut by the timeout, is not proof of absence.
fn listener_not_found(output: &CmdOutput) -> bool {
    !output.timed_out
        && (output.stdout.contains("listener") || output.stderr.contains("listener"))
        && (output.stdout.contains("not found") || output.stderr.contains("not found"))
}

// The checks of the core's runner reaper, ported so cleanup needs no Node runtime.
fn release_android_runner(
    runner: &mut dyn Runner,
    record: &RunRecord,
    adb: &Path,
    port: u16,
    serial: &str,
    extra_ms: &mut u64,
) -> Outcome {
    let core_quiescent = record.resources.core.is_none()
        && record
            .resources
            .core_cleanup
            .as_ref()
            .is_none_or(|evidence| {
                matches!(
                    evidence.outcome,
                    GroupCleanupResult::Removed | GroupCleanupResult::Absent
                )
            });
    if !core_quiescent {
        return Outcome::Refused("core quiescence is unproven; runner left untouched".into());
    }
    if !record.resources.runner_drivers.is_empty() {
        return Outcome::Refused(
            "runner driver quiescence is unproven; runner left untouched".into(),
        );
    }
    let api_level = record
        .resources
        .borrowed_android()
        .map_or(0, |target| target.api_level);
    let found = match read_runner(runner, adb, port, serial, api_level, extra_ms) {
        Ok(state) => state,
        Err(reason) => return Outcome::Unresolved(reason),
    };
    if found.absent() {
        return Outcome::Absent;
    }
    for host_port in found.forwards {
        runner.run(&android::forward_remove_spec(adb, port, serial, host_port));
    }
    // One attempt each: the read-back below is the proof, and it keeps the slow-device allowance.
    for package in android::RUNNER_PACKAGES {
        runner.run(&android::force_stop_spec(adb, port, serial, package));
    }
    match read_runner(runner, adb, port, serial, api_level, extra_ms) {
        Ok(after) if after.absent() => Outcome::Removed,
        Ok(after) => Outcome::Unresolved(format!(
            "the runner remains after force-stop (forward {}, instrumentation {})",
            if after.forward_remains {
                "listed"
            } else {
                "gone"
            },
            if after.instrumenting {
                "running"
            } else {
                "gone"
            }
        )),
        Err(reason) => Outcome::Unresolved(reason),
    }
}

struct RunnerState {
    forwards: Vec<u16>,
    forward_remains: bool,
    instrumenting: bool,
}

impl RunnerState {
    fn absent(&self) -> bool {
        !self.forward_remains && !self.instrumenting
    }
}

// Only successful reads count; a failed probe never reads as absence.
fn read_runner(
    runner: &mut dyn Runner,
    adb: &Path,
    port: u16,
    serial: &str,
    api_level: u32,
    extra_ms: &mut u64,
) -> Result<RunnerState, String> {
    let (forwards, ladder) = run_slow_aware(
        runner,
        adb,
        port,
        serial,
        &|scale| scaled(android::forward_list_spec(adb, port), scale),
        extra_ms,
    );
    if !forwards.ok() {
        return Err(format!(
            "adb forward --list: {}",
            step_failure(&forwards, &ladder)
        ));
    }
    let (processes, ladder) = run_slow_aware(
        runner,
        adb,
        port,
        serial,
        &|scale| android::runner_processes_spec(adb, port, serial, scale, api_level),
        extra_ms,
    );
    if !processes.ok() {
        return Err(format!(
            "dumpsys activity processes: {}",
            step_failure(&processes, &ladder)
        ));
    }
    let Some(instrumenting) = android::runner_in_processes(&processes.stdout) else {
        return Err(format!(
            "dumpsys activity processes: {}",
            after_ladder("unrecognised output".to_string(), &ladder)
        ));
    };
    Ok(RunnerState {
        forwards: android::runner_forwards(&forwards.stdout, serial),
        forward_remains: android::runner_forward_remains(&forwards.stdout, serial),
        instrumenting,
    })
}

// Probes and retries one Android cleanup may spend on a slow device, across all its steps.
const SLOW_DEVICE_EXTRA_MS: u64 = 240_000;
const SLOW_DEVICE_ATTEMPTS: usize = 3;

struct StepAttempt {
    budget_s: u64,
    duration_ms: u64,
    // adb answered with only dumpsys's own timeout banner.
    service_timeout: bool,
}

enum Liveness {
    Answered(u64),
    TimedOut(u64),
    Failed { summary: String, duration_ms: u64 },
}

#[derive(Default)]
struct Ladder {
    attempts: Vec<StepAttempt>,
    liveness: Vec<Liveness>,
    // The cleanup's slow-device allowance still unspent when this step ended.
    allowance_left_ms: u64,
}

// The spec's own budget times `scale`.
fn scaled(mut spec: CmdSpec, scale: u64) -> CmdSpec {
    spec.timeout_seconds *= scale;
    spec
}

// Runs one attempt; dumpsys's timeout banner is a timeout, never a readable answer.
fn run_attempt(runner: &mut dyn Runner, spec: &CmdSpec, ladder: &mut Ladder) -> CmdOutput {
    let mut output = runner.run(spec);
    let service_timeout = !output.timed_out
        && (android::dump_timed_out(&output.stdout) || android::dump_timed_out(&output.stderr));
    output.timed_out |= service_timeout;
    ladder.attempts.push(StepAttempt {
        budget_s: spec.timeout_seconds,
        duration_ms: output.duration_ms,
        service_timeout,
    });
    output
}

// A timed-out cleanup command is retried with twice, then three times its budget (`spec(2)`,
// `spec(3)`), only while the device still answers `adb shell true` and the remaining extra time
// covers both the probe and the retry. A stalled device stops at once. A non-timeout failure is
// never retried.
fn run_slow_aware(
    runner: &mut dyn Runner,
    adb: &Path,
    port: u16,
    serial: &str,
    spec: &dyn Fn(u64) -> CmdSpec,
    extra_ms: &mut u64,
) -> (CmdOutput, Ladder) {
    let mut ladder = Ladder::default();
    let mut output = run_attempt(runner, &spec(1), &mut ladder);
    let probe = android::shell_true_spec(adb, port, serial);
    while output.timed_out && ladder.attempts.len() < SLOW_DEVICE_ATTEMPTS {
        let retry = spec(ladder.attempts.len() as u64 + 1);
        if (probe.timeout_seconds + retry.timeout_seconds) * 1000 > *extra_ms {
            break;
        }
        let answer = runner.run(&probe);
        *extra_ms = extra_ms.saturating_sub(answer.duration_ms);
        if !answer.ok() {
            ladder.liveness.push(if answer.timed_out {
                Liveness::TimedOut(answer.duration_ms)
            } else {
                Liveness::Failed {
                    summary: answer.summary(),
                    duration_ms: answer.duration_ms,
                }
            });
            break;
        }
        ladder.liveness.push(Liveness::Answered(answer.duration_ms));
        output = run_attempt(runner, &retry, &mut ladder);
        *extra_ms = extra_ms.saturating_sub(output.duration_ms);
    }
    ladder.allowance_left_ms = *extra_ms;
    (output, ladder)
}

fn allowance_used(ladder: &Ladder) -> String {
    format!(
        "; slow-device allowance used: {} of {SLOW_DEVICE_EXTRA_MS} ms",
        SLOW_DEVICE_EXTRA_MS.saturating_sub(ladder.allowance_left_ms)
    )
}

// Every attempt's budget and time, then the liveness answers between them.
fn ladder_history(ladder: &Ladder) -> String {
    let n = ladder.attempts.len();
    let tries = ladder
        .attempts
        .iter()
        .map(|a| {
            let banner = if a.service_timeout {
                ", service dump timed out"
            } else {
                ""
            };
            format!("{} s: {} ms{banner}", a.budget_s, a.duration_ms)
        })
        .collect::<Vec<_>>()
        .join("; ");
    let mut text = format!("{n} attempt{} ({tries})", if n == 1 { "" } else { "s" });
    let answers = answered_ms(ladder);
    if !answers.is_empty() {
        text.push_str(&format!(
            "; the device answered adb shell true in {} between attempts",
            answers.join(" and ")
        ));
    }
    text
}

fn answered_ms(ladder: &Ladder) -> Vec<String> {
    ladder
        .liveness
        .iter()
        .filter_map(|l| match l {
            Liveness::Answered(ms) => Some(format!("{ms} ms")),
            _ => None,
        })
        .collect()
}

// A reason the last attempt gave, keeping the attempts before it when the ladder ran.
fn after_ladder(reason: String, ladder: &Ladder) -> String {
    if ladder.attempts.len() == 1 {
        return reason;
    }
    format!(
        "{reason} on the last of {}{}",
        ladder_history(ladder),
        allowance_used(ladder)
    )
}

// Today's failure text; a timeout names every attempt, the liveness answers and what they mean.
fn step_failure(output: &CmdOutput, ladder: &Ladder) -> String {
    if !output.timed_out {
        return after_ladder(output.summary(), ladder);
    }
    let n = ladder.attempts.len();
    let mut text = format!("timed out after {}", ladder_history(ladder));
    let answers = answered_ms(ladder);
    match ladder.liveness.last() {
        Some(Liveness::TimedOut(ms)) => text.push_str(&format!(
            "; adb shell true timed out after {ms} ms, so the device is unresponsive"
        )),
        Some(Liveness::Failed {
            summary,
            duration_ms,
        }) => text.push_str(&format!(
            "; adb shell true failed ({summary}) after {duration_ms} ms, so the device is unresponsive"
        )),
        _ => {
            if !answers.is_empty() {
                text.push_str(", so it is slow, not gone");
            }
            if n < SLOW_DEVICE_ATTEMPTS {
                text.push_str(&format!(
                    "; no {}retry: this cleanup's {} s for slow-device retries is spent",
                    if n == 1 { "" } else { "further " },
                    SLOW_DEVICE_EXTRA_MS / 1000
                ));
            }
            if !answers.is_empty() {
                let last = ladder.attempts.last().map_or(0, |a| a.budget_s);
                text.push_str(&format!("; recommended budget for the next run: {last} s"));
            }
        }
    }
    text.push_str(&allowance_used(ladder));
    text
}

pub(crate) fn producers_quiescent(outcomes: &[(String, Outcome)]) -> bool {
    outcomes
        .iter()
        .filter(|(name, _)| {
            matches!(
                name.as_str(),
                "build_process"
                    | "build_slot"
                    | "core"
                    | "metro"
                    | "recorder"
                    | "runner_driver"
                    | "runner_host"
                    | "android_runner"
            )
        })
        .all(|(_, outcome)| matches!(outcome, Outcome::Removed | Outcome::Absent))
}

pub(crate) fn unclean_legs(outcomes: &[(String, Outcome)]) -> Vec<String> {
    outcomes
        .iter()
        .filter(|(_, o)| !o.clean())
        .map(|(name, _)| name.clone())
        .collect()
}

pub(crate) fn retained_lease_outcome(unclean: &[String], run_id: &str) -> Outcome {
    Outcome::Unresolved(format!(
        "retained: {} not proven gone; qaren cleanup {run_id} retries the release once they are accounted for",
        unclean.join(", ")
    ))
}

// A foreign holder proves this run's Strict claim never succeeded, so there is nothing of ours to release.
pub(crate) fn release_lease_outcome(outcome: crate::buildplan::ReleaseOutcome) -> Outcome {
    match outcome {
        crate::buildplan::ReleaseOutcome::Removed => Outcome::Removed,
        crate::buildplan::ReleaseOutcome::Absent => Outcome::Absent,
        crate::buildplan::ReleaseOutcome::Foreign(_) => Outcome::Absent,
        crate::buildplan::ReleaseOutcome::Refused(reason) => Outcome::Refused(reason),
        crate::buildplan::ReleaseOutcome::Unresolved(reason) => Outcome::Unresolved(reason),
    }
}

pub(crate) fn reclaimed_bytes(runner: &mut dyn Runner, path: &Path) -> Option<u64> {
    let output = runner.run(&CmdSpec::new(
        "cleanup-storage-size",
        "du",
        &["-sk", &path.to_string_lossy()],
        10,
    ));
    output
        .ok()
        .then(|| {
            output
                .stdout
                .split_whitespace()
                .next()?
                .parse::<u64>()
                .ok()?
                .checked_mul(1024)
        })
        .flatten()
}

fn kill_group(
    runner: &mut dyn Runner,
    identity: Option<&PidIdentity>,
    pgid: i32,
    signal: &str,
) -> Result<(), Outcome> {
    kill_group_draining(runner, identity, pgid, signal, Duration::ZERO).map(|_| ())
}

// Metro's TERM grace is fixed; its graceful stop after TERM is not.
const METRO_DRAIN: Duration = Duration::from_secs(20);
const DRAIN_STEP: Duration = Duration::from_millis(250);
// Also bounds the wait when the wall clock behind monotonic_ms steps back.
const DRAIN_MAX_POLLS: u32 = 80;

// `drain` is non-zero only for a recorded Metro, at both its TERM and its KILL step. A held run's Metro
// launcher is no child of this process: once it exits another process reaps it, its pid stops proving
// the group is ours, and the signal is withheld. A group whose leader has no process row then gets up to
// `drain` to leave the process table by itself; nothing more is signalled. On that path a group already
// absent, like a drained one, returns Ok(false) so the caller's port and presence proofs decide removal.
// Ok(true) means the signal was attempted (its result is not checked, as before).
fn kill_group_draining(
    runner: &mut dyn Runner,
    identity: Option<&PidIdentity>,
    pgid: i32,
    signal: &str,
    drain: Duration,
) -> Result<bool, Outcome> {
    let probed = identity
        .filter(|i| i.pid == pgid)
        .map(|i| crate::runrecord::probe_pid_birth(runner, i));
    if !probed.is_some_and(|(_, pinned)| pinned) {
        let liveness = probed.map(|(liveness, _)| liveness);
        runner.try_reap(pgid);
        if liveness == Some(PidLiveness::Dead) {
            match metro::group_presence(runner, pgid) {
                metro::GroupPresence::Absent if !drain.is_zero() => return Ok(false),
                metro::GroupPresence::Absent => return Err(Outcome::Removed),
                metro::GroupPresence::Present
                    if !drain.is_zero() && leader_row_absent(runner, pgid) =>
                {
                    return drain_group(runner, pgid, drain).map(|()| false)
                }
                _ => {}
            }
        }
        return Err(Outcome::Unresolved(
            "process group signal withheld: current leader ownership is unproven".into(),
        ));
    }
    runner.run(&CmdSpec::new(
        "kill-group",
        "/bin/kill",
        &[signal, "--", &format!("-{pgid}")],
        10,
    ));
    Ok(true)
}

// `ps -p` finished, found no such process and said nothing: the only answer that opens the drain.
fn leader_row_absent(runner: &mut dyn Runner, pid: i32) -> bool {
    let output = runner.run(&CmdSpec::new(
        "ps-leader",
        "ps",
        &["-p", &pid.to_string(), "-o", "pid="],
        10,
    ));
    !output.timed_out
        && output.exit_code == Some(1)
        && output.stdout.trim().is_empty()
        && output.stderr.trim().is_empty()
}

// Ok once the group is positively absent; the caller's port and presence checks still decide removal.
fn drain_group(runner: &mut dyn Runner, pgid: i32, budget: Duration) -> Result<(), Outcome> {
    let deadline = runner
        .monotonic_ms()
        .saturating_add(budget.as_millis() as u64);
    for _ in 0..DRAIN_MAX_POLLS {
        // Every listing is charged to the budget and needs a whole second of it (probe_seconds_left).
        if runner
            .monotonic_ms()
            .saturating_add(DRAIN_STEP.as_millis() as u64 + 1000)
            > deadline
        {
            break;
        }
        runner.sleep(DRAIN_STEP);
        runner.try_reap(pgid);
        // An unknown listing is no proof either way: keep polling inside the budget.
        if metro::group_presence_until(runner, pgid, Some(deadline)) == metro::GroupPresence::Absent
        {
            return Ok(());
        }
    }
    Err(Outcome::Unresolved(format!(
        "process group not proven gone within a {} s wait after its leader exited; nothing more is signalled without a proven leader",
        budget.as_secs()
    )))
}

pub(crate) fn cleanup_build(
    runner: &mut dyn Runner,
    record: &mut RunRecord,
    runs_root: &Path,
) -> Option<Outcome> {
    let mut cleanup_runner = crate::exec::CleanupRunner(runner);
    let runner: &mut dyn Runner = &mut cleanup_runner;
    use crate::runrecord::{BuildCompletionEvidence, BuildProcess};
    let (pgid, outcome) = match record.resources.build_process()? {
        BuildProcess::SpawnPending => {
            return Some(Outcome::Unresolved(
                "build spawn identity is unproven".into(),
            ))
        }
        BuildProcess::Running { pgid, identity } => (
            *pgid,
            cleanup_process_group(runner, identity.as_ref(), *pgid, None),
        ),
    };
    let mut retired = record.clone();
    if retired
        .resources
        .finish_build(BuildCompletionEvidence::Group {
            pgid,
            outcome: outcome.group_result(),
        })
        .is_ok()
    {
        if retired.save(runs_root).is_err() {
            return Some(Outcome::Unresolved(
                "build retirement could not be persisted".into(),
            ));
        }
        *record = retired;
    }
    Some(outcome)
}

pub(crate) fn cleanup_core(
    runner: &mut dyn Runner,
    record: &mut RunRecord,
    runs_root: &Path,
    wait_unresolved: bool,
) -> Option<Outcome> {
    let mut cleanup_runner = crate::exec::CleanupRunner(runner);
    let runner: &mut dyn Runner = &mut cleanup_runner;
    use crate::runrecord::CoreCleanupEvidence;
    let core = record.resources.core.clone()?;
    let mut outcome = cleanup_process_group(runner, core.identity.as_ref(), core.pgid, None);
    if wait_unresolved && outcome.clean() {
        outcome = Outcome::Unresolved("the core exit/pipe grace remained unresolved".into());
    }
    let previous = record.resources.core_cleanup.clone();
    record.resources.core_cleanup = Some(CoreCleanupEvidence {
        run_id: record.run_id.clone(),
        pgid: core.pgid,
        at: timefmt::iso8601_utc(runner.now_epoch_ms()),
        outcome: outcome.group_result(),
    });
    if record.save(runs_root).is_err() {
        record.resources.core_cleanup = previous;
        return Some(Outcome::Unresolved(
            "core cleanup evidence could not be persisted".into(),
        ));
    }
    if outcome.clean() {
        record.resources.core = None;
        if record.save(runs_root).is_err() {
            record.resources.core = Some(core);
            return Some(Outcome::Unresolved(
                "core resource retirement could not be persisted".into(),
            ));
        }
    }
    Some(outcome)
}

// Unported groups require a complete group inventory; signaling remains ownership-gated.
pub(crate) fn cleanup_process_group(
    runner: &mut dyn Runner,
    identity: Option<&PidIdentity>,
    pgid: i32,
    port: Option<u16>,
) -> Outcome {
    cleanup_process_group_draining(runner, identity, pgid, port, Duration::ZERO)
}

// A recorded Metro: the one group whose escalation may drain (see kill_group_draining).
pub(crate) fn cleanup_metro_group(
    runner: &mut dyn Runner,
    metro: &crate::runrecord::MetroResource,
) -> Outcome {
    cleanup_process_group_draining(
        runner,
        metro.identity.as_ref(),
        metro.spawned.pgid,
        Some(metro.port),
        METRO_DRAIN,
    )
}

fn cleanup_process_group_draining(
    runner: &mut dyn Runner,
    identity: Option<&PidIdentity>,
    pgid: i32,
    port: Option<u16>,
    drain: Duration,
) -> Outcome {
    let mut cleanup_runner = crate::exec::CleanupRunner(runner);
    let runner: &mut dyn Runner = &mut cleanup_runner;
    // kill -pgid with 0/1/negative has catastrophic special semantics; a record
    // carrying such a value is corrupt and must be refused.
    if pgid < 2 {
        return Outcome::Refused(format!(
            "recorded pgid {pgid} is not a plausible process group"
        ));
    }
    if port.is_none() {
        use metro::GroupPresence;
        // An unreaped leader keeps the group present; its owner reaps it first (never a release by itself).
        runner.try_reap(pgid);
        match metro::group_presence(runner, pgid) {
            GroupPresence::Absent => return Outcome::Absent,
            GroupPresence::Unknown => {
                return Outcome::Unresolved("process-group inventory is unknown".into())
            }
            GroupPresence::Present => {}
        }
        if !identity.is_some_and(|i| {
            i.pid == pgid && probe_pid_identity(runner, i) == PidLiveness::AliveMatching
        }) {
            // Observation only: 10.3s additional budget (300ms settle + one 10s inventory probe).
            runner.sleep(Duration::from_millis(300));
            runner.try_reap(pgid);
            return match metro::group_presence(runner, pgid) {
                GroupPresence::Absent => Outcome::Absent,
                GroupPresence::Present => Outcome::Unresolved(
                    "process group remains but its leader ownership is unproven".into(),
                ),
                GroupPresence::Unknown => {
                    Outcome::Unresolved("process-group inventory after settling is unknown".into())
                }
            };
        }
        if let Err(outcome) = kill_group(runner, identity, pgid, "-TERM") {
            return outcome;
        }
        runner.sleep(Duration::from_millis(1500));
        if let Err(outcome) = kill_group(runner, identity, pgid, "-KILL") {
            return outcome;
        }
        runner.sleep(Duration::from_millis(300));
        runner.try_reap(pgid);
        return match metro::group_presence(runner, pgid) {
            GroupPresence::Absent => Outcome::Removed,
            GroupPresence::Present => {
                Outcome::Unresolved("process group survived TERM and KILL".into())
            }
            GroupPresence::Unknown => {
                Outcome::Unresolved("process-group inventory after KILL is unknown".into())
            }
        };
    }
    let leader = identity.map(|recorded| probe_pid_identity(runner, recorded));
    let group_live_via_port = port.map(|p| {
        let output = runner.run(&metro::port_owner_spec(p));
        match metro::parse_port_owner(&output) {
            metro::PortOwners::Owned(pid) => {
                metro::pgid_of(runner, pid).map(|owner_pgid| owner_pgid == pgid)
            }
            metro::PortOwners::Free => Some(false),
            _ => None,
        }
    });

    let proven_ours = identity.is_some_and(|recorded| recorded.pid == pgid)
        && leader == Some(PidLiveness::AliveMatching);
    let outcome = if proven_ours {
        let termed = match kill_group_draining(runner, identity, pgid, "-TERM", drain) {
            Ok(termed) => termed,
            Err(outcome) => return outcome,
        };
        // A Metro group already absent or drained at TERM goes straight to the final proofs.
        let killed = if termed {
            runner.sleep(Duration::from_millis(1500));
            let killed = match kill_group_draining(runner, identity, pgid, "-KILL", drain) {
                Ok(killed) => killed,
                Err(outcome) => return outcome,
            };
            runner.sleep(Duration::from_millis(300));
            killed
        } else {
            false
        };
        // Without a KILL attempt from this call (a drained Metro), say where the proof failed instead.
        let when = if killed { "after KILL" } else { "at final verification" };
        let leader_after = identity.map(|recorded| probe_pid_identity(runner, recorded));
        if leader_after == Some(PidLiveness::AliveMatching) {
            return Outcome::Unresolved(if killed {
                "group leader survived TERM and KILL".to_string()
            } else {
                "group leader alive again at final verification".to_string()
            });
        }
        if let Some(p) = port {
            let output = runner.run(&metro::port_owner_spec(p));
            match metro::parse_port_owner(&output) {
                metro::PortOwners::Free => {}
                metro::PortOwners::Owned(pid) => match metro::pgid_of(runner, pid) {
                    Some(owner) if owner == pgid => {
                        return Outcome::Unresolved(format!(
                            "port {p} still owned by the group {when}"
                        ))
                    }
                    Some(_) => {}
                    None => {
                        return Outcome::Unresolved(format!(
                            "port {p} owner could not be attributed {when}"
                        ))
                    }
                },
                metro::PortOwners::Multiple => {
                    return Outcome::Unresolved(format!(
                        "port {p} has multiple listeners {when}"
                    ))
                }
                metro::PortOwners::Unknown => {
                    return Outcome::Unresolved(format!(
                        "port {p} state could not be determined {when}"
                    ))
                }
            }
        }
        Outcome::Removed
    } else {
        match leader {
            // No recorded identity: a free or foreign port proves nothing about a
            // group that may still be starting up; never guess absent.
            None => Outcome::Unresolved(
                "no recorded leader identity; \
             resolve the process group manually"
                    .to_string(),
            ),
            Some(PidLiveness::Dead) => match group_live_via_port {
                Some(Some(false)) | None => Outcome::Absent,
                Some(Some(true)) => Outcome::Unresolved(
                    "process group remains but its leader ownership is unproven".into(),
                ),
                Some(None) => {
                    Outcome::Unresolved("port owner pgid could not be determined".to_string())
                }
            },
            Some(PidLiveness::AliveForeign) => Outcome::Unresolved(
                "ownership unproven: the recorded leader birth identity belongs to another process"
                    .into(),
            ),
            Some(PidLiveness::Unknown) => {
                Outcome::Unresolved("pid liveness probe was inconclusive".to_string())
            }
            Some(PidLiveness::AliveMatching) => {
                Outcome::Unresolved("recorded leader does not match the process group".into())
            }
        }
    };
    if !matches!(outcome, Outcome::Absent | Outcome::Removed) {
        return outcome;
    }
    runner.try_reap(pgid);
    match metro::group_presence(runner, pgid) {
        metro::GroupPresence::Absent => outcome,
        metro::GroupPresence::Present => {
            Outcome::Unresolved("process group remains present".into())
        }
        metro::GroupPresence::Unknown => {
            Outcome::Unresolved("process-group inventory is unknown".into())
        }
    }
}

// The log leg as the record states it, without a new look at the disk.
pub(crate) fn recorded_log_outcome(resources: &crate::runrecord::Resources) -> Outcome {
    match resources.borrowed_ios_stop() {
        crate::runrecord::BorrowedIosStop::Pending if resources.log_removal_owed() => {
            Outcome::Unresolved("log store retained with the simulator".into())
        }
        crate::runrecord::BorrowedIosStop::Completed
            if resources.pool_member || resources.simulator_log_cleared =>
        {
            Outcome::Absent
        }
        _ => Outcome::Kept,
    }
}

// The simulator outcome and its system log outcome; an owed store goes only after a proven Shutdown.
pub(crate) fn cleanup_borrowed_ios(
    runner: &mut dyn Runner,
    record: &mut RunRecord,
    runs_root: &Path,
    outcomes: &[(String, Outcome)],
    external_owner_alive: bool,
    runtime_context: Option<(&Path, &Path)>,
) -> (Outcome, Option<Outcome>) {
    let mut cleanup_runner = crate::exec::CleanupRunner(runner);
    let runner: &mut dyn Runner = &mut cleanup_runner;
    match record.resources.borrowed_ios_stop() {
        // An unarmed pool member was never booted by this run, and its claim already removed the store.
        crate::runrecord::BorrowedIosStop::NotArmed => return (Outcome::Kept, Some(Outcome::Kept)),
        crate::runrecord::BorrowedIosStop::Completed => {
            return (
                Outcome::Absent,
                Some(recorded_log_outcome(&record.resources)),
            );
        }
        crate::runrecord::BorrowedIosStop::Pending => {}
    }
    let (sim, outcome) = match shut_down_borrowed_ios(
        runner,
        record,
        outcomes,
        external_owner_alive,
        runtime_context,
    ) {
        Ok(done) => done,
        Err(outcome) => return (outcome, Some(recorded_log_outcome(&record.resources))),
    };
    let log = if record.resources.log_removal_owed() {
        let retained = || Some(Outcome::Unresolved("log store retained".into()));
        let list = runner.run(&ios::list_devices_spec());
        if !list.ok()
            || !ios::parse_selected_sim(&list.stdout, &sim.udid)
                .is_some_and(|s| s.state == ios::SimState::Shutdown)
        {
            return (
                Outcome::Unresolved(
                    "simulator not proven Shutdown before log store removal; simulator retained"
                        .into(),
                ),
                retained(),
            );
        }
        let Some(data_path) = ios::parse_sim_data_path(&list.stdout, &sim.udid) else {
            return (
                Outcome::Unresolved(
                    "simctl list did not name the simulator's data path; log store retained"
                        .into(),
                ),
                retained(),
            );
        };
        let log = remove_simulator_log_store(&data_path, &sim.udid);
        // The stop stays pending, so the next cleanup returns through AlreadyShutdown and retries.
        if !matches!(log, Outcome::Removed | Outcome::Absent) {
            return (
                Outcome::Unresolved(
                    "simulator shut down but its log store was not removed; stop stays pending"
                        .into(),
                ),
                Some(log),
            );
        }
        log
    } else {
        Outcome::Kept
    };
    let prev = record.resources.borrowed_ios_stop();
    if record
        .resources
        .complete_borrowed_ios_stop(&sim.udid)
        .is_err()
    {
        return (
            Outcome::Unresolved(
                "simulator stop completion transition is invalid; simulator stop state retained"
                    .into(),
            ),
            Some(log),
        );
    }
    // Reached with a requested removal only once the store is removed or absent.
    let prev_cleared = record.resources.simulator_log_cleared;
    if record.resources.clear_log_on_stop {
        record.resources.simulator_log_cleared = true;
    }
    if let Err(failure) = record.save(runs_root) {
        record.resources.revert_borrowed_ios_stop(prev);
        record.resources.simulator_log_cleared = prev_cleared;
        return (
            Outcome::Unresolved(format!(
                "simulator stop completed but the run record could not be persisted: {}",
                failure.detail
            )),
            Some(log),
        );
    }
    (outcome, Some(log))
}

// Every guard, then the proven shutdown; Err is the simulator outcome when the stop cannot proceed.
fn shut_down_borrowed_ios(
    runner: &mut dyn Runner,
    record: &RunRecord,
    outcomes: &[(String, Outcome)],
    external_owner_alive: bool,
    runtime_context: Option<(&Path, &Path)>,
) -> Result<(crate::runrecord::IosSimResource, Outcome), Outcome> {
    if external_owner_alive {
        return Err(Outcome::Refused(
            "the run's qaren process is alive or unproven gone".into(),
        ));
    }
    if !record.holds_device_lease() {
        return Err(Outcome::Refused(
            "the device lease is not held by this run".into(),
        ));
    }
    if !record.resources.can_release_build_ownership() {
        return Err(Outcome::Unresolved(
            "build process cleanup is unproven; simulator retained".into(),
        ));
    }
    if !producers_quiescent(outcomes)
        || record.resources.core.is_some()
        || !record.resources.runner_drivers.is_empty()
        || record.resources.recorder.is_some()
    {
        return Err(Outcome::Unresolved(
            "producer cleanup is unproven; simulator retained".into(),
        ));
    }
    let Some(sim) = record
        .resources
        .ios_simulator
        .clone()
        .filter(crate::runrecord::Resources::ios_simulator_canonical)
    else {
        return Err(Outcome::Refused(
            "recorded simulator resource is missing or lacks canonical identity".into(),
        ));
    };
    if record
        .scenario
        .ios
        .as_ref()
        .is_some_and(|spec| spec.device_type != sim.device_type || spec.runtime != sim.runtime)
    {
        return Err(Outcome::Refused(
            "recorded simulator resource does not match scenario runtime or device type".into(),
        ));
    }
    if !record.candidate.project_root.is_dir() {
        return Err(Outcome::Unresolved(
            "candidate working directory is unavailable for strict foreign-driver admission; simulator retained"
                .into(),
        ));
    }
    let default_ctx;
    let resolved_ctx = match runtime_context {
        Some((node, runtime_dir)) => Some((node, runtime_dir)),
        None => {
            default_ctx = (
                crate::run::node_from_env(runner),
                crate::run::default_runtime_dir(),
            );
            Some((default_ctx.0.as_path(), default_ctx.1.as_path()))
        }
    };
    let Some((node, runtime_dir)) =
        resolved_ctx.filter(|(n, r)| !n.as_os_str().is_empty() && !r.as_os_str().is_empty())
    else {
        return Err(Outcome::Unresolved(
            "CLI runtime context is unavailable for strict foreign-driver admission; simulator retained"
                .into(),
        ));
    };
    if let Err(failure) = crate::core::fresh_install_admission(
        runner,
        node,
        runtime_dir,
        &record.candidate.project_root,
        &sim.udid,
        None,
        None,
    ) {
        let next = if crate::core::AdmissionSummary::unanswered(&failure) {
            node_next_step(runner, node)
        } else {
            String::new()
        };
        return Err(Outcome::Unresolved(format!(
            "strict foreign-driver admission did not clear simulator stop: {}{next}",
            failure.detail
        )));
    }
    let outcome = match ios::shutdown_selected_sim(
        runner,
        &sim.udid,
        &sim.device_type,
        &sim.runtime,
    ) {
        ios::SelectedSimShutdown::ShutDown => Outcome::Removed,
        ios::SelectedSimShutdown::AlreadyShutdown => Outcome::Absent,
        ios::SelectedSimShutdown::InventoryUnavailable(unavailable) => {
            Outcome::Unresolved(format!("{}; simulator retained", unavailable.detail()))
        }
        ios::SelectedSimShutdown::InventoryInvalid => Outcome::Unresolved(
            "simulator inventory did not prove the exact selected simulator before shutdown; simulator retained"
                .into(),
        ),
        ios::SelectedSimShutdown::ShutdownFailed => Outcome::Unresolved(
            "simctl shutdown did not complete successfully for the selected simulator".into(),
        ),
        ios::SelectedSimShutdown::ReadbackInvalid => Outcome::Unresolved(
            "inventory did not prove the exact selected simulator Shutdown with unchanged runtime and device type"
                .into(),
        ),
    };
    if !matches!(outcome, Outcome::Removed | Outcome::Absent) {
        return Err(outcome);
    }
    Ok((sim, outcome))
}

// File system only: the system log store under one simulator's checked data directory.
pub(crate) fn remove_simulator_log_store(data_path: &Path, udid: &str) -> Outcome {
    let store = match ios::log_store_path(data_path, udid) {
        Ok(store) => store,
        Err(reason) => {
            return Outcome::Refused(format!(
                "simulator data path is not this simulator's data directory ({reason}); log store retained"
            ))
        }
    };
    // remove_dir_all unlinks a symlink inside the store and never follows it.
    match std::fs::remove_dir_all(&store) {
        Ok(()) => Outcome::Removed,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Outcome::Absent,
        Err(e) => Outcome::Unresolved(format!("simulator log store could not be removed: {e}")),
    }
}

fn cleanup_simulator(
    runner: &mut dyn Runner,
    udid: &str,
    expected_name: &str,
    destruction_refusal: Option<Outcome>,
) -> Outcome {
    let list = runner.run(&ios::list_devices_spec());
    if !list.ok() {
        return Outcome::Unresolved(format!("simctl list failed: {}", list.summary()));
    }
    // An empty udid is a pending allocation whose create crashed before the
    // udid was learned; the run-scoped name is the recovery key.
    let (resolved_udid, state) = if udid.is_empty() {
        match ios::parse_sim_named(&list.stdout, expected_name) {
            ios::SimNamed::Absent => return Outcome::Absent,
            ios::SimNamed::Unparseable => {
                return Outcome::Unresolved("simctl list output was unparseable".to_string())
            }
            ios::SimNamed::Ambiguous(n) => {
                return Outcome::Refused(format!(
                    "{n} simulators carry the run-scoped name {expected_name:?}; not guessing"
                ))
            }
            ios::SimNamed::Found { udid, state } => (udid, state),
        }
    } else {
        match ios::parse_sim_presence(&list.stdout, udid) {
            ios::SimPresence::Absent => return Outcome::Absent,
            ios::SimPresence::Unparseable => {
                return Outcome::Unresolved("simctl list output was unparseable".to_string())
            }
            ios::SimPresence::Present { name, state } => {
                if name != expected_name {
                    return Outcome::Refused(format!(
                        "simulator {udid} is named {name:?}, expected {expected_name:?}; not ours to delete"
                    ));
                }
                (udid.to_string(), state)
            }
        }
    };
    if let Some(refusal) = destruction_refusal {
        return refusal;
    }
    if state == "Booted" {
        let shutdown = runner.run(&ios::shutdown_spec(&resolved_udid));
        if !shutdown.ok() {
            return Outcome::Unresolved(format!("simctl shutdown failed: {}", shutdown.summary()));
        }
    }
    let data_path = ios::parse_sim_data_path(&list.stdout, &resolved_udid);
    let bytes = data_path
        .as_deref()
        .filter(|path| path.is_absolute())
        .and_then(|path| reclaimed_bytes(runner, path));
    let delete = runner.run(&ios::delete_spec(&resolved_udid));
    if delete.ok() {
        Outcome::RemovedBytes(bytes)
    } else {
        Outcome::Unresolved(format!("simctl delete failed: {}", delete.summary()))
    }
}

fn disconnect_adb(runner: &mut dyn Runner, adb: &Path, server_port: u16, serial: &str) -> Outcome {
    let output = runner.run(&android::adb_disconnect_spec(adb, server_port, serial));
    if output.timed_out {
        return Outcome::Unresolved("adb disconnect timed out".to_string());
    }
    if output.ok() {
        Outcome::Removed
    } else if output.stdout.contains("no such device") || output.stderr.contains("no such device") {
        Outcome::Absent
    } else {
        Outcome::Unresolved(format!("adb disconnect {serial}: {}", output.summary()))
    }
}

fn cleanup_farm(
    runner: &mut dyn Runner,
    ssh_host: &str,
    farm_path: &str,
    slot: u8,
    holder: &str,
) -> Outcome {
    let status = runner.run(&android::farm_status_spec(ssh_host, farm_path));
    if !status.ok() {
        return Outcome::Unresolved(format!("farm status unreachable: {}", status.summary()));
    }
    let Some(slot_status) = android::parse_slot_status(&status.stdout, slot) else {
        return Outcome::Unresolved(format!("farm status has no parseable line for slot {slot}"));
    };
    let lease_holder = android::lease_holder_token(&slot_status.lease);
    if slot_status.lease == "free" {
        if slot_status.state == "down" {
            return Outcome::Absent;
        }
        return Outcome::Refused(format!(
            "slot {slot} has no lease but state {:?}; a foreign emulator may be running",
            slot_status.state
        ));
    }
    if lease_holder != holder {
        return Outcome::Refused(format!(
            "slot {slot} is leased by {lease_holder:?}, not {holder:?}; not ours to stop"
        ));
    }
    let stop = runner.run(&android::farm_stop_spec(ssh_host, farm_path, slot));
    if stop.ok() && stop.stdout.contains(&format!("stopped slot={slot}")) {
        Outcome::Removed
    } else {
        Outcome::Unresolved(format!("android-farm stop: {}", stop.summary()))
    }
}

#[cfg(test)]
mod integrity_tests {
    use super::*;
    use crate::exec::MockRunner;
    use crate::runrecord::MetroResource;

    const BIRTH: &str = "Wed Aug 12 16:01:00 2026";

    const HOST_UDID: &str = "AAAABBBB-1111-2222-3333-444455556666";

    fn host_probe(runner: &mut MockRunner, output: CmdOutput) {
        let inventory = serde_json::json!({"devices":{
            "com.apple.CoreSimulator.SimRuntime.iOS-27-0":[{
                "udid": HOST_UDID, "state":"Booted", "isAvailable":true,
                "name":"owned", "deviceTypeIdentifier":"com.apple.CoreSimulator.SimDeviceType.iPhone-17"
            }]
        }});
        runner.expect_run(
            "simctl list devices -j",
            CmdOutput::success(&inventory.to_string()),
        );
        runner.expect_run("launchctl list", output);
    }

    fn held_metro() -> MetroResource {
        MetroResource {
            port: 8081,
            endpoint: "http://127.0.0.1:8081".into(),
            spawned: crate::exec::Spawned { pid: 5000, pgid: 5000 },
            identity: Some(PidIdentity {
                pid: 5000,
                started_at: BIRTH.into(),
                started_utc: None,
                command: crate::redact::OutputText::from_output("node pnpm"),
            }),
            log: "/tmp/metro.log".into(),
        }
    }

    // A held Metro: leader 5000 alive at entry and owning port 8081 through member 6001; TERM sent; at the
    // KILL step `lstart` finds no leader, so the group is listed (`at_kill`).
    fn held_metro_to_kill_step(runner: &mut MockRunner, at_kill: CmdOutput) -> MetroResource {
        runner.expect_run("lstart=", CmdOutput::success(BIRTH));
        runner.expect_run("stat=", CmdOutput::success("S"));
        runner.expect_run("lsof", CmdOutput::success("6001\n"));
        runner.expect_run("pgid=", CmdOutput::success("5000"));
        runner.expect_run("lstart=", CmdOutput::success(BIRTH));
        runner.expect_run("stat=", CmdOutput::success("S"));
        runner.expect_run("/bin/kill -TERM -- -5000", CmdOutput::success(""));
        runner.expect_run("lstart=", CmdOutput::failed(1, ""));
        runner.expect_run("ps -A", at_kill);
        held_metro()
    }

    const PRESENT: &str = "1 1 Ss\n6001 5000 S\n";
    const ABSENT: &str = "1 1 Ss\n";

    fn kills(runner: &MockRunner) -> Vec<String> {
        runner
            .calls
            .iter()
            .filter(|c| c.program == "/bin/kill")
            .map(|c| c.args.join(" "))
            .collect()
    }

    // M-1
    #[test]
    fn a_draining_metro_group_is_removed_once_absent_without_another_signal() {
        let mut runner = MockRunner::new();
        let metro = held_metro_to_kill_step(&mut runner, CmdOutput::success(PRESENT));
        runner.expect_run("ps -p 5000 -o pid=", CmdOutput::failed(1, ""));
        runner.expect_run("ps -A", CmdOutput::success(PRESENT));
        runner.expect_run("ps -A", CmdOutput::failed(1, "ps: temporarily unavailable"));
        runner.expect_run("ps -A", CmdOutput::success(ABSENT));
        runner.expect_run("lstart=", CmdOutput::failed(1, ""));
        runner.expect_run("lsof", CmdOutput::failed(1, ""));
        runner.expect_run("ps -A", CmdOutput::success(ABSENT));
        let started = runner.monotonic_ms();
        assert_eq!(cleanup_metro_group(&mut runner, &metro), Outcome::Removed);
        assert_eq!(kills(&runner), vec!["-TERM -- -5000"]);
        assert_eq!(runner.monotonic_ms() - started, 1500 + 3 * 250 + 300);
        assert_eq!(runner.remaining(), 0);
    }

    // M-2 (and unknown listings count as not proven, M-7)
    #[test]
    fn a_metro_group_not_proven_gone_within_the_wait_stays_unresolved_and_unsignalled() {
        let timed_out = CmdOutput { timed_out: true, ..Default::default() };
        for listing in [CmdOutput::success(PRESENT), CmdOutput::failed(1, "ps: busy"), timed_out] {
            let mut runner = MockRunner::new();
            let metro = held_metro_to_kill_step(&mut runner, CmdOutput::success(PRESENT));
            runner.expect_run("ps -p 5000 -o pid=", CmdOutput::failed(1, ""));
            for _ in 0..76 {
                runner.expect_run("ps -A", listing.clone());
            }
            let started = runner.monotonic_ms();
            assert_eq!(
                cleanup_metro_group(&mut runner, &metro),
                Outcome::Unresolved("process group not proven gone within a 20 s wait after its leader exited; nothing more is signalled without a proven leader".into())
            );
            assert_eq!(kills(&runner), vec!["-TERM -- -5000"]);
            // The wait stops once less than one poll and a one-second listing fit in 20 s.
            assert_eq!(runner.monotonic_ms() - started, 1500 + 76 * 250);
            assert_eq!(runner.remaining(), 0);
        }
    }

    // M-3
    #[test]
    fn every_listing_in_the_wait_is_capped_to_the_seconds_left() {
        let mut runner = MockRunner::new();
        let metro = held_metro_to_kill_step(&mut runner, CmdOutput::success(PRESENT));
        runner.expect_run("ps -p 5000 -o pid=", CmdOutput::failed(1, ""));
        runner.advance_on = Some(("ps -A".into(), 4_000));
        for _ in 0..5 {
            runner.expect_run("ps -A", CmdOutput::success(PRESENT));
        }
        let outcome = cleanup_metro_group(&mut runner, &metro);
        assert!(matches!(outcome, Outcome::Unresolved(ref why) if why.starts_with("process group not proven gone within a 20 s wait")), "{outcome:?}");
        // The wait starts after the KILL-step listing; each later listing asks for at most the whole seconds left.
        let waits: Vec<u64> = runner
            .calls
            .iter()
            .filter(|c| c.label == "ps-groups")
            .skip(1)
            .map(|c| c.timeout_seconds)
            .collect();
        assert_eq!(waits, vec![10, 10, 10, 7, 2]);
        assert_eq!(kills(&runner), vec!["-TERM -- -5000"]);
        assert_eq!(runner.remaining(), 0);
    }

    // M-4
    #[test]
    fn only_a_proven_gone_leader_opens_the_wait() {
        // A foreign birth or an unreadable probe at the KILL step withholds the KILL exactly as before.
        for changed in [CmdOutput::success("Wed Aug 12 16:02:00 2026"), CmdOutput::failed(1, "unknown")] {
            let mut runner = MockRunner::new();
            runner.expect_run("lstart=", CmdOutput::success(BIRTH));
            runner.expect_run("stat=", CmdOutput::success("S"));
            runner.expect_run("lsof", CmdOutput::success("6001\n"));
            runner.expect_run("pgid=", CmdOutput::success("5000"));
            runner.expect_run("lstart=", CmdOutput::success(BIRTH));
            runner.expect_run("stat=", CmdOutput::success("S"));
            runner.expect_run("/bin/kill -TERM -- -5000", CmdOutput::success(""));
            runner.expect_run("lstart=", changed);
            assert_eq!(
                cleanup_metro_group(&mut runner, &held_metro()),
                Outcome::Unresolved("process group signal withheld: current leader ownership is unproven".into())
            );
            assert_eq!(kills(&runner), vec!["-TERM -- -5000"]);
            assert_eq!(runner.remaining(), 0);
        }
    }

    // M-5
    #[test]
    fn an_ambiguous_leader_row_check_never_opens_the_wait() {
        for check in [
            CmdOutput::success("5000\n"),
            CmdOutput::failed(1, "ps: permission denied"),
            CmdOutput { exit_code: Some(1), stdout: "5000\n".into(), ..Default::default() },
        ] {
            let mut runner = MockRunner::new();
            let metro = held_metro_to_kill_step(&mut runner, CmdOutput::success(PRESENT));
            runner.expect_run("ps -p 5000 -o pid=", check);
            assert_eq!(
                cleanup_metro_group(&mut runner, &metro),
                Outcome::Unresolved("process group signal withheld: current leader ownership is unproven".into())
            );
            assert_eq!(kills(&runner), vec!["-TERM -- -5000"]);
            assert_eq!(runner.remaining(), 0);
        }
    }

    // M-6: an already-absent Metro group still needs the port proof; other callers keep today's shortcut.
    #[test]
    fn an_absent_metro_group_is_released_only_with_the_port_proof() {
        let mut runner = MockRunner::new();
        let metro = held_metro_to_kill_step(&mut runner, CmdOutput::success(ABSENT));
        runner.expect_run("lstart=", CmdOutput::failed(1, ""));
        runner.expect_run("lsof", CmdOutput::failed(2, "lsof: unavailable"));
        assert_eq!(
            cleanup_metro_group(&mut runner, &metro),
            Outcome::Unresolved("port 8081 state could not be determined at final verification".into())
        );
        assert_eq!(runner.remaining(), 0);
        let mut runner = MockRunner::new();
        let metro = held_metro_to_kill_step(&mut runner, CmdOutput::success(ABSENT));
        assert_eq!(
            cleanup_process_group(&mut runner, metro.identity.as_ref(), 5000, Some(8081)),
            Outcome::Removed
        );
        assert_eq!(runner.remaining(), 0);
    }

    // M-8: a drained group whose port is then owned by the group again is not released.
    #[test]
    fn a_drained_metro_group_still_needs_its_port_and_presence_proofs() {
        let mut runner = MockRunner::new();
        let metro = held_metro_to_kill_step(&mut runner, CmdOutput::success(PRESENT));
        runner.expect_run("ps -p 5000 -o pid=", CmdOutput::failed(1, ""));
        runner.expect_run("ps -A", CmdOutput::success(ABSENT));
        runner.expect_run("lstart=", CmdOutput::failed(1, ""));
        runner.expect_run("lsof", CmdOutput::success("6002\n"));
        runner.expect_run("pgid=", CmdOutput::success("5000"));
        assert_eq!(
            cleanup_metro_group(&mut runner, &metro),
            Outcome::Unresolved("port 8081 still owned by the group at final verification".into())
        );
        assert_eq!(kills(&runner), vec!["-TERM -- -5000"]);
        assert_eq!(runner.remaining(), 0);
    }

    // The leader matched at entry, then exited and was reaped before the TERM probe.
    fn held_metro_gone_before_term(runner: &mut MockRunner, at_term: CmdOutput) -> MetroResource {
        runner.expect_run("lstart=", CmdOutput::success(BIRTH));
        runner.expect_run("stat=", CmdOutput::success("S"));
        runner.expect_run("lsof", CmdOutput::success("6001\n"));
        runner.expect_run("pgid=", CmdOutput::success("5000"));
        runner.expect_run("lstart=", CmdOutput::failed(1, ""));
        runner.expect_run("ps -A", at_term);
        held_metro()
    }

    // M-9: absent already at TERM still needs the port proof on the Metro path; other callers keep today's shortcut.
    #[test]
    fn a_metro_group_gone_before_term_is_released_only_with_the_port_proof() {
        let mut runner = MockRunner::new();
        let metro = held_metro_gone_before_term(&mut runner, CmdOutput::success(ABSENT));
        // No second decision: straight to the leader and port proofs.
        runner.expect_run("lstart=", CmdOutput::failed(1, ""));
        runner.expect_run("lsof", CmdOutput::failed(2, "lsof: unavailable"));
        let started = runner.monotonic_ms();
        assert_eq!(
            cleanup_metro_group(&mut runner, &metro),
            Outcome::Unresolved("port 8081 state could not be determined at final verification".into())
        );
        assert!(kills(&runner).is_empty());
        assert_eq!(runner.monotonic_ms(), started, "no grace or settle after an absent group");
        assert_eq!(runner.remaining(), 0);
        let mut runner = MockRunner::new();
        let metro = held_metro_gone_before_term(&mut runner, CmdOutput::success(ABSENT));
        assert_eq!(
            cleanup_process_group(&mut runner, metro.identity.as_ref(), 5000, Some(8081)),
            Outcome::Removed
        );
        assert_eq!(runner.remaining(), 0);
    }

    // M-10: a group whose leader is gone before TERM is waited on and released without any signal.
    #[test]
    fn a_metro_group_draining_before_term_is_released_without_any_signal() {
        let mut runner = MockRunner::new();
        let metro = held_metro_gone_before_term(&mut runner, CmdOutput::success(PRESENT));
        runner.expect_run("ps -p 5000 -o pid=", CmdOutput::failed(1, ""));
        runner.expect_run("ps -A", CmdOutput::success(ABSENT));
        // No second decision after the drain: straight to the leader, port and final-listing proofs.
        runner.expect_run("lstart=", CmdOutput::failed(1, ""));
        runner.expect_run("lsof", CmdOutput::failed(1, ""));
        runner.expect_run("ps -A", CmdOutput::success(ABSENT));
        let started = runner.monotonic_ms();
        assert_eq!(cleanup_metro_group(&mut runner, &metro), Outcome::Removed);
        assert!(kills(&runner).is_empty());
        assert_eq!(runner.monotonic_ms() - started, 250, "one wait poll, no grace or settle");
        assert_eq!(runner.remaining(), 0);
    }

    // M-11: a positive absence is proof even when its listing finished after the budget ran out.
    #[test]
    fn a_late_absent_listing_still_counts_as_proof() {
        let mut runner = MockRunner::new();
        let metro = held_metro_to_kill_step(&mut runner, CmdOutput::success(PRESENT));
        runner.expect_run("ps -p 5000 -o pid=", CmdOutput::failed(1, ""));
        runner.advance_on = Some(("ps -A".into(), 6_000));
        for _ in 0..3 {
            runner.expect_run("ps -A", CmdOutput::success(PRESENT));
        }
        runner.expect_run("ps -A", CmdOutput::success(ABSENT));
        runner.expect_run("lstart=", CmdOutput::failed(1, ""));
        runner.expect_run("lsof", CmdOutput::failed(1, ""));
        runner.expect_run("ps -A", CmdOutput::success(ABSENT));
        let started = runner.monotonic_ms();
        assert_eq!(cleanup_metro_group(&mut runner, &metro), Outcome::Removed);
        // The KILL-step listing (6 s) precedes the budget; the fourth wait listing ends at 25 s into it.
        assert!(runner.monotonic_ms() - started > 1500 + 6_000 + 20_000);
        assert_eq!(kills(&runner), vec!["-TERM -- -5000"]);
        assert_eq!(runner.remaining(), 0);
    }

    #[test]
    fn runner_host_transient_unknown_is_reproven_in_the_same_cleanup() {
        let mut runner = MockRunner::new();
        host_probe(&mut runner, CmdOutput::failed(1, "temporarily unavailable"));
        host_probe(
            &mut runner,
            CmdOutput::success("PID Status Label\n1 0 com.apple.SpringBoard\n"),
        );
        assert!(matches!(
            cleanup_scoped_runner_hosts(&mut runner, HOST_UDID),
            Outcome::Absent
        ));
        assert_eq!(runner.remaining(), 0);
        assert!(!runner
            .calls
            .iter()
            .any(|spec| spec.label == "simctl-terminate"));
        assert!(runner.calls.iter().all(|spec| match spec.label.as_str() {
            "simctl-list" => spec.timeout_seconds == 30,
            "simctl-launchctl" => spec.timeout_seconds == 20,
            _ => false,
        }));
    }

    #[test]
    fn runner_host_unknown_stays_unresolved_after_bounded_reads() {
        let mut runner = MockRunner::new();
        for _ in 0..3 {
            host_probe(&mut runner, CmdOutput::success("incomplete\n"));
        }
        assert!(matches!(
            cleanup_scoped_runner_hosts(&mut runner, HOST_UDID),
            Outcome::Unresolved(_)
        ));
        assert_eq!(runner.remaining(), 0);
        assert_eq!(runner.calls.len(), 6);
    }

    #[test]
    fn missing_group_does_not_retire_a_live_recorded_driver() {
        let mut runner = MockRunner::new();
        let identity = PidIdentity {
            pid: 9000,
            started_at: BIRTH.into(),
            started_utc: None,
            command: crate::redact::OutputText::from_output("xcodebuild"),
        };
        runner.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
        runner.expect_run("lstart=", CmdOutput::success(BIRTH));
        runner.expect_run("stat=", CmdOutput::success("S"));
        assert!(!cleanup_ios_automation_group(&mut runner, Some(&identity), 9000).clean());
        assert!(runner.calls.iter().all(|s| s.program != "/bin/kill"));
    }

    #[test]
    fn automation_cancellation_never_escalates_when_initialization_does_not_settle() {
        let mut runner = MockRunner::new();
        let identity = crate::runrecord::PidIdentity {
            pid: 9000,
            started_at: "Wed Aug 12 16:02:00 2026".into(),
            started_utc: None,
            command: crate::redact::OutputText::from_output(""),
        };
        let present = CmdOutput::success("1 1 S\n9000 9000 S\n9001 9000 S\n");
        runner.expect_run("ps -A", present.clone());
        for _ in 0..2 {
            runner.expect_run("lstart=", CmdOutput::success(&identity.started_at));
            runner.expect_run("stat=", CmdOutput::success("S"));
        }
        runner.expect_run("/bin/kill -INT -- 9000", CmdOutput::success(""));
        for _ in 0..30 {
            runner.expect_run("ps -A", present.clone());
            runner.expect_run("lstart=", CmdOutput::success(&identity.started_at));
            runner.expect_run("stat=", CmdOutput::success("S"));
        }
        assert!(matches!(
            cleanup_ios_automation_group(&mut runner, Some(&identity), 9000),
            Outcome::Unresolved(_)
        ));
        assert_eq!(runner.remaining(), 0);
        assert_eq!(
            runner
                .calls
                .iter()
                .filter(|c| c.program == "/bin/kill")
                .count(),
            1
        );
    }

    #[test]
    fn owned_runner_host_waits_for_natural_exit_without_terminating() {
        for transient in [
            "PID Status Label\n42 0 dev.lykhoyda.rndevagent.fastrunner\n",
            "incomplete\n",
        ] {
            let mut runner = MockRunner::new();
            host_probe(
                &mut runner,
                CmdOutput::success("PID Status Label\n42 0 dev.lykhoyda.rndevagent.fastrunner\n"),
            );
            host_probe(&mut runner, CmdOutput::success(transient));
            host_probe(
                &mut runner,
                CmdOutput::success("PID Status Label\n1 0 com.apple.SpringBoard\n"),
            );
            let host = crate::runrecord::RunnerHostResource {
                udid: HOST_UDID.into(),
                bundle_ids: vec![ios::RUNNER_HOST_BUNDLE_ID.into()],
            };
            assert!(matches!(
                cleanup_owned_runner_host(&mut runner, &host),
                Outcome::Absent
            ));
            assert_eq!(runner.remaining(), 0);
            assert_eq!(
                runner
                    .calls
                    .iter()
                    .filter(|spec| spec.label == "simctl-terminate")
                    .count(),
                0
            );
        }
    }

    #[test]
    fn every_signal_rechecks_identity_with_and_without_a_port() {
        for port in [None, Some(8081)] {
            for change_at in ["TERM", "KILL"] {
                for changed in [
                    CmdOutput::success("Wed Aug 12 16:02:00 2026"),
                    CmdOutput::failed(1, "unknown"),
                ] {
                    let identity = PidIdentity {
                        pid: 5000,
                        started_at: BIRTH.into(),
                        started_utc: None,
                        command: crate::redact::OutputText::from_output("node"),
                    };
                    let mut runner = MockRunner::new();
                    if port.is_none() {
                        runner.expect_run("ps -A", CmdOutput::success("5000 5000 S\n"));
                    }
                    runner.expect_run("lstart=", CmdOutput::success(BIRTH));
                    runner.expect_run("stat=", CmdOutput::success("S"));
                    if port.is_some() {
                        runner.expect_run("lsof", CmdOutput::success("5000\n"));
                        runner.expect_run("pgid=", CmdOutput::success("5000"));
                    }
                    if change_at == "KILL" {
                        runner.expect_run("lstart=", CmdOutput::success(BIRTH));
                        runner.expect_run("stat=", CmdOutput::success("S"));
                        runner.expect_run("/bin/kill -TERM", CmdOutput::success(""));
                    }
                    runner.expect_run("lstart=", changed);
                    let outcome = cleanup_process_group(&mut runner, Some(&identity), 5000, port);
                    assert!(matches!(outcome, Outcome::Unresolved(_)), "{outcome:?}");
                    let signals: Vec<_> = runner
                        .calls
                        .iter()
                        .filter(|c| c.program == "/bin/kill")
                        .map(|c| c.args[0].as_str())
                        .collect();
                    assert_eq!(
                        signals,
                        if change_at == "KILL" {
                            vec!["-TERM"]
                        } else {
                            vec![]
                        }
                    );
                    assert_eq!(runner.remaining(), 0);
                }
            }
        }
    }

    #[test]
    fn simulator_removal_reports_measured_bytes_including_pending_recovery() {
        for udid in ["AAAA-1111", ""] {
            let mut runner = MockRunner::new();
            runner.expect_run("simctl list", CmdOutput::success(r#"{"devices":{"rt":[{"udid":"AAAA-1111","name":"qaren-run","state":"Shutdown","dataPath":"/owned/simulator/data"}]}}"#));
            runner.expect_run(
                "du -sk /owned/simulator/data",
                CmdOutput::success("12\t/owned/simulator/data\n"),
            );
            runner.expect_run("simctl delete AAAA-1111", CmdOutput::success(""));
            let outcome = cleanup_simulator(&mut runner, udid, "qaren-run", None);
            assert!(outcome.clean());
            assert_eq!(outcome.render(), "removed (reclaimed 12288 bytes)");
            assert_eq!(runner.remaining(), 0);
        }
    }

    const LOG_UDID: &str = "1DC408C4-51DA-4C4F-ACA1-39881C916FDD";

    fn log_fixture(name: &str) -> (std::path::PathBuf, std::path::PathBuf) {
        let root = std::env::temp_dir().join(format!(
            "qaren-log-removal-{name}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let data = root.join("CoreSimulator/Devices").join(LOG_UDID).join("data");
        for (file, body) in [
            ("var/db/diagnostics/Persist/0.tracev3", "dummy-trace"),
            ("var/db/diagnostics/version.plist", "dummy-version"),
            ("var/db/uuidtext/00/x", "dummy-uuidtext"),
            ("Library/Preferences/Logging/x.plist", "dummy-pref"),
        ] {
            let path = data.join(file);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, body).unwrap();
        }
        (root, data)
    }

    #[test]
    fn simulator_log_store_removal_touches_only_the_checked_store() {
        let (root, data) = log_fixture("store");
        assert_eq!(remove_simulator_log_store(&data, LOG_UDID), Outcome::Removed);
        assert!(!data.join("var/db/diagnostics").exists());
        assert!(data.join("var/db/uuidtext/00/x").is_file());
        assert!(data.join("Library/Preferences/Logging/x.plist").is_file());
        assert_eq!(remove_simulator_log_store(&data, LOG_UDID), Outcome::Absent);
        std::fs::remove_dir_all(data.join("var/db")).unwrap();
        assert_eq!(remove_simulator_log_store(&data, LOG_UDID), Outcome::Absent);

        let elsewhere = root.join("elsewhere/data");
        std::fs::create_dir_all(elsewhere.join("var/db/diagnostics")).unwrap();
        for (path, udid) in [
            (std::path::Path::new("CoreSimulator/Devices/x/data"), LOG_UDID),
            (elsewhere.as_path(), LOG_UDID),
            (data.as_path(), "76709EFC-0104-4A66-8908-F4F85A76F025"),
        ] {
            let outcome = remove_simulator_log_store(path, udid);
            assert!(
                matches!(&outcome, Outcome::Refused(r) if r.starts_with("simulator data path is not this simulator's data directory (") && r.ends_with("); log store retained")),
                "{}: {outcome:?}",
                path.display()
            );
        }
        assert!(elsewhere.join("var/db/diagnostics").is_dir());
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn simulator_log_store_removal_never_follows_a_link() {
        let (root, data) = log_fixture("links");
        let outside = root.join("outside");
        std::fs::create_dir_all(outside.join("diagnostics")).unwrap();
        std::fs::write(outside.join("sentinel"), "dummy").unwrap();
        std::fs::remove_dir_all(data.join("var/db")).unwrap();
        std::os::unix::fs::symlink(&outside, data.join("var/db")).unwrap();
        assert!(matches!(
            remove_simulator_log_store(&data, LOG_UDID),
            Outcome::Refused(_)
        ));
        assert!(outside.join("sentinel").is_file());
        assert!(outside.join("diagnostics").is_dir());
        std::fs::remove_dir_all(&root).unwrap();

        let (root, data) = log_fixture("inner");
        let target = root.join("target");
        std::fs::create_dir_all(&target).unwrap();
        std::fs::write(target.join("sentinel"), "dummy").unwrap();
        std::os::unix::fs::symlink(&target, data.join("var/db/diagnostics/Persist/link")).unwrap();
        assert_eq!(remove_simulator_log_store(&data, LOG_UDID), Outcome::Removed);
        assert!(target.join("sentinel").is_file());
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn simulator_log_store_that_cannot_be_removed_is_unresolved() {
        let (root, data) = log_fixture("file");
        std::fs::remove_dir_all(data.join("var/db/diagnostics")).unwrap();
        std::fs::write(data.join("var/db/diagnostics"), "dummy").unwrap();
        let outcome = remove_simulator_log_store(&data, LOG_UDID);
        assert!(
            matches!(&outcome, Outcome::Unresolved(r) if r.starts_with("simulator log store could not be removed: ")),
            "{outcome:?}"
        );
        assert!(data.join("var/db/diagnostics").is_file());
        std::fs::remove_dir_all(&root).unwrap();
    }

    // AI-448: the run's own teardown may terminate the host it recorded only when the saved owner is this very
    // process; a record whose owner is any other process keeps today's observation.
    fn own_host_record(root: &Path, owner_pid: i32) -> RunRecord {
        let mut record: RunRecord = serde_json::from_value(serde_json::json!({
            "schema": crate::runrecord::RUN_SCHEMA, "run_id": "check-1", "created_at": "2026-11-30T08:00:00Z",
            "scenario": {"schema": "qaren/1", "name": "test", "platform": "ios",
                "candidate": {"project_root": ".", "app_id": "test", "revision": "HEAD"}},
            "scenario_path": "scenario.yaml", "scenario_sha256": "0", "plan_sha256": "plan",
            "candidate": {"repo_root": ".", "project_root": ".", "app_id": "test",
                "git_sha": "abc", "git_dirty": false, "lockfile_sha256": null},
            "phase": "walking",
            "prepare": {"pid": owner_pid, "started_at": BIRTH, "command": "qaren pr"},
            "resources": {"device_borrowed": true,
                "ios_simulator": {"udid": HOST_UDID, "name": "iPhone 17",
                    "device_type": "com.apple.CoreSimulator.SimDeviceType.iPhone-17",
                    "runtime": "com.apple.CoreSimulator.SimRuntime.iOS-27-0"},
                "runner_host": {"udid": HOST_UDID,
                    "bundle_ids": [ios::RUNNER_HOST_BUNDLE_ID, ios::RUNNER_TEST_HOST_BUNDLE_ID]},
                "runner_drivers": [{"pgid": 7000, "identity": {"pid": 7000, "started_at": BIRTH,
                    "command": format!("xcodebuild test-without-building -destination id={HOST_UDID}")}}]}
        }))
        .unwrap();
        record.resources.lease = Some(
            crate::lease::acquire(&mut MockRunner::new(), &root.join("locks"), Platform::Ios, HOST_UDID, "check-1", None)
                .unwrap(),
        );
        record.save(root).unwrap();
        // The driver's graceful leg finds its group and its process gone, so its retirement is saved.
        let mut runner = MockRunner::new();
        runner.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
        runner.expect_run("lstart=", CmdOutput::success(""));
        assert!(cleanup_runner_drivers(&mut runner, &mut record, root).unwrap().clean());
        record
    }

    fn listed(bundles: &[&str]) -> CmdOutput {
        let mut rows = "PID Status Label\n1 0 com.apple.SpringBoard\n".to_string();
        for (index, bundle) in bundles.iter().enumerate() {
            rows.push_str(&format!("{} 0 UIKitApplication:{bundle}[{index}a][rb-legacy]\n", 42 + index));
        }
        CmdOutput::success(&rows)
    }

    #[test]
    fn own_teardown_terminates_the_recorded_host_only_for_this_process_as_its_saved_owner() {
        let both = [ios::RUNNER_HOST_BUNDLE_ID, ios::RUNNER_TEST_HOST_BUNDLE_ID];
        let me = std::process::id() as i32;
        // (saved owner, in-memory owner birth differs, terminate_own, terminates)
        for (owner, other_birth, terminate_own, terminates) in [
            (me, false, true, true),
            (999, false, true, false),
            (me, true, true, false),
            (me, false, false, false),
        ] {
            let case = format!("owner={owner} other_birth={other_birth} terminate_own={terminate_own}");
            let root = crate::test_tmp::TestDir::new("qaren-ai448-own-host");
            let mut record = own_host_record(&root, owner);
            if other_birth {
                record.prepare.as_mut().unwrap().started_at = "Thu Aug 13 16:01:00 2026".into();
            }
            let mut runner = MockRunner::new();
            for _ in 0..4 {
                host_probe(&mut runner, listed(&both));
            }
            if terminates {
                host_probe(&mut runner, listed(&both));
                runner.expect_run(&format!("simctl terminate {HOST_UDID} {}", both[0]), CmdOutput::success(""));
                host_probe(&mut runner, listed(&both[1..]));
                runner.expect_run(&format!("simctl terminate {HOST_UDID} {}", both[1]), CmdOutput::success(""));
                host_probe(&mut runner, listed(&[]));
            }
            let outcome = cleanup_runner_host(&mut runner, &mut record, &root, terminate_own).unwrap();
            assert_eq!(runner.remaining(), 0, "{case}");
            let terminated = runner.calls.iter().filter(|c| c.label == "simctl-terminate").count();
            if terminates {
                assert_eq!(outcome, Outcome::Removed, "{case}");
                assert_eq!(terminated, 2, "{case}");
                assert!(RunRecord::load(&root, "check-1").unwrap().resources.runner_host_absent);
            } else {
                assert_eq!(outcome, cleanup_owned_runner_host_remains(), "{case}");
                assert_eq!(terminated, 0, "{case}");
                assert!(record.resources.runner_cleanup_cause.is_none(), "{case}");
            }
        }
    }

    // A driver the run could not record may still drive XCTest: teardown leaves the host as today.
    #[test]
    fn own_teardown_never_terminates_while_an_unproven_driver_was_announced() {
        let both = [ios::RUNNER_HOST_BUNDLE_ID, ios::RUNNER_TEST_HOST_BUNDLE_ID];
        let root = crate::test_tmp::TestDir::new("qaren-ai448-unproven-driver");
        let mut record = own_host_record(&root, std::process::id() as i32);
        record.resources.runner_driver_unproven = true;
        record.save(&root).unwrap();
        let mut runner = MockRunner::new();
        for _ in 0..4 {
            host_probe(&mut runner, listed(&both));
        }
        let outcome = cleanup_runner_host(&mut runner, &mut record, &root, true).unwrap();
        assert_eq!(runner.remaining(), 0);
        assert_eq!(outcome, cleanup_owned_runner_host_remains());
        assert!(runner.calls.iter().all(|c| c.label != "simctl-terminate"));
    }

    // The host left between the inventory and the terminate: the settle probes prove it gone.
    #[test]
    fn own_teardown_counts_a_host_that_left_before_its_terminate_as_gone() {
        let root = crate::test_tmp::TestDir::new("qaren-ai448-already-gone");
        let mut record = own_host_record(&root, std::process::id() as i32);
        let mut runner = MockRunner::new();
        for _ in 0..4 {
            host_probe(&mut runner, listed(&[ios::RUNNER_HOST_BUNDLE_ID]));
        }
        host_probe(&mut runner, listed(&[ios::RUNNER_HOST_BUNDLE_ID]));
        runner.expect_run(
            &format!("simctl terminate {HOST_UDID} {}", ios::RUNNER_HOST_BUNDLE_ID),
            CmdOutput::failed(1, "An error was encountered processing the command (domain=com.apple.CoreSimulator.SimError, code=3):\nSimulator device failed to terminate dev.lykhoyda.rndevagent.fastrunner.\nfound nothing to terminate\n"),
        );
        host_probe(&mut runner, listed(&[]));
        assert_eq!(cleanup_runner_host(&mut runner, &mut record, &root, true).unwrap(), Outcome::Removed);
        assert_eq!(runner.remaining(), 0);
    }
}
