use crate::adapters::{android, devclient, ios, metro};
use crate::buildplan::{
    self, ArtifactKind, ArtifactStatus, BuildDecision, BuildPlan, CachedArtifact, LockHolder,
    LockOutcome, LockPolicy, StateStatus, StoreRecord,
};
use crate::cancel::ensure_running;
use crate::candidate;
use crate::node_pin::NodePin;
use crate::package_manager::Manager;
use crate::events::StageState;
use crate::exec::{CmdSpec, Runner};
use crate::failure::{Failure, FailureCode, LimitEnd, LimitFacts, RecoveryReason};
use crate::fingerprint::{self, NativeFingerprint};
use crate::handoff::{self, ExpectedReceipt, HandoffDocument, HandoffState, HANDOFF_SCHEMA};
use crate::pool::{self, PoolMember};
use crate::receipt::{Receipt, ReceiptResult};
use crate::redact::{redact_secrets, OutputText};
use crate::required_app::RequiredApp;
use crate::runrecord::{
    capture_pid_identity, probe_pid_identity, AppInstallResource, BuildLockObservation,
    BuildLockResource, BuildSlotResource, BuildSlotWork, Cleanup, FarmResource, IosSimResource,
    LockObservation, MetroBind, MetroResource, Phase, PidLiveness, RunRecord, RunState,
    TunnelResource, UsbDeviceResource, RUN_SCHEMA,
};
use crate::scenario::{BuildOwner, BuildStrategy, DepsPolicy, IosSpec, Platform, Scenario};
use crate::timefmt;
use std::path::{Path, PathBuf};
use std::time::Duration;

mod android_device;
mod build_lock;
mod install;
mod installed_app;
mod ios_borrowed;
mod ios_pool;
mod lane;

use super::cleanup;
use android_device::{allocate_android, allocate_usb};
pub(crate) use android_device::{claim_usb_device, claim_usb_device_for};
use build_lock::{claim_build_slot, lock_holder_for, record_lock_holder, release_ios_build_lock};
pub(crate) use build_lock::{claim_build_lock, release_build_lock};
#[cfg(test)]
use build_lock::claim_ios_build_lock;
use install::{artifact_install_failure, install_cached_android_apk, install_cached_ios_app};
use install::{installed_bundle_matches, wake_and_unlock, ArtifactInstallFailure};
pub(crate) use install::apk_is_stored;
pub(crate) use installed_app::{embedded_js_bundle, installed_app_identity, installed_bundle_path};
pub(crate) use installed_app::launch_installed_app;
use ios_borrowed::{borrowed_udid, claim_borrowed_lease, observe_borrowed_ios};
use ios_borrowed::{prove_sim_booted_before_install, reprove_borrowed_ios, reprove_borrowed_prepare};
use ios_borrowed::{require_borrowed_power, require_sim_custody, stamp_booted, InstallTarget};
pub(crate) use ios_borrowed::boot_borrowed_ios;
use ios_pool::{allocate_ios, arm_pool_stop, claim_pool_member, dry_run_pool_member};
use ios_pool::{pool_cap_fallback, reset_pool_member, resolve_pool_identifiers, scan_pool};
use ios_pool::{PoolClaim, POOL_FALLBACK, POOL_IDENTITY_FALLBACK};
use lane::normalize_lane;

const ANDROID_CACHE_WITHDRAWAL_FAILED: &str = "android-cache-withdrawal-failed";
// recheck_fingerprint could not compare the inputs: no proof that they changed.
const EXPO_CONFIG_UNAVAILABLE: &str = "expo-config-unavailable";

pub struct PrepareArgs {
    pub scenario_path: PathBuf,
    pub dry_run: bool,
    pub android_home: Option<String>,
    pub lock_root: PathBuf,
    pub runs_root: PathBuf,
    pub native_cache_root: PathBuf,
    // Exact existing iOS simulator UUID to borrow under the device lease instead of creating one.
    pub device: Option<String>,
    pub boot_device: bool,
    // Per-home records of QaReN-created iOS simulators that default prepare reuses.
    pub pool_root: PathBuf,
    // --new: a fresh temporary simulator deleted at cleanup, outside the pool.
    pub new_device: bool,
}

fn platform_dir(platform: Platform) -> &'static str {
    match platform {
        Platform::Ios => "ios",
        Platform::Android => "android",
    }
}

// Only qaren-owned build paths call this; scenario validation guarantees a
// `metro:` section whenever build.owner is qaren.
fn qaren_metro_port(scenario: &Scenario) -> u16 {
    scenario
        .metro
        .as_ref()
        .expect("validated qaren-owned scenario carries metro")
        .port
}

// What Metro's drain had counted when the CLI launched the app: bundle requests, (completed, failed) outcomes and, on
// iOS, the apps whose bundle had run. No registration count means unknown.
#[derive(Clone, Copy)]
pub(crate) struct LaunchCounts {
    pub(crate) requests: u64,
    pub(crate) outcomes: (u64, u64),
    pub(crate) registered: Option<u64>,
}

pub(crate) struct Ctx<'a> {
    pub(crate) runner: &'a mut dyn Runner,
    pub(crate) runs_root: PathBuf,
    pub(crate) native_cache_root: PathBuf,
    pub(crate) native_store_entry: Option<buildplan::NativeStoreEntry>,
    // The build may only be recorded under an identity evaluated before it ran.
    pub(crate) plan_fingerprint: Option<NativeFingerprint>,
    pub(crate) ios_observation: Option<crate::ios_toolchain::Observation>,
    pub(crate) linkage_before_build: Option<crate::ios_toolchain::Linkage>,
    pub(crate) ios_generated_native: bool,
    pub(crate) record: RunRecord,
    pub(crate) started_ms: u64,
    pub(crate) timings: Vec<(String, u64)>,
    pub(crate) notes: Vec<(String, String)>,
    pub(crate) verb: &'static str,
    pub(crate) bundle_requests_at_launch: Option<LaunchCounts>,
    // Epoch ms at which this run launched the app, or would have if it did not keep the running one.
    pub(crate) app_launched_ms: Option<u64>,
    // The dev-client deep link of this run's own Android launch; the core's one restart sends it again.
    pub(crate) android_launch_url: Option<String>,
    // The dev client manifest warm-up that cleared the launch.
    pub(crate) manifest_warm: Option<crate::core::ManifestWarm>,
    // The run owns this exact iOS simulator and pins its locale and keyboard before launch.
    pub(crate) lane_owned: bool,
    // Monotonic end of the iOS build window, set when the lock is claimed: prebuild, the slot wait, build, verification and publication share it.
    pub(crate) build_deadline_ms: Option<u64>,
    // The compile limit learned from this machine's earlier builds, read once per run.
    pub(crate) build_limit: Option<crate::build_timings::Limit>,
    // Memory-wait time this build admission has spent of its one 10-minute allowance.
    pub(crate) host_wait_ms: u64,
    // A check --continue-from source still to be decided against this run; the outcome goes to record.continuation.
    pub(crate) continuation: Option<crate::continuation::Pending>,
    // Transient named mock scenario + per-run correlation nonce; never persisted to RunRecord or logs.
    pub(crate) mock_launch: Option<crate::mock_scenario::MockLaunchSpec>,
    // What a check says about its video; None before the walk and in a pull request run.
    pub(crate) check_video: Option<crate::check_video::CheckVideo>,
}

impl<'a> Ctx<'a> {
    // The one command that carries the scenario and its nonce; its output is never quoted.
    fn names_mock(&self, spec: &CmdSpec) -> bool {
        self.mock_launch.is_some()
            && matches!(spec.label.as_str(), "simctl-launch" | "adb-am-start")
    }

    fn note_toolchain(&mut self, linkage: crate::ios_toolchain::Mode) {
        if let Some(observation) = &self.ios_observation {
            let compiler = &observation.compiler;
            self.notes.push((
                "toolchain".into(),
                format!(
                    "xcode={}; swift={}; precompiled_modules={}",
                    compiler.xcode.as_deref().unwrap_or("unknown"),
                    compiler
                        .swift
                        .as_ref()
                        .map(ToString::to_string)
                        .unwrap_or_else(|| "unknown".into()),
                    linkage.as_str()
                ),
            ));
        }
    }

    pub(crate) fn mark(&mut self, label: &str, phase_start_ms: u64) -> u64 {
        let now = self.runner.now_epoch_ms();
        self.timings
            .push((label.to_string(), now.saturating_sub(phase_start_ms)));
        now
    }

    pub(crate) fn save(&mut self) -> Result<(), Failure> {
        self.record.save(&self.runs_root)
    }

    pub(crate) fn fail(mut self, mut failure: Failure) -> Receipt {
        // An already-cancelled failure keeps its own recovery.
        if failure.code != FailureCode::RunCancelled {
            failure = ensure_running(self.runner, &failure.phase)
                .err()
                .unwrap_or(failure);
        }
        let metro_cleanup =
            if self.verb == "prepare" && self.record.scenario.platform == Platform::Ios {
                self.record.resources.metro.clone().map(|metro| {
                    let outcome = super::cleanup::cleanup_process_group(
                        self.runner,
                        metro.identity.as_ref(),
                        metro.spawned.pgid,
                        Some(metro.port),
                    );
                    if outcome.clean() {
                        self.record.resources.metro = None;
                    }
                    outcome.render()
                })
            } else {
                None
            };
        let cache_withdrawal_failed =
            failure.subreason.as_deref() == Some(ANDROID_CACHE_WITHDRAWAL_FAILED);
        if self.record.resources.any_owned()
            && !matches!(
                failure.code,
                FailureCode::ArtifactInstallFailed | FailureCode::BuildContended
            )
            && failure.build_recovery().is_none_or(|r| {
                r.reason != RecoveryReason::ForeignAdmissionUnresolved
                    && !(failure.phase == "fresh_install"
                        && r.reason == RecoveryReason::IdentityUnavailable)
            })
        {
            let cleanup = format!("qaren cleanup {} --json", self.record.run_id);
            // A borrowed simulator counts as owned, so without this a check or pr would lose the cause of a failed npm
            // install. A pnpm install's next step stays the cleanup command it was.
            let npm_install = failure.code == FailureCode::DepsInstallFailed
                && self.record.candidate.manager() == Manager::Npm;
            let next = if npm_install && failure.next_action.contains(&cleanup) {
                failure.next_action.to_string()
            } else if npm_install || matches!(
                failure.code,
                FailureCode::ManifestNotWarm
                    | FailureCode::MetroBindIpv6Only
                    | FailureCode::WatchmanVolumeStalled
                    | FailureCode::CandidateUnavailable
                    | FailureCode::PrivateTerminalUnavailable
                    | FailureCode::DeviceNotBooted
                    | FailureCode::InstalledAppMissing
                    | FailureCode::InstalledAppNotStandalone
                    | FailureCode::InstalledAppVersionMismatch
                    | FailureCode::ContinuationUnproven
                    | FailureCode::NativeBuildRequired
                    | FailureCode::AppFileUnsuitable
                    | FailureCode::LaneNotWarm
                    | FailureCode::PnpmLaunchUnsupported
                    | FailureCode::PnpmNodePinUnusable
            ) || matches!(
                failure.subreason.as_deref(),
                Some(
                    android::DEVICE_GONE
                        | android::METRO_PORT_HELD
                        | crate::adapters::pnpm::TERMINAL_LOST
                )
            ) {
                format!("{cleanup}; then {}", failure.next_action)
            } else {
                let limit = failure.limit.as_deref().map(LimitFacts::remedy);
                match limit.as_deref().or_else(|| {
                    self.notes
                        .iter()
                        .rev()
                        .find(|(key, _)| {
                            key == "build_failure_next_action"
                                && failure.code == FailureCode::BuildFailed
                                || key == INSTALL_ADVICE
                                    && failure.code == FailureCode::DepsInstallFailed
                        })
                        .map(|(_, value)| value.as_str())
                        .or_else(|| cache_withdrawal_failed.then(|| failure.next_action.as_str()))
                }) {
                    Some(remedy) => format!("{cleanup}; only after cleanup completes: {remedy}"),
                    None => cleanup,
                }
            };
            failure.next_action = crate::redact::OutputText::from_output(&next);
        }
        if self.record.resources.any_owned() {
            failure.recovery = failure
                .recovery
                .take()
                .map(|r| Box::new(r.with_own_cleanup(&self.record.run_id)));
        }
        // Contention is a refusal even after the run record exists: nothing
        // broke, qaren declined to take a claimed resource.
        let result = if failure.code.is_refusal() {
            ReceiptResult::Refused
        } else {
            ReceiptResult::Failed
        };
        self.record.phase = Phase::Failed;
        self.record.failure = Some(failure.clone());
        let at = timefmt::iso8601_utc(self.runner.now_epoch_ms());
        self.record
            .push_history(at, &format!("failed: {}", failure.code_str()));
        if let Err(save_failure) = self.save() {
            failure.detail = crate::redact::OutputText::from_output(&format!(
                "{} — AND the run record could not be updated ({}); treat recorded ownership as stale",
                failure.detail, save_failure.detail
            ));
            self.record.failure = Some(failure.clone());
        }
        if let Some(substage) = self.record.substage.clone() {
            self.notes.push(("substage".into(), substage));
        }
        let mut receipt = finish_receipt(self, result, Some(failure));
        if let Some(outcome) = metro_cleanup {
            receipt.cleanup.insert("metro".into(), outcome);
        }
        receipt
    }
}

pub(crate) trait FailureCodeStr {
    fn code_str(&self) -> String;
}

impl FailureCodeStr for Failure {
    fn code_str(&self) -> String {
        serde_json::to_string(&self.code)
            .unwrap_or_default()
            .replace('"', "")
    }
}

// A step failure with a suggested plan edit or an earlier identical failure leads with that next step.
fn report_next_action(report: String, failure: Option<&Failure>) -> String {
    match failure {
        Some(f) if f.suggestion.is_some() || f.repeat.is_some() => {
            format!("{}; {report}", f.next_action.as_str())
        }
        _ => report,
    }
}

pub(crate) fn finish_receipt(mut ctx: Ctx, result: ReceiptResult, failure: Option<Failure>) -> Receipt {
    if let Some(left) = ctx.runner.left_running() {
        ctx.notes.push(("left_running".to_string(), left));
    }
    let now = ctx.runner.now_epoch_ms();
    let phase = ctx.record.phase.as_str().to_string();
    let next_action = match (&result, &failure) {
        (ReceiptResult::Pass | ReceiptResult::Fail, _) => {
            let report = format!("read the report under {}", RunRecord::run_dir(&ctx.runs_root, &ctx.record.run_id).display());
            report_next_action(report, failure.as_ref())
        }
        (ReceiptResult::Ready, _) if ctx.record.phase == Phase::HandedOff => format!(
            "run the qaren managed build/bind chain against the allocated device (docs/qa/cooperative-qa.md), then: qaren complete {} <build-log> --json",
            ctx.record.run_id
        ),
        (ReceiptResult::Ready, _) => format!(
            "agents can attach now; later run: qaren cleanup {} --json",
            ctx.record.run_id
        ),
        (_, Some(f)) => f.next_action.to_string(),
        _ => String::new(),
    };
    // Once a supplied APK is on the device, its native code is a possible cause of what the app does.
    let next_action = match ctx
        .record
        .build
        .as_ref()
        .and_then(|plan| crate::app_file::older_apk_words(plan, result, failure.as_ref()))
    {
        Some(words) if ctx.record.resources.app_install.is_some() => {
            format!("{next_action}; {words}")
        }
        _ => next_action,
    };
    let mut receipt = Receipt::new(
        ctx.verb,
        &ctx.record.run_id,
        result,
        &phase,
        timefmt::iso8601_utc(now),
    );
    receipt.scenario = Some(super::scenario_identity(&ctx.record));
    receipt.candidate = Some(ctx.record.candidate.clone());
    receipt.device = Some(super::device_identity(&ctx.record));
    receipt.app = ctx
        .record
        .resources
        .ios_physical
        .as_ref()
        .map(|phone| phone.app_projection());
    receipt.metro = super::metro_identity(&ctx.record);
    receipt.build = ctx.record.build.clone();
    receipt.core_cleanup = ctx.record.resources.core_cleanup.clone();
    receipt.fresh_install = ctx.record.resources.fresh_install.clone();
    receipt.lane = ctx.record.resources.lane.clone();
    receipt.build_lock = ctx.record.build_lock.clone();
    receipt.build_lock_waits = ctx.record.build_lock_waits.clone();
    receipt.runtime_version = ctx.record.runtime_version.clone();
    receipt.metro_bind = ctx.record.metro_bind;
    receipt.play_protect = ctx.record.play_protect.clone();
    receipt.pace_ms = ctx.record.pace_ms;
    for (name, value) in &ctx.notes {
        receipt.outcomes.insert(name.clone(), value.clone());
    }
    receipt.held = ctx.record.held.clone();
    receipt.continuation = ctx.record.continuation.clone();
    receipt.mock = ctx.record.mock.clone();
    let failure = failure.map(|mut failure| {
        if let Some(held) = &receipt.held {
            let run_id = &ctx.record.run_id;
            failure.next_action = crate::redact::OutputText::from_output(&format!(
                "{}; {} were retained at the last observed screen: look, run qaren status {run_id} for live probes, then qaren cleanup {run_id} --json",
                failure.next_action,
                held.retained.join(", ")
            ));
        }
        failure
    });
    receipt.recovery = failure.as_ref().and_then(|f| f.build_recovery().cloned());
    receipt.failure = failure;
    receipt.next_action = next_action;
    super::cleanup::project_runner_recovery(&mut receipt, &ctx.record);
    receipt.commands_executed = ctx.runner.commands_executed();
    for (label, ms) in &ctx.timings {
        receipt.timings_ms.insert(label.clone(), *ms);
    }
    receipt
        .timings_ms
        .insert("total".to_string(), now.saturating_sub(ctx.started_ms));
    super::attach_artifacts(&mut receipt, &ctx.runs_root, &ctx.record);
    receipt
}

pub fn prepare(runner: &mut dyn Runner, args: &PrepareArgs) -> Receipt {
    let started_ms = runner.now_epoch_ms();
    crate::package_manager::restrict_from_scenario(runner, &args.scenario_path);
    let os = runner.host_os();
    let host_start = crate::host_capacity::sample(runner, os);
    let helpers = crate::device_helpers::stop_orphans(runner, os, !args.dry_run);
    let mut receipt = match prepare_validated(runner, args, started_ms) {
        Ok(receipt) => receipt,
        Err(failure) => {
            let result = if failure.code.is_refusal() {
                ReceiptResult::Refused
            } else {
                ReceiptResult::Failed
            };
            let mut receipt = Receipt::new(
                "prepare",
                "none",
                result,
                &failure.phase.clone(),
                timefmt::iso8601_utc(runner.now_epoch_ms()),
            );
            receipt.next_action = failure.next_action.to_string();
            receipt.failure = Some(failure);
            receipt.commands_executed = runner.commands_executed();
            receipt
        }
    };
    super::finish_host(runner, &mut receipt, host_start, &helpers);
    receipt
}

// Failures before a run record exists come back as Err; everything after is
// folded into the record via Ctx::fail so cleanup can find the resources.
fn prepare_validated(
    runner: &mut dyn Runner,
    args: &PrepareArgs,
    started_ms: u64,
) -> Result<Receipt, Failure> {
    let (mut scenario, raw) = Scenario::load(&args.scenario_path)?;
    if scenario.android_emulator.is_some() {
        return Err(Failure::new(
            "validate",
            FailureCode::ScenarioInvalid,
            "android_emulator is set only by qaren check and qaren pr",
            "remove android_emulator from the scenario; prepare allocates through `android:` or `android_usb:`",
        ));
    }
    if scenario.android_device.is_some() {
        return Err(Failure::new(
            "validate",
            FailureCode::ScenarioInvalid,
            "android_device is set only by qaren check and qaren pr",
            "remove android_device from the scenario; prepare allocates through `android:` or `android_usb:`",
        ));
    }
    let borrowed = borrowed_udid(&scenario, args)?;
    let pool_mode = scenario.platform == Platform::Ios
        && scenario.build.owner == BuildOwner::Cli
        && borrowed.is_none()
        && !args.new_device;
    let scenario_sha256 = candidate::sha256_hex(raw.as_bytes());
    let scenario_dir = args
        .scenario_path
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from("."));
    let cand = candidate::resolve(runner, &scenario, &scenario_dir)?;
    if let Some(workspace) = scenario.build.ios_workspace.as_ref() {
        ios::validate_workspace(&cand.project_root, workspace)?;
    }
    let repo_root = cand.repo_root.clone();

    // The refusal must come before any network-capable install: an
    // unprewarmed run under require-prewarm may not even try.
    if scenario.deps.policy == DepsPolicy::RequirePrewarm {
        crate::commands::prewarm::require_pnpm(&cand)?;
        let prewarm = buildplan::load_prewarm(&repo_root);
        let valid = prewarm.as_ref().is_some_and(|p| {
            Some(&p.lockfile_sha256) == cand.lockfile_sha256.as_ref()
                && p.project_root == cand.project_root
        });
        if !valid {
            return Err(Failure::new(
                "deps",
                FailureCode::DepsNotPrewarmed,
                match prewarm {
                    Some(p) => format!(
                        "deps.policy=require-prewarm but the recorded prewarm covers lockfile {}, not the candidate's {}",
                        p.lockfile_sha256,
                        cand.lockfile_sha256.as_deref().unwrap_or("<none>")
                    ),
                    None => "deps.policy=require-prewarm but no prewarm record exists for this worktree".to_string(),
                },
                format!(
                    "run `qaren prewarm {}` once with credentials available, then re-run prepare",
                    args.scenario_path.display()
                ),
            ));
        }
    }

    check_prereqs(runner, &scenario, args.android_home.as_deref(), cand.manager())?;
    if scenario.platform == Platform::Ios && scenario.build.owner == BuildOwner::Cli {
        check_cache_root(&args.native_cache_root)?;
    }
    let mut pool_fallback = (pool_mode
        && !resolve_pool_identifiers(
            runner,
            scenario.ios.as_mut().expect("validated ios scenario"),
        ))
    .then(|| POOL_FALLBACK.to_string());
    let pool_mode = pool_mode && pool_fallback.is_none();
    // An observation only: custody comes from the lease, and the target is re-proven under it.
    let selected = match borrowed.as_deref() {
        Some(udid) => {
            let sim = observe_borrowed_ios(runner, &scenario, udid, None)?;
            require_borrowed_power(&sim, args.boot_device)?;
            Some(sim)
        }
        None => None,
    };
    let mut pool_scan = match pool_mode {
        true => Some(scan_pool(
            runner,
            &args.pool_root,
            scenario.ios.as_ref().expect("validated ios scenario"),
            !args.dry_run,
        )?),
        false => None,
    };
    let pool_cap = scenario.ios.as_ref().map(pool::default_cap).unwrap_or(1);
    if args.dry_run && scenario.platform == Platform::Ios && scenario.build.owner == BuildOwner::Cli
    {
        ios::require_build_for(
            runner,
            &cand.project_root,
            scenario.build.ios_workspace.as_ref(),
            cand.manager(),
            false,
        )?;
    }
    // A borrowed run checks its Metro port under the lease, after a dead holder's own cleanup.
    let port_deferred = selected.is_some() || pool_scan.is_some();
    if let Some(metro) = scenario
        .metro
        .as_ref()
        .filter(|_| !port_deferred || args.dry_run)
    {
        check_port_free(runner, metro.port)?;
    }
    if let Some(android) = &scenario.android {
        check_port_free(runner, android.adb_server_port)?;
    }
    if let Some(port) = scenario
        .android_usb
        .as_ref()
        .and_then(|usb| usb.adb_server_port)
    {
        check_port_free(runner, port)?;
    }

    let run_id = format!("{}-{}", scenario.name, timefmt::compact_utc(started_ms));

    if args.dry_run {
        let mut dry_outcome = pool_fallback.clone();
        let (dry_selected, dry_boot, dry_name) = match &pool_scan {
            Some(scan) => match dry_run_pool_member(runner, scan, &args.lock_root, &args.runs_root)
            {
                Some((sim, reclaimed)) => {
                    if let Some(earlier) = reclaimed {
                        dry_outcome = Some(format!(
                            "would reuse {} after reclaiming run {earlier} through its cleanup, if its log store can be cleared",
                            sim.udid
                        ));
                    }
                    (Some(sim), true, ios::sim_name(&run_id))
                }
                None if scan.present.len() as u32 >= pool_cap => {
                    dry_outcome = Some(pool_cap_fallback(scan, pool_cap, &[]));
                    (None, false, ios::sim_name(&run_id))
                }
                None => (None, false, ios::pool_sim_name(&run_id)),
            },
            None => (selected.clone(), args.boot_device, ios::sim_name(&run_id)),
        };
        let mut receipt = dry_run_receipt(
            runner,
            &scenario,
            &cand,
            &args.scenario_path,
            &scenario_sha256,
            &run_id,
            started_ms,
            &args.native_cache_root,
            dry_selected.as_ref(),
            dry_boot,
            &dry_name,
            pool_scan.is_some(),
        )?;
        if let Some(outcome) = dry_outcome {
            receipt.outcomes.insert("device_pool".to_string(), outcome);
        }
        return Ok(receipt);
    }

    let run_dir = RunRecord::run_dir(&args.runs_root, &run_id);
    if let Some(parent) = run_dir.parent() {
        std::fs::create_dir_all(parent).map_err(|e| {
            Failure::new(
                "allocate",
                FailureCode::RunRecordUpdateFailed,
                format!("cannot create {}: {e}", parent.display()),
                "check .qaren directory permissions",
            )
        })?;
    }
    // mkdir is the atomic claim on the run id: two prepares racing within the
    // same second cannot both own the directory.
    std::fs::create_dir(&run_dir).map_err(|e| {
        if e.kind() == std::io::ErrorKind::AlreadyExists {
            Failure::new(
                "allocate",
                FailureCode::RunAlreadyExists,
                format!("{} already exists", run_dir.display()),
                "re-run prepare; run ids are timestamped per second",
            )
        } else {
            Failure::new(
                "allocate",
                FailureCode::RunRecordUpdateFailed,
                format!("cannot create {}: {e}", run_dir.display()),
                "check .qaren directory permissions",
            )
        }
    })?;
    std::fs::create_dir_all(run_dir.join("logs")).map_err(|e| {
        Failure::new(
            "allocate",
            FailureCode::RunRecordUpdateFailed,
            format!("cannot create {}: {e}", run_dir.display()),
            "check .qaren directory permissions",
        )
    })?;

    let self_pid = std::process::id() as i32;
    let identity = capture_pid_identity(runner, self_pid);
    if pool_scan.is_some() && identity.is_none() {
        pool_scan = None;
        pool_fallback = Some(POOL_IDENTITY_FALLBACK.to_string());
    }
    if selected.is_some() && identity.is_none() {
        // Like check's run-directory claim, an unrecorded claim is dropped on refusal.
        let _ = std::fs::remove_dir_all(&run_dir);
        return Err(crate::lease::owner_unproven());
    }
    let node = std::env::var_os("QAREN_NODE")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("node"));
    let runtime_dir = crate::run::default_runtime_dir();
    let mut resources = crate::runrecord::Resources::default();
    let mut recovered = None;
    let mut log_skipped = Vec::new();
    let mut pool_claimed = false;
    let mut pool_create = false;
    let custody = match (&selected, &pool_scan) {
        (Some(sim), _) => claim_borrowed_lease(
            runner,
            args,
            &sim.udid,
            &run_id,
            identity.clone(),
            (&node, &runtime_dir),
            &mut recovered,
        )
        .map(|lease| Some((lease, sim.clone()))),
        (None, Some(scan)) => match claim_pool_member(
            runner,
            args,
            scan,
            scenario.ios.as_ref().expect("validated ios scenario"),
            &run_id,
            identity.clone(),
            (&node, &runtime_dir),
            &mut recovered,
            &mut log_skipped,
        ) {
            Ok(PoolClaim::Claimed(lease, sim)) => {
                pool_claimed = true;
                Ok(Some((lease, sim)))
            }
            Ok(PoolClaim::Occupied(occupied)) if scan.present.len() as u32 >= pool_cap => {
                pool_fallback = Some(pool_cap_fallback(scan, pool_cap, &occupied));
                Ok(None)
            }
            Ok(PoolClaim::Occupied(_)) => {
                pool_create = true;
                Ok(None)
            }
            Err(f) => Err(f),
        },
        (None, None) => Ok(None),
    };
    let custody = match custody {
        Ok(custody) => custody,
        Err(f) => {
            let _ = std::fs::remove_dir_all(&run_dir);
            return Err(f);
        }
    };
    if let (Some(metro), true) = (&scenario.metro, port_deferred) {
        if let Err(f) = check_port_free(runner, metro.port) {
            let _ = std::fs::remove_dir_all(&run_dir);
            return Err(match &custody {
                Some((lease, _)) => crate::lease::release_or_annotate(lease, f),
                None => f,
            });
        }
    }
    if let Some((lease, sim)) = custody {
        resources.lease = Some(lease);
        resources.device_borrowed = true;
        resources.pool_member = pool_claimed;
        resources.ios_simulator = Some(IosSimResource {
            udid: sim.udid.clone(),
            name: sim.name.clone(),
            device_type: sim.device_type.clone(),
            runtime: sim.runtime.clone(),
            // A pool member is QaReN's to boot; a --device target only with --boot-device.
            boot_authorized: args.boot_device || pool_claimed,
            ..Default::default()
        });
    }
    let record = RunRecord {
        schema: RUN_SCHEMA.to_string(),
        run_id: run_id.clone(),
        created_at: timefmt::iso8601_utc(started_ms),
        machine: None,
        scenario: scenario.clone(),
        scenario_path: args.scenario_path.clone(),
        scenario_sha256,
        plan_sha256: None,
        plan_marker_lines: None,
        candidate: cand,
        phase: Phase::Created,
        substage: None,
        prepare: identity,
        build: None,
        handoff: None,
        resources,
        failure: None,
        history: Vec::new(),
        terminal: None,
        held: None,
        build_lock: None,
        build_lock_waits: Vec::new(),
        runtime_version: None,
        metro_bind: None,
        play_protect: None,
        app_process: None,
        mock: None,
        continuation: None,
        pace_ms: None,
    };
    // The install lock below refuses a run without an owner. Until then cleanup would take its record for an ended run's
    // and answer over it, so the refusal is the first thing such a run saves.
    if record.prepare.is_some() {
        if let Err(f) = record.save(&args.runs_root) {
            return Err(match &record.resources.lease {
                Some(lease) => crate::lease::release_or_annotate(lease, f),
                None => f,
            });
        }
    }

    let mut ctx = Ctx {
        runner,
        runs_root: args.runs_root.clone(),
        native_cache_root: args.native_cache_root.clone(),
        native_store_entry: None,
        plan_fingerprint: None,
        ios_observation: None,
        linkage_before_build: None,
        ios_generated_native: false,
        record,
        started_ms,
        timings: Vec::new(),
        notes: Vec::new(),
        verb: "prepare",
        bundle_requests_at_launch: None,
        app_launched_ms: None,
        android_launch_url: None,
        manifest_warm: None,
        lane_owned: scenario.platform == Platform::Ios,
        build_deadline_ms: None,
        build_limit: None,
        host_wait_ms: 0,
        continuation: None,
        mock_launch: None,
        check_video: None,
    };
    let t = ctx.mark("validate", started_ms);
    if let Some(earlier) = recovered {
        ctx.notes.push(("recovered_run".to_string(), earlier));
    }
    // Its own key: a later device_pool note (reused, created or fresh) would overwrite it.
    if !log_skipped.is_empty() {
        ctx.notes.push((
            "device_pool_log_skipped".to_string(),
            log_skipped.join("; "),
        ));
    }
    if let Some(orphan) = ctx.record.resources.lease.as_ref().and_then(|l| {
        l.released_orphan
            .as_deref()
            .map(|run_id| crate::lease::orphan_note(&l.lock_dir, run_id))
    }) {
        ctx.notes.push(("device_lease".to_string(), orphan));
    }
    if args.new_device {
        ctx.notes
            .push(("device_pool".to_string(), "fresh".to_string()));
    } else if let Some(fallback) = pool_fallback {
        ctx.notes.push(("device_pool".to_string(), fallback));
    }
    if pool_claimed {
        let udid = ctx
            .record
            .resources
            .ios_simulator
            .clone()
            .expect("claimed")
            .udid;
        ctx.notes
            .push(("device_pool".to_string(), format!("reused {udid}")));
    }
    let borrowed_admission = |ctx: &mut Ctx, stage: &str| {
        crate::core::fresh_install_admission(
            ctx.runner,
            &node,
            &runtime_dir,
            &ctx.record.candidate.project_root.clone(),
            &ctx.record
                .resources
                .ios_simulator
                .clone()
                .expect("borrowed")
                .udid,
            None,
            None,
        )
        .map(|summary| {
            ctx.notes.push((stage.to_string(), summary.note()));
        })
    };
    // A pool member is QaReN's to boot; a --device target only with --boot-device.
    let may_boot = args.boot_device || pool_claimed;
    if selected.is_some() || pool_claimed {
        // Recovery may have changed the target; the pre-lease observation is not authority.
        if let Err(f) = reprove_borrowed_ios(&mut ctx, may_boot, None)
            .and_then(|_| borrowed_admission(&mut ctx, "admission_before_deps"))
        {
            return Ok(ctx.fail(f));
        }
    }

    if let Err(f) = install_deps(&mut ctx, &args.lock_root) {
        let f = with_login_advice(&mut ctx, f);
        return Ok(ctx.fail(f));
    }
    if scenario.platform == Platform::Ios && scenario.build.owner == BuildOwner::Cli {
        if let Err(f) = ios::require_build_for(
            ctx.runner,
            &ctx.record.candidate.project_root,
            scenario.build.ios_workspace.as_ref(),
            ctx.record.candidate.manager(),
            true,
        ) {
            return Ok(ctx.fail(f));
        }
    }
    if selected.is_some() || pool_claimed {
        if let Err(f) = borrowed_admission(&mut ctx, "admission_before_mutation") {
            return Ok(ctx.fail(f));
        }
        if pool_claimed {
            if let Err(f) = arm_pool_stop(&mut ctx) {
                return Ok(ctx.fail(f));
            }
        }
        if may_boot {
            if let Err(f) = reprove_borrowed_ios(&mut ctx, true, None)
                .and_then(|needs_boot| boot_borrowed_ios(&mut ctx, needs_boot))
            {
                return Ok(ctx.fail(f));
            }
        }
        if pool_claimed {
            if let Err(f) = reset_pool_member(&mut ctx) {
                return Ok(ctx.fail(f));
            }
        }
    }
    let t = ctx.mark("deps", t);

    if ctx.record.scenario.build.owner == BuildOwner::Qaren {
        return Ok(prepare_handoff(ctx, args, t));
    }

    let plan = match plan_build(&mut ctx) {
        Ok(plan) => plan,
        Err(f) => return Ok(ctx.fail(f)),
    };
    ctx.record.build = Some(plan.clone());
    if let Err(f) = ctx.save() {
        return Ok(ctx.fail(f));
    }
    let t = ctx.mark("plan", t);

    // iOS claims its build lock after allocation, inside build_ios_locked; Android claims here.
    let ios_build =
        plan.decision != BuildDecision::Reuse && ctx.record.scenario.platform == Platform::Ios;
    if plan.decision != BuildDecision::Reuse && !ios_build {
        if let Err(f) = claim_build_lock(&mut ctx, &args.lock_root) {
            return Ok(ctx.fail(f));
        }
    }

    let allocate_result = match ctx.record.scenario.platform {
        Platform::Ios if ctx.record.resources.device_borrowed => Ok(()),
        Platform::Ios => allocate_ios(
            &mut ctx,
            pool_create.then_some((args.pool_root.as_path(), args.lock_root.as_path())),
        ),
        Platform::Android => {
            if ctx.record.scenario.android_usb.is_some() {
                allocate_usb(&mut ctx, args.android_home.as_deref(), &args.lock_root)
            } else {
                allocate_android(&mut ctx, args.android_home.as_deref())
            }
        }
    };
    if let Err(f) = allocate_result {
        return Ok(ctx.fail(f));
    }
    ctx.record.phase = Phase::ResourcesAllocated;
    if let Err(f) = ctx.save() {
        return Ok(ctx.fail(f));
    }
    let t = ctx.mark("allocate", t);

    if plan.decision == BuildDecision::Reuse {
        if let Err(f) = run_reuse_path(&mut ctx, &plan, t) {
            return Ok(ctx.fail(f));
        }
    } else if ios_build {
        let built = match build_ios_locked(&mut ctx, &plan, &args.lock_root) {
            Ok(built) => built,
            Err(f) => return Ok(ctx.fail(f)),
        };
        let now = ctx.runner.now_epoch_ms();
        if let Err(f) = run_reuse_path(&mut ctx, &built, now) {
            return Ok(ctx.fail(f));
        }
    } else {
        if plan.decision == BuildDecision::Clean {
            if let Err(f) = run_clean_preparation(&mut ctx, &plan) {
                return Ok(ctx.fail(f));
            }
        }
        if let Err(f) = build_and_ready(&mut ctx) {
            return Ok(ctx.fail(f));
        }
    }
    let t = ctx.mark("build_and_ready", t);

    if let Err(f) = recheck_candidate(&mut ctx) {
        return Ok(ctx.fail(f));
    }
    let fp = match recheck_fingerprint(&mut ctx, &plan, "verify") {
        Ok(fp) => fp,
        Err(f) => return Ok(ctx.fail(f)),
    };
    let t = ctx.mark("verify", t);

    if plan.decision != BuildDecision::Reuse && !ios_build {
        if let Err(f) = record_build_result(&mut ctx, &fp) {
            return Ok(ctx.fail(f));
        }
        release_build_lock(&mut ctx);
    }
    ctx.mark("cache_record", t);

    if let Err(f) = reprove_borrowed_prepare(&mut ctx, None) {
        return Ok(ctx.fail(f));
    }
    ctx.record.phase = Phase::Ready;
    let at = timefmt::iso8601_utc(ctx.runner.now_epoch_ms());
    ctx.record.push_history(at, "ready");
    if let Err(f) = ctx.save() {
        return Ok(ctx.fail(f));
    }
    Ok(finish_receipt(ctx, ReceiptResult::Ready, None))
}

// Handoff mode (build.owner: qaren, workspace issue #34): qaren owns
// validation, deps preparation, the native fingerprint, and exclusive device
// allocation, then stops. The qaren session performs the one
// authoritative managed build/install against the exact allocated device and
// owns Metro, install proof, and runtime binding; `qaren complete` later
// binds the session's signed build receipt to this run identity. No Metro,
// adb server, build lock, or native-cache mutation happens here.
fn prepare_handoff(mut ctx: Ctx, args: &PrepareArgs, t: u64) -> Receipt {
    let platform = platform_dir(ctx.record.scenario.platform);
    let repo_root = ctx.record.candidate.repo_root.clone();
    let project_root = ctx.record.candidate.project_root.clone();
    let fp = match fingerprint::compute_with(
        ctx.runner,
        &repo_root,
        &project_root,
        platform,
        ctx.record.candidate.package_manager,
    ) {
        Ok(fp) => fp,
        Err(f) => return ctx.fail(f),
    };
    let t = ctx.mark("fingerprint", t);

    let allocate_result = match ctx.record.scenario.platform {
        Platform::Ios => allocate_ios(&mut ctx, None),
        Platform::Android => {
            let usb = ctx
                .record
                .scenario
                .android_usb
                .clone()
                .expect("validated handoff scenario is ios or android_usb");
            // Claim-only: the qaren session owns the adb lifecycle in
            // handoff mode, so qaren never starts an adb server or contacts
            // the device; presence and authorization are proven downstream by
            // rn_session bind_device against the exact serial.
            claim_usb_device(&mut ctx, &args.lock_root, &usb.serial)
        }
    };
    if let Err(f) = allocate_result {
        return ctx.fail(f);
    }
    ctx.record.phase = Phase::ResourcesAllocated;
    if let Err(f) = ctx.save() {
        return ctx.fail(f);
    }
    let t = ctx.mark("allocate", t);

    // The handoff must describe the candidate exactly as it stands at issue
    // time; drift since validation refuses instead of handing over a
    // misattributed identity.
    if let Err(f) = recheck_candidate(&mut ctx) {
        return ctx.fail(f);
    }
    let t = ctx.mark("verify", t);

    let device_id = match ctx.record.scenario.platform {
        Platform::Ios => ctx
            .record
            .resources
            .ios_simulator
            .as_ref()
            .map(|sim| sim.udid.clone()),
        Platform::Android => ctx
            .record
            .resources
            .usb_device
            .as_ref()
            .map(|usb| usb.serial.clone()),
    };
    let cleanup_next = format!(
        "qaren cleanup {} --json, then re-run prepare",
        ctx.record.run_id
    );
    let Some(device_id) = device_id.filter(|id| !id.is_empty()) else {
        return ctx.fail(Failure::new(
            "handoff",
            FailureCode::RunRecordInvalid,
            "the allocated device identity is missing from the run record".to_string(),
            cleanup_next,
        ));
    };
    let Some(app_root_key) = handoff::app_root_key(&repo_root, &project_root) else {
        return ctx.fail(Failure::new(
            "handoff",
            FailureCode::CandidatePathInvalid,
            format!(
                "project root {} is not contained in worktree {}; refusing to derive a handoff identity",
                project_root.display(),
                repo_root.display()
            ),
            cleanup_next,
        ));
    };
    let expected = ExpectedReceipt {
        platform: platform.to_string(),
        device_id,
        app_id: ctx.record.candidate.app_id.clone(),
        worktree_key: handoff::worktree_key(&repo_root),
        app_root_key,
    };
    let issued_at = timefmt::iso8601_utc(ctx.runner.now_epoch_ms());
    let document_path = handoff::document_path(&ctx.runs_root, &ctx.record.run_id);
    let document = HandoffDocument {
        schema: HANDOFF_SCHEMA.to_string(),
        run_id: ctx.record.run_id.clone(),
        issued_at: issued_at.clone(),
        candidate: ctx.record.candidate.clone(),
        platform: platform.to_string(),
        device: super::device_identity(&ctx.record),
        native_fingerprint: fp.value.clone(),
        fingerprint_complete: fp.complete,
        fingerprint_incompleteness: fp
            .incompleteness
            .iter()
            .map(|text| crate::redact::OutputText::from_output(text))
            .collect(),
        expected_receipt: expected.clone(),
    };
    let document_sha256 = match handoff::save_document(&document_path, &document) {
        Ok(sha) => sha,
        Err(e) => {
            let failure = Failure::new(
                "handoff",
                FailureCode::RunRecordUpdateFailed,
                format!("cannot write {}: {e}", document_path.display()),
                format!(
                    "check .qaren directory permissions, then qaren cleanup {} --json",
                    ctx.record.run_id
                ),
            );
            return ctx.fail(failure);
        }
    };
    ctx.record.handoff = Some(HandoffState {
        document_sha256,
        expected,
        accepted: None,
        completed_at: None,
        evidence_sha256: None,
    });
    ctx.record.phase = Phase::HandedOff;
    ctx.record.push_history(issued_at, "handed_off");
    if let Err(f) = ctx.save() {
        return ctx.fail(f);
    }
    ctx.mark("handoff", t);
    ctx.notes
        .push(("handoff".to_string(), "issued".to_string()));
    ctx.notes
        .push(("build_owner".to_string(), "qaren".to_string()));
    if !fp.complete {
        ctx.notes.push((
            "fingerprint".to_string(),
            format!("incomplete: {}", fp.incompleteness.join("; ")),
        ));
    }
    finish_receipt(ctx, ReceiptResult::Ready, None)
}

// What `Ctx::fail` keeps of a failed install's next step beside the cleanup command.
const INSTALL_ADVICE: &str = "install_failure_next_action";

pub(crate) fn advise_after_install(ctx: &mut Ctx, mut failure: Failure, advice: &str) -> Failure {
    failure.next_action = crate::redact::OutputText::from_output(&format!("{}. {advice}", failure.next_action));
    ctx.notes.push((INSTALL_ADVICE.into(), advice.into()));
    failure
}

pub(crate) fn with_login_advice(ctx: &mut Ctx, failure: Failure) -> Failure {
    if failure.code != FailureCode::DepsInstallFailed || ctx.record.candidate.manager() != Manager::Pnpm {
        return failure;
    }
    match crate::package_manager::hidden_login_advice(ctx.runner) {
        Some(advice) => advise_after_install(ctx, failure, advice),
        None => failure,
    }
}

pub(crate) fn install_deps(ctx: &mut Ctx, lock_root: &Path) -> Result<(), Failure> {
    ensure_running(ctx.runner, "deps")?;
    // Every manager holds the checkout's install lock only while it installs, so no two runs write one node_modules
    // at once; pnpm's released lock leaves its records and commands as they were. A run that cannot hold the lock
    // installs nothing.
    claim_install_lock(ctx, lock_root)?;
    let installed = match ctx.record.candidate.manager() {
        Manager::Pnpm => install_pnpm_deps_locked(ctx),
        Manager::Npm => install_npm_deps_locked(ctx),
    };
    let released = release_install_lock(ctx);
    match (installed, released) {
        (Err(failure), _) => Err(failure),
        (Ok(()), Err(failure)) => Err(failure),
        (Ok(()), Ok(())) => {
            ctx.record.phase = Phase::DepsInstalled;
            ctx.save()
        }
    }
}

fn install_pnpm_deps_locked(ctx: &mut Ctx) -> Result<(), Failure> {
    let offline = ctx.record.scenario.deps.policy == DepsPolicy::RequirePrewarm;
    let mut deps_args = vec!["install", "--frozen-lockfile"];
    if offline {
        // The prewarm record proved the store covers this lockfile; --offline
        // hard-guarantees no network and therefore no credential prompt.
        deps_args.push("--offline");
    }
    let started = ctx.runner.now_epoch_ms();
    let spec = CmdSpec::new(
        "pnpm-install",
        "pnpm",
        &deps_args,
        ctx.record.scenario.deadlines.install_deps_seconds,
    )
    .cwd(&ctx.record.candidate.project_root.clone())
    .registry_auth_env(&ctx.record.scenario.deps.registry_auth_env);
    let deps = run_recorded_install(ctx, &spec)?;
    if ctx.verb == "pr" {
        crate::deps_cache::timed(ctx, "install", started, deps.ok());
    }
    ensure_running(ctx.runner, "deps")?;
    let project_root = ctx.record.candidate.project_root.clone();
    if !deps.ok() {
        let mut detail = format!(
            "pnpm {}: {}",
            deps_args.join(" "),
            redact_secrets(&deps.summary())
        );
        // pnpm's own words can be withheld, and those of a refused lockfile do not name the Node.
        if let NodePin::Unusable(why) = crate::node_pin::read(&project_root) {
            detail.push_str(&format!("; the Node that this app asks for is not usable: {why}"));
        }
        return Err(crate::adapters::pnpm::deps_failure(
            ctx.runner,
            detail,
            if !ctx.record.scenario.deps.registry_auth_env.is_empty() {
                "dependency output was withheld; check the declared registry auth environment names and registry setup, then re-run"
            } else if offline {
                "the pnpm store no longer covers the lockfile; re-run qaren prewarm, then re-run"
            } else {
                "fix the dependency install in the candidate project, then re-run"
            },
        ));
    }
    crate::package_manager::installed_pin(&project_root, "deps")?;
    Ok(())
}

// pnpm starts only once its group is recorded on the run and on the checkout's install lock, so a run stopped by force
// leaves the lock held until cleanup proves that group gone; the lock is released here only once it is gone.
fn run_recorded_install(ctx: &mut Ctx, spec: &CmdSpec) -> Result<crate::exec::CmdOutput, Failure> {
    let Ctx {
        runner,
        record,
        runs_root,
        ..
    } = &mut *ctx;
    let mut unrecorded = None;
    let (output, _) = runner.run_gated(spec, &mut |pid, identity| {
        let mut next = record.clone();
        let step = next
            .resources
            .begin_build()
            .and_then(|()| next.resources.record_build_spawned(pid, identity))
            .and_then(|()| next.save(runs_root))
            .map_err(|failure| failure.detail.to_string());
        if let Err(why) = step {
            unrecorded = Some(why);
            return false;
        }
        *record = next;
        let lock = record.resources.build_lock.clone().expect("pnpm installs under its claim");
        match buildplan::record_holder_group(&lock.lock_dir, &lock.holder, &record.run_id, pid) {
            Ok(()) => true,
            Err(why) => {
                unrecorded = Some(why);
                false
            }
        }
    });
    if ctx.record.resources.build_process().is_some() {
        let outcome = super::cleanup::cleanup_build(ctx.runner, &mut ctx.record, &ctx.runs_root)
            .expect("install recorded");
        if !outcome.clean() {
            ctx.notes
                .push((spec.label.clone(), format!("group={}", outcome.render())));
        }
    }
    if let Some(why) = unrecorded {
        return Err(deps_refusal(
            FailureCode::OwnershipUnproven,
            format!("pnpm was stopped before it started: its process group could not be recorded ({why})"),
            &format!("run qaren cleanup {} --json, then run the same command again", ctx.record.run_id),
        ));
    }
    Ok(output)
}

// npm's settings decide whether package scripts, such as a patch step, ran and which optional packages apply. npm
// reads them from every configuration an install would use, so when that read fails npm cannot set up an install
// here, and no `npm ci` starts. The output is never shown: it can hold registry settings.
fn read_npm_settings(ctx: &mut Ctx, project_root: &Path) -> Result<crate::package_manager::NpmSettings, Failure> {
    let unreadable = |why: String| {
        deps_refusal(
            FailureCode::DepsInstallFailed,
            format!("npm could not read its settings for this app ({why}), so npm ci was not started"),
            "run `npm config get ignore-scripts os cpu libc dry-run package-lock-only` in the app folder, fix what it reports, then run the same command again",
        )
    };
    let spec = crate::package_manager::npm_settings_spec(project_root)
        .registry_auth_env(&ctx.record.scenario.deps.registry_auth_env);
    let config = ctx.runner.run_private(&spec, &[]);
    if config.timed_out() {
        return Err(unreadable("it did not answer in time".into()));
    }
    if config.exit_code() != Some(0) {
        return Err(unreadable(format!("exit {}", config.exit_code().map_or("unknown".into(), |c| c.to_string()))));
    }
    let config = config.stdout().to_string();
    let platform = if crate::package_manager::NpmSettings::needs_platform(&config) {
        let output = ctx.runner.run(&crate::package_manager::npm_platform_spec(project_root));
        if !output.ok() {
            return Err(unreadable("the platform of the Node.js that runs npm could not be read".into()));
        }
        Some(output.stdout)
    } else {
        None
    };
    let settings = crate::package_manager::NpmSettings::parse(&config, platform.as_deref()).ok_or_else(|| {
        unreadable("its ignore-scripts, os, cpu, libc, dry-run or package-lock-only answer was not true, false or a platform".into())
    })?;
    // Validation refused these modes before the run was recorded; one turned on since then fails the install with a
    // code every QaReN that reads this run knows.
    if let Some(key) = settings.skips_install {
        return Err(deps_refusal(
            FailureCode::DepsInstallFailed,
            format!("npm's {key} setting is on for this app, so npm ci would exit without installing its packages; npm ci was not started"),
            &crate::package_manager::turn_mode_off(key),
        ));
    }
    Ok(settings)
}

fn deps_refusal(code: FailureCode, detail: String, next: &str) -> Failure {
    Failure::new("deps", code, detail, next)
}

// One lock per app checkout under the host lock root, which every QaReN home on this host shares. The checkout is
// named by its canonical path, so two spellings of one folder share a lock and two checkouts never wait on each other.
pub fn install_lock_name(project_root: &Path) -> Result<String, String> {
    let canonical = std::fs::canonicalize(project_root)
        .map_err(|e| format!("cannot resolve {}: {}", project_root.display(), e.kind()))?;
    Ok(format!(
        "deps-install-{}",
        &candidate::sha256_hex(canonical.as_os_str().as_encoded_bytes())[..16]
    ))
}

// The claim is recorded as the run's build lock before it is made, so every cleanup that knows build locks, released
// ones included, frees it only once the installer group is proven gone; the native build claims its own lock after
// this one is released. The holder carries a fresh token: two homes can start runs with the same id in one second,
// and release compares only holder and run id. An earlier holder is adopted only when its run is gone and its
// recorded installer group is proven gone; a live holder is contention, anything else is unproven ownership.
fn claim_install_lock(ctx: &mut Ctx, lock_root: &Path) -> Result<(), Failure> {
    let project_root = ctx.record.candidate.project_root.clone();
    let unproven = |detail: String, next: String| {
        Failure::new("deps", FailureCode::OwnershipUnproven, detail, next)
    };
    let name = install_lock_name(&project_root).map_err(|detail| {
        unproven(detail, "make the app folder readable, then run the same command again".into())
    })?;
    let lock_dir = buildplan::lock_dir(lock_root, &name);
    if ctx.record.resources.build_lock.is_some() {
        return Err(unproven(
            "this run already holds a build lock before its dependency install".into(),
            format!("run qaren cleanup {} --json, then run the same command again", ctx.record.run_id),
        ));
    }
    let mut holder = lock_holder_for(ctx);
    // Without this process's identity no later run or cleanup can prove the claim abandoned, so nothing is claimed.
    if holder.identity.is_none() {
        return Err(unproven(
            "this run's process identity could not be observed, so it cannot hold the dependency install lock".into(),
            "ensure ps can read this process's start time, then run the same command again".into(),
        ));
    }
    let seed = format!("{}{:?}{:?}", ctx.record.run_id, holder.qaren_home, holder.home);
    holder.holder = format!(
        "deps-install-{}-{}",
        ctx.record.run_id,
        &crate::lease::fresh_token(&seed)[..12]
    );
    ctx.record.resources.build_lock = Some(BuildLockResource {
        lock_dir: lock_dir.clone(),
        holder: holder.holder.clone(),
    });
    ctx.save()?;
    if let Some(note) = claim_checkout_install_lock(ctx.runner, lock_root, &name, &holder, &project_root)? {
        ctx.notes.push(("deps_install_lock".into(), note));
    }
    Ok(())
}

// The claim's outcome as every install writer reads it: Ok carries a note naming a released orphan.
fn claim_checkout_install_lock(
    runner: &mut dyn Runner,
    lock_root: &Path,
    name: &str,
    holder: &LockHolder,
    project_root: &Path,
) -> Result<Option<String>, Failure> {
    let unproven = |detail: String, next: String| {
        Failure::new("deps", FailureCode::OwnershipUnproven, detail, next)
    };
    let lock_dir = buildplan::lock_dir(lock_root, name);
    match crate::lease::claim_reclaiming_build_orphan(runner, lock_root, name, holder, None) {
        (LockOutcome::Claimed { .. }, orphan) => {
            Ok(orphan.map(|run_id| crate::lease::orphan_note(&lock_dir, &run_id)))
        }
        (
            LockOutcome::Contended {
                holder: existing,
                liveness: Some(crate::runrecord::PidLiveness::AliveMatching),
                ..
            },
            _,
        ) => Err(deps_refusal(
            FailureCode::BuildContended,
            format!(
                "another QaReN run{} is installing the dependencies of {}",
                existing
                    .map(|h| format!(" ({})", h.run_id))
                    .unwrap_or_default(),
                project_root.display()
            ),
            "wait for that run to finish, then run the same command again",
        )),
        (LockOutcome::Contended { holder: existing, detail, .. }, _) => Err(unproven(
            format!(
                "the dependency install lock for {} is held, and its holder is not proven to be running or stopped: {detail}",
                project_root.display()
            ),
            crate::lease::contended_advice(&lock_dir, existing.as_ref()),
        )),
        (LockOutcome::Error(detail), _) => Err(unproven(
            format!(
                "the dependency install lock for {} could not be proven: {detail}",
                project_root.display()
            ),
            buildplan::LOCK_ROOT_ADVICE.into(),
        )),
    }
}

// Prewarm keeps no run record, so no cleanup can ever release its claim: its run id names no record. Each pnpm group
// it starts is recorded on the lock before pnpm runs, and the lock is released only once that group is proven gone;
// after a forced stop, the next claim of the checkout releases it once this process and that group are proven gone.
pub(crate) struct PrewarmInstallLock {
    lock_dir: PathBuf,
    holder: String,
    run_id: String,
    // A group whose end is not proven keeps the lock.
    retained: Option<String>,
}

pub(crate) fn claim_prewarm_install_lock(
    runner: &mut dyn Runner,
    project_root: &Path,
    lock_root: &Path,
) -> Result<(PrewarmInstallLock, Option<String>), Failure> {
    let unproven = |detail: String, next: &str| {
        Failure::new("deps", FailureCode::OwnershipUnproven, detail, next)
    };
    let name = install_lock_name(project_root)
        .map_err(|detail| unproven(detail, "make the app folder readable, then re-run prewarm"))?;
    let pid = std::process::id() as i32;
    // Without this process's identity no later claim could prove the lock abandoned, so prewarm installs nothing.
    let Some(identity) = crate::runrecord::capture_pid_identity(runner, pid) else {
        return Err(unproven(
            "this prewarm's process identity could not be observed, so it cannot hold the dependency install lock".into(),
            "ensure ps can read this process's start time, then re-run prewarm",
        ));
    };
    let (home, qaren_home) = crate::lease::holder_homes(runner);
    let token = crate::lease::fresh_token(&format!("prewarm{pid}{}", identity.started_at));
    let run_id = format!("prewarm-{}", &token[..12]);
    let holder = LockHolder {
        holder: format!("deps-install-{run_id}"),
        run_id: run_id.clone(),
        identity: Some(identity),
        at: timefmt::iso8601_utc(runner.now_epoch_ms()),
        home,
        qaren_home,
        group: None,
    };
    let orphan = claim_checkout_install_lock(runner, lock_root, &name, &holder, project_root)?;
    Ok((
        PrewarmInstallLock {
            lock_dir: buildplan::lock_dir(lock_root, &name),
            holder: holder.holder,
            run_id,
            retained: None,
        },
        orphan,
    ))
}

pub(crate) fn run_prewarm_install(
    runner: &mut dyn Runner,
    spec: &CmdSpec,
    lock: &mut PrewarmInstallLock,
) -> Result<crate::exec::CmdOutput, Failure> {
    let mut unrecorded = None;
    let mut opened = None;
    let (output, _) = runner.run_gated(spec, &mut |pid, identity| {
        match buildplan::record_holder_group(&lock.lock_dir, &lock.holder, &lock.run_id, pid) {
            Ok(()) => {
                opened = Some((pid, identity));
                true
            }
            Err(why) => {
                unrecorded = Some(why);
                false
            }
        }
    });
    if let Some((pgid, identity)) = opened {
        let outcome = super::cleanup::cleanup_process_group(runner, identity.as_ref(), pgid, None);
        if !matches!(outcome, super::cleanup::Outcome::Absent | super::cleanup::Outcome::Removed) {
            let why = format!("{} group {pgid} is not proven gone: {}", spec.label, outcome.render());
            lock.retained = Some(why.clone());
            return Err(deps_refusal(
                FailureCode::OwnershipUnproven,
                format!("the dependency install lock was retained: {why}"),
                &format!(
                    "once that group has exited, re-run prewarm; the next claim releases {}",
                    lock.lock_dir.display()
                ),
            ));
        }
    }
    if let Some(why) = unrecorded {
        return Err(deps_refusal(
            FailureCode::OwnershipUnproven,
            format!("pnpm was stopped before it started: its process group could not be recorded ({why})"),
            "re-run prewarm",
        ));
    }
    Ok(output)
}

pub(crate) fn release_prewarm_install_lock(lock: &PrewarmInstallLock) -> Result<(), Failure> {
    if lock.retained.is_some() {
        return Ok(());
    }
    match buildplan::release_lock(&lock.lock_dir, &lock.holder, &lock.run_id) {
        // As for a run's own claim, a lock another holder took is no longer this prewarm's to release.
        buildplan::ReleaseOutcome::Removed
        | buildplan::ReleaseOutcome::Absent
        | buildplan::ReleaseOutcome::Foreign(_) => Ok(()),
        buildplan::ReleaseOutcome::Refused(reason)
        | buildplan::ReleaseOutcome::Unresolved(reason) => Err(deps_refusal(
            FailureCode::OwnershipUnproven,
            format!("the dependency install lock was retained: {reason}"),
            &format!(
                "once this prewarm has exited, re-run it; the next claim releases {}",
                lock.lock_dir.display()
            ),
        )),
    }
}

// Released only once no installer group is recorded; otherwise the lock and its record stay for qaren cleanup. A
// process that an install script moved to a group of its own does not keep the lock, as after a native build: QaReN
// cannot own it, so the receipt's left_running names it and nothing signals it.
fn release_install_lock(ctx: &mut Ctx) -> Result<(), Failure> {
    let Some(lock) = ctx.record.resources.build_lock.clone() else {
        return Ok(());
    };
    let retained = |ctx: &Ctx, why: &str| {
        deps_refusal(
            FailureCode::OwnershipUnproven,
            format!("the dependency install lock was retained: {why}"),
            &format!("run qaren cleanup {} --json, then run the same command again", ctx.record.run_id),
        )
    };
    if !ctx.record.resources.can_release_build_ownership() {
        ctx.notes.push((
            "deps_install_lock".into(),
            "retained: the installer group is not proven gone".into(),
        ));
        return Err(retained(ctx, "the installer group is not proven gone"));
    }
    match buildplan::release_lock(&lock.lock_dir, &lock.holder, &ctx.record.run_id) {
        buildplan::ReleaseOutcome::Removed
        | buildplan::ReleaseOutcome::Absent
        | buildplan::ReleaseOutcome::Foreign(_) => {
            ctx.record.resources.build_lock = None;
            ctx.save()
        }
        buildplan::ReleaseOutcome::Refused(reason)
        | buildplan::ReleaseOutcome::Unresolved(reason) => {
            ctx.notes.push(("deps_install_lock".into(), reason.clone()));
            Err(retained(ctx, &reason))
        }
    }
}

// `npm ci` replaces node_modules, so it runs unless the installed tree's records match and Git tracks none of it, and
// never on a folder this checkout does not own.
fn install_npm_deps_locked(ctx: &mut Ctx) -> Result<(), Failure> {
    let project_root = ctx.record.candidate.project_root.clone();
    let modules = project_root.join("node_modules");
    match std::fs::symlink_metadata(&modules) {
        Ok(meta) if !meta.is_dir() => {
            return Err(deps_refusal(
                FailureCode::OwnershipUnproven,
                format!(
                    "{} is a link or file, not this checkout's own folder, so QaReN will not let npm replace it",
                    modules.display()
                ),
                "replace node_modules with the app's own install, or check a checkout that has its own, then run the same command again",
            ));
        }
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => {
            return Err(deps_refusal(
                FailureCode::OwnershipUnproven,
                format!(
                    "cannot read {} ({}), so QaReN cannot prove what npm would replace",
                    modules.display(),
                    error.kind()
                ),
                "make node_modules readable, then run the same command again",
            ));
        }
    }
    let settings = read_npm_settings(ctx, &project_root)?;
    ensure_running(ctx.runner, "deps")?;
    let inventory = match crate::package_manager::npm_inventory(&project_root, &settings) {
        crate::package_manager::NpmInventory::Matches => {
            match crate::package_manager::modules_outside_git(ctx.runner, &project_root) {
                Ok(()) => crate::package_manager::NpmInventory::Matches,
                Err(why) => crate::package_manager::NpmInventory::Stale(why),
            }
        }
        stale => stale,
    };
    match inventory {
        crate::package_manager::NpmInventory::Matches => {
            ctx.notes.push((
                "npm_install".into(),
                "skipped: node_modules matches package-lock.json and package.json".into(),
            ));
            return Ok(());
        }
        crate::package_manager::NpmInventory::Stale(why) => {
            ctx.notes.push((
                "npm_install".into(),
                format!("npm ci will replace node_modules: {why}"),
            ));
        }
    }
    let spec = crate::package_manager::npm_install_spec(
        &project_root,
        ctx.record.scenario.deadlines.install_deps_seconds,
        &ctx.record.scenario.deps.registry_auth_env,
    );
    // Taken before the install reads them, so a change made while it runs is not recorded as installed.
    let inputs = crate::package_manager::npm_inputs_digest(&project_root, &settings);
    let started = ctx.runner.now_epoch_ms();
    let mut cleanup_attempted = false;
    let mut end = CommandEnd::NotStarted;
    let mut installed =
        run_finite_build_command(ctx, &spec, BuildWork::Install, &mut cleanup_attempted, &mut end);
    if installed.is_err() && !cleanup_attempted {
        let _ = super::cleanup::cleanup_build(ctx.runner, &mut ctx.record, &ctx.runs_root);
    }
    if ctx.verb == "pr" {
        crate::deps_cache::timed(ctx, "install", started, installed.is_ok());
    }
    let outcome = match (&installed, end) {
        (Ok(()), _) => "npm ci replaced node_modules",
        (Err(_), CommandEnd::OwnExit) => "npm ci failed; node_modules may be partly replaced",
        (Err(_), CommandEnd::Unfinished) => "npm ci did not finish; node_modules may be partly replaced",
        (Err(_), CommandEnd::NotStarted) => "npm ci did not start; node_modules is as it was",
    };
    ctx.notes.push(("npm_install_outcome".into(), outcome.into()));
    if let Err(failure) = &mut installed {
        failure.phase = "deps".into();
        if !matches!(
            failure.code,
            FailureCode::RunCancelled | FailureCode::HostUnderPressure
        ) {
            failure.code = FailureCode::DepsInstallFailed;
            let cleanup = format!("run qaren cleanup {} --json, then run the same command again", ctx.record.run_id);
            failure.next_action = crate::redact::OutputText::from_output(&match end {
                CommandEnd::NotStarted => format!("npm ci did not start; {cleanup}"),
                CommandEnd::Unfinished => format!("the installer did not finish cleanly; {cleanup}"),
                CommandEnd::OwnExit if spec.withholds_registry_output() => {
                    "npm's output was withheld because registryAuthEnv lists a variable that is set, so QaReN cannot tell what failed: check the listed names and the app's registry setup, or run npm ci in the app folder to see npm's own error, such as a lockfile that does not match package.json; then re-run".to_string()
                }
                CommandEnd::OwnExit => {
                    let log = RunRecord::run_dir(&ctx.runs_root, &ctx.record.run_id)
                        .join("logs")
                        .join(format!("{}.log", spec.label));
                    crate::package_manager::failed_npm_install_next_step(&log).to_string()
                }
            });
        }
    }
    installed?;
    ensure_running(ctx.runner, "deps")?;
    let lockfile_now = crate::package_manager::lockfile_sha256(&project_root, Manager::Npm)
        .map_err(|detail| {
            deps_refusal(
                FailureCode::CandidateUnavailable,
                detail,
                "restore a readable lockfile, then run the same command again",
            )
        })?;
    if lockfile_now != ctx.record.candidate.lockfile_sha256 {
        return Err(Failure::new(
            "deps",
            FailureCode::CandidateDrifted,
            format!("{} changed during the npm install", Manager::Npm.lockfile()),
            "restore the committed lockfile, make it match package.json, commit, then run the same command again",
        ));
    }
    // Without the record the next run reinstalls, which costs time but never reuses an unproven tree. A tree Git tracks
    // is never reused, and there the record would be a new file that counts as candidate drift.
    let recorded = inputs.and_then(|digest| {
        crate::package_manager::modules_outside_git(ctx.runner, &project_root)?;
        crate::package_manager::record_npm_inputs(&project_root, &digest)
    });
    if let Err(why) = recorded {
        ctx.notes.push((
            "npm_install_record".into(),
            format!("not recorded, so the next run reinstalls: {why}"),
        ));
    }
    Ok(())
}

// A dry run plans the app's own install and launches.
fn app_planned(planned: Vec<CmdSpec>, cand: &candidate::Candidate) -> Vec<CmdSpec> {
    let manager = cand.manager();
    if manager == Manager::Pnpm {
        return planned;
    }
    planned
        .into_iter()
        .map(|spec| {
            if spec.label == "pnpm-install" {
                crate::package_manager::npm_install_spec(
                    &cand.project_root,
                    spec.timeout_seconds,
                    &spec.registry_auth_env,
                )
            } else {
                crate::package_manager::planned_app_cli_spec(spec, manager, &cand.project_root)
            }
        })
        .collect()
}

// Asks only for the selected package manager's tool.
pub(crate) fn check_prereqs(
    runner: &mut dyn Runner,
    scenario: &Scenario,
    android_home: Option<&str>,
    manager: Manager,
) -> Result<(), Failure> {
    let handoff = scenario.build.owner == BuildOwner::Qaren;
    let mut tools: Vec<&str> = vec!["git", manager.name(), "node"];
    if !handoff {
        tools.extend(["lsof", "curl"]);
    }
    tools.push("ps");
    match scenario.platform {
        Platform::Ios => tools.push("xcrun"),
        Platform::Android => {
            // ssh reaches the NUC farm; a USB device needs only local tooling.
            if scenario.android.is_some() {
                tools.push("ssh");
            }
            // The gradle build (java) and adb belong to the build owner; a
            // handoff-mode allocation only claims the device lock.
            if !handoff {
                tools.push("java");
            }
        }
    }
    let mut missing = missing_tools(runner, &tools);
    if scenario.platform == Platform::Android && !handoff {
        missing.extend(missing_android_sdk(android_home));
    }
    prereqs_result(missing)?;
    // pnpm has its own probe for this.
    if manager == Manager::Npm {
        if let Err(reason) = runner.private_terminal() {
            return Err(crate::adapters::pnpm::no_terminal("prereqs", manager, &reason));
        }
    }
    Ok(())
}

// Installed-app mode runs no pnpm, Metro or build, so it needs only these tools.
pub(crate) fn check_installed_prereqs(
    runner: &mut dyn Runner,
    platform: Platform,
    android_home: Option<&str>,
) -> Result<(), Failure> {
    let mut missing = match platform {
        Platform::Ios => missing_tools(runner, &["git", "node", "ps", "xcrun"]),
        Platform::Android => missing_tools(runner, &["git", "node", "ps"]),
    };
    if platform == Platform::Android {
        missing.extend(missing_android_sdk(android_home));
    }
    prereqs_result(missing)
}

fn missing_tools(runner: &mut dyn Runner, tools: &[&str]) -> Vec<String> {
    tools
        .iter()
        .filter(|tool| {
            !runner
                .run(&CmdSpec::new("which", "/usr/bin/which", &[**tool], 10))
                .ok()
        })
        .map(|tool| tool.to_string())
        .collect()
}

fn prereqs_result(missing: Vec<String>) -> Result<(), Failure> {
    if missing.is_empty() {
        Ok(())
    } else {
        Err(Failure::new(
            "prereqs",
            FailureCode::PrereqMissing,
            format!("missing prerequisites: {}", missing.join(", ")),
            "install the missing tools, then re-run prepare",
        ))
    }
}

pub(crate) fn missing_android_sdk(android_home: Option<&str>) -> Option<String> {
    match android_home {
        Some(home) if android::adb_path(home).is_file() => None,
        Some(home) => Some(format!("adb (not at {}/platform-tools/adb)", home)),
        None => Some("ANDROID_HOME env var".to_string()),
    }
}

pub(crate) fn check_port_free(runner: &mut dyn Runner, port: u16) -> Result<(), Failure> {
    let output = runner.run(&metro::port_owner_spec(port));
    match metro::parse_port_owner(&output) {
        metro::PortOwners::Free => Ok(()),
        metro::PortOwners::Owned(pid) => Err(Failure::new(
            "prereqs",
            FailureCode::MetroPortOccupied,
            format!("metro port {port} is already owned by pid {pid}"),
            "pick a different metro.port in the scenario or stop the foreign listener yourself",
        )),
        metro::PortOwners::Multiple => Err(Failure::new(
            "prereqs",
            FailureCode::MetroPortOccupied,
            format!("metro port {port} has multiple listeners"),
            "pick a different metro.port in the scenario",
        )),
        metro::PortOwners::Unknown => Err(Failure::new(
            "prereqs",
            FailureCode::PrereqMissing,
            format!(
                "cannot determine metro port {port} state: {}",
                output.summary()
            ),
            "ensure lsof works on this host, then re-run prepare",
        )),
    }
}

// `adb reverse` answers for the port only after the install, so the run looks at the device first, and changes
// nothing on it. A look that proves nothing goes on: the mapping itself still refuses a held port.
pub(crate) fn check_device_metro_port(ctx: &mut Ctx) -> Result<(), Failure> {
    let (adb, serial, server_port) = ctx.record.resources.adb_endpoint().expect("allocated");
    let held = android::read_held_ports(ctx.runner, &adb, server_port, &serial);
    let port = qaren_metro_port(&ctx.record.scenario);
    if held.holder(port).is_some() {
        return Err(device_metro_port_held(ctx, "preflight", &held));
    }
    if !held.complete {
        ctx.notes.push((
            "device_metro_port".into(),
            "unknown before the build; proceeding".into(),
        ));
    }
    Ok(())
}

fn device_metro_port_held(ctx: &mut Ctx, phase: &str, held: &android::HeldPorts) -> Failure {
    let (adb, serial, server_port) = ctx.record.resources.adb_endpoint().expect("allocated");
    let port = qaren_metro_port(&ctx.record.scenario);
    let mappings = ctx
        .runner
        .run(&android::adb_reverse_list_spec(&adb, server_port, &serial));
    if mappings.ok() && android::reverse_names(&mappings.stdout, &format!("tcp:{port}")) {
        return device_metro_port_mapped(phase, &serial, port);
    }
    let holder = match held.holder(port) {
        Some(uid) => {
            let listed =
                ctx.runner
                    .run(&android::pm_list_uid_spec(&adb, server_port, &serial, uid));
            let packages = android::parse_uid_packages(&listed.stdout);
            match packages.len() {
                0 => format!("a process with uid {uid}"),
                1..=3 => format!("a process with uid {uid} ({})", packages.join(", ")),
                more => format!(
                    "a process with uid {uid} ({} and {} more packages)",
                    packages[0],
                    more - 1
                ),
            }
        }
        None => "a process QaReN could not read".to_string(),
    };
    let key = match ctx.verb {
        "prepare" => "metro.port in the scenario",
        _ => "metroPort in the config file",
    };
    let next = match free_metro_port_above(ctx, port, held) {
        Some(free) => format!(
            "set {key} to {free}, which is free on the device and on this computer, then re-run"
        ),
        None => format!(
            "set {key} to a port that is free on the device and on this computer, then re-run"
        ),
    };
    metro_port_held(
        phase,
        format!("port {port}, the Metro port of this run, is already in use on {serial} by {holder}; the app reaches Metro through that port of the device, and QaReN does not stop what holds it"),
        next,
    )
}

fn device_metro_port_mapped(phase: &str, serial: &str, port: u16) -> Failure {
    metro_port_held(
        phase,
        format!("tcp:{port} is already reversed on {serial} by something else; qaren does not take it over"),
        format!("remove that mapping (adb -s {serial} reverse --remove tcp:{port}) or choose another Metro port, then re-run"),
    )
}

fn metro_port_held(phase: &str, detail: String, next: String) -> Failure {
    let mut failure = Failure::new(phase, FailureCode::DeviceBusy, detail, next);
    failure.subreason = Some(android::METRO_PORT_HELD.to_string());
    failure
}

const METRO_PORT_SUGGESTIONS: u16 = 5;

fn free_metro_port_above(ctx: &mut Ctx, port: u16, held: &android::HeldPorts) -> Option<u16> {
    if !held.complete {
        return None;
    }
    (1..=METRO_PORT_SUGGESTIONS)
        .filter_map(|step| port.checked_add(step))
        .filter(|next| held.holder(*next).is_none())
        .find(|next| {
            let owner = ctx.runner.run(&metro::port_owner_spec(*next));
            metro::parse_port_owner(&owner) == metro::PortOwners::Free
        })
}

fn load_cache_state(
    repo_root: &Path,
    platform: &str,
    app_id: &str,
    fingerprint: &str,
    notes: &mut Vec<(String, String)>,
) -> (StateStatus, Option<String>) {
    let state = buildplan::load_state(repo_root, platform, app_id);
    if platform != "android" {
        return (state, None);
    }
    let (state, source, evidence) = match state {
        StateStatus::Loaded(_) => (state, "recorded".into(), None),
        StateStatus::Invalid(_) => (state, "invalid".into(), None),
        StateStatus::Missing => match buildplan::reconstruct_android_state(
            repo_root,
            app_id,
            fingerprint,
        ) {
            buildplan::Reconstruction::Rebuilt { state, record } => (
                StateStatus::Loaded(state),
                "reconstructed".into(),
                Some(format!(
                    "native cache state was missing; rebuilt in memory from the artifact record {}",
                    record.display()
                )),
            ),
            buildplan::Reconstruction::NotApplied(reason) => (
                StateStatus::Missing,
                format!("missing ({reason})"),
                Some(format!(
                    "no artifact record beside a retained APK proves this fingerprint: {reason}"
                )),
            ),
        },
    };
    notes.push(("native_cache_state_source".into(), source));
    (state, evidence)
}

fn note_cache_ignore(repo_root: &Path, notes: &mut Vec<(String, String)>) {
    if let Err(e) = buildplan::ensure_cache_ignored(repo_root) {
        notes.push((
            "native_cache_ignore".into(),
            format!("not written: {:?}", e.kind()),
        ));
    }
}

pub(crate) fn plan_build(ctx: &mut Ctx) -> Result<BuildPlan, Failure> {
    if ctx.record.scenario.platform == Platform::Android {
        ctx.record.runtime_version = Some(crate::expo_updates::RuntimeVersion::android());
    }
    let platform = platform_dir(ctx.record.scenario.platform);
    let repo_root = ctx.record.candidate.repo_root.clone();
    let project_root = ctx.record.candidate.project_root.clone();
    let fp = fingerprint::compute_with(
        ctx.runner,
        &repo_root,
        &project_root,
        platform,
        ctx.record.candidate.package_manager,
    )?
        .with_ios_workspace(ctx.record.scenario.build.ios_workspace.as_ref())
        .with_android_abi(device_abi(ctx).as_deref());
    record_fingerprint_timings(ctx, "plan", &fp);
    let (state, state_evidence) = load_cache_state(
        &repo_root,
        platform,
        &ctx.record.candidate.app_id,
        &fp.value,
        &mut ctx.notes,
    );
    note_cache_ignore(&repo_root, &mut ctx.notes);
    if let Some(compiler) = &fp.ios_compiler {
        ctx.ios_generated_native = !fp.native_dir_in_candidate;
        ctx.ios_observation = Some(crate::ios_toolchain::inspect(
            ctx.runner,
            &project_root,
            compiler.clone(),
        ));
        ctx.note_toolchain(crate::ios_toolchain::Linkage::inspect(&project_root).expo);
    }
    let store = cached_artifact(
        &ctx.native_cache_root,
        platform,
        &ctx.record.candidate.app_id,
        &fp,
        &state,
        &mut ctx.notes,
    )?;
    ctx.native_store_entry = if store.is_some() && platform == "ios" {
        let root = buildplan::open_native_store_root(&ctx.native_cache_root, false)
            .map_err(cache_root_failure)?
            .ok_or_else(|| cache_root_failure("native cache root: unavailable".into()))?;
        let dir = buildplan::store_dir(
            &ctx.native_cache_root,
            platform,
            &ctx.record.candidate.app_id,
            &fp.value,
        );
        root.entry(
            dir.strip_prefix(&ctx.native_cache_root)
                .expect("store child"),
            false,
        )
        .map_err(cache_root_failure)?
    } else {
        None
    };
    ctx.notes.extend(fingerprint_notes(&fp));
    let mut plan = buildplan::decide(&build_decision_inputs(ctx, &fp), &state, store);
    if let Some(evidence) = state_evidence {
        plan.evidence.insert(0, OutputText::from_output(&evidence));
    }
    ctx.plan_fingerprint = Some(fp);
    Ok(plan)
}

fn build_decision_inputs<'a>(
    ctx: &'a Ctx,
    fp: &'a NativeFingerprint,
) -> buildplan::DecisionInputs<'a> {
    let platform = platform_dir(ctx.record.scenario.platform);
    let candidate = &ctx.record.candidate;
    buildplan::DecisionInputs {
        platform,
        app_id: &candidate.app_id,
        worktree_root: &candidate.repo_root,
        candidate_sha: &candidate.git_sha,
        fingerprint: &fp.value,
        fingerprint_parts: &fp.parts,
        fingerprint_complete: fp.complete,
        incompleteness: &fp.incompleteness,
        expo_unavailable: fp.expo_unavailable.as_deref(),
        scheme: ctx.record.scenario.candidate.dev_client_scheme.as_deref(),
        force_clean: ctx.record.scenario.build.strategy == BuildStrategy::Clean,
        native_dir_exists: candidate.project_root.join(platform).is_dir(),
        native_dir_in_candidate: fp.native_dir_in_candidate,
    }
}

// A former lock holder may have regenerated the dir since planning. Reuse installs a
// verified artifact without reading that dir. Before compiling in it, reprove provenance.
fn revalidate_generated_dir_plan(ctx: &mut Ctx) -> Result<Option<BuildPlan>, Failure> {
    let Some(plan) = &ctx.record.build else {
        return Ok(None);
    };
    if plan.decision != BuildDecision::Incremental {
        return Ok(None);
    }
    let fp = ctx.plan_fingerprint.as_ref().expect("fingerprint planned");
    let inputs = build_decision_inputs(ctx, fp);
    if inputs.native_dir_in_candidate || !inputs.native_dir_exists {
        return Ok(None);
    }
    let state = buildplan::load_state(inputs.worktree_root, inputs.platform, inputs.app_id);
    let mut refreshed = buildplan::decide(&inputs, &state, None);
    if !refreshed.regenerate_native_dir {
        return Ok(None);
    }
    refreshed
        .evidence
        .push(crate::redact::OutputText::from_output(
            "generated native dir compatibility was lost before the build lock was acquired",
        ));
    ctx.record.build = Some(refreshed.clone());
    ctx.save()?;
    Ok(Some(refreshed))
}

fn record_fingerprint_timings(ctx: &mut Ctx, prefix: &str, fp: &NativeFingerprint) {
    let timings = &fp.timings;
    for (part, ms) in [
        ("total", Some(timings.total_ms)),
        ("list", Some(timings.list_ms)),
        ("expo", timings.expo_ms),
        ("toolchain", Some(timings.toolchain_ms)),
        ("hash", Some(timings.hash_ms)),
    ] {
        if let Some(ms) = ms {
            ctx.timings.push((format!("{prefix}_fp_{part}"), ms));
        }
    }
}

fn cache_root_failure(reason: String) -> Failure {
    Failure::new(
        "build_decision",
        FailureCode::PrereqMissing,
        reason,
        format!(
            "{}; `qaren doctor` names the folder and its fix",
            buildplan::NATIVE_ROOT_FIX
        ),
    )
}

// Every iOS build decision reads the store, so a folder it cannot use stops the run before the run
// installs packages or takes a device.
pub(crate) fn check_cache_root(store_root: &Path) -> Result<(), Failure> {
    match buildplan::open_native_store_root(store_root, false) {
        Ok(_) => Ok(()),
        Err(reason) => Err(Failure {
            phase: "prereqs".into(),
            ..cache_root_failure(reason)
        }),
    }
}

fn cached_artifact(
    store_root: &Path,
    platform: &str,
    app_id: &str,
    fp: &NativeFingerprint,
    state: &StateStatus,
    notes: &mut Vec<(String, String)>,
) -> Result<Option<(StoreRecord, ArtifactStatus)>, Failure> {
    if platform != "ios" {
        let StateStatus::Loaded(s) = state else {
            return Ok(None);
        };
        let Some(artifact) = s.artifact.clone().filter(|_| s.fingerprint == fp.value) else {
            return Ok(None);
        };
        let status = verify_artifact(&artifact);
        return Ok(Some((
            StoreRecord {
                artifact,
                built_at: s.built_at.clone(),
                candidate_sha: s.candidate_sha.clone(),
            },
            status,
        )));
    }
    let root = buildplan::open_native_store_root(store_root, false).map_err(cache_root_failure)?;
    let Some(root) = root.filter(|_| fp.complete) else {
        return Ok(None);
    };
    let dir = buildplan::store_dir(store_root, platform, app_id, &fp.value);
    let read: Result<Option<(StoreRecord, ArtifactStatus)>, String> = (|| {
        let Some(entry) = root.entry(dir.strip_prefix(store_root).expect("store child"), false)?
        else {
            return Ok(None);
        };
        let Some(record) = buildplan::load_store_record(&entry)? else {
            return Ok(None);
        };
        let status = entry.artifact_status(&record.artifact)?;
        Ok(Some((record, status)))
    })();
    match read {
        Ok(record) => Ok(record),
        Err(reason) => {
            notes.push(("native_store".into(), format!("ignored: {reason}")));
            Ok(None)
        }
    }
}

// Hash-only parts and closed-template Expo outcomes; never raw config or incompleteness reasons.
fn fingerprint_notes(fp: &fingerprint::NativeFingerprint) -> Vec<(String, String)> {
    let parts = fp
        .parts
        .iter()
        .map(|(part, hash)| format!("{part}={hash}"))
        .collect::<Vec<_>>()
        .join(" ");
    let mut notes = vec![
        ("fingerprint_parts".to_string(), parts),
        ("fingerprint_complete".to_string(), fp.complete.to_string()),
    ];
    if let Some(ms) = fp.timings.expo_ms {
        notes.push(("expo_fingerprint_ms".to_string(), ms.to_string()));
    }
    if let Some(reason) = &fp.expo_unavailable {
        notes.push(("expo_fingerprint_unavailable".to_string(), reason.clone()));
    }
    notes
}

fn verify_artifact(artifact: &CachedArtifact) -> ArtifactStatus {
    if !artifact.path.exists() {
        return ArtifactStatus::MissingFile;
    }
    match buildplan::hash_artifact(&artifact.path) {
        Ok(hash) if hash == artifact.sha256 => ArtifactStatus::Verified,
        Ok(_) => ArtifactStatus::Mismatch,
        Err(_) => ArtifactStatus::Mismatch,
    }
}

// None on iOS: Xcode's output goes outside the project on both build routes, while `pod install` keeps files in
// ios/build that the Pods project compiles, and the build does not write them back in time. Which folders it uses
// there changes between React Native versions, so none of them is picked out for removal.
fn native_build_output_dirs(platform: &str) -> &'static [&'static str] {
    match platform {
        "ios" => &[],
        _ => &["android/build", "android/app/build", "android/.gradle"],
    }
}

fn native_prebuild_spec(
    project_root: &Path,
    platform: &str,
    build_seconds: u64,
    registry_auth_env: &[String],
) -> CmdSpec {
    CmdSpec::new(
        "expo-prebuild",
        "pnpm",
        &[
            "exec",
            "expo",
            "prebuild",
            "--platform",
            platform,
            "--clean",
        ],
        build_seconds,
    )
    .without_pnpm_install()
    .cwd(project_root)
    .env_remove("CI")
    .env("EXPO_NO_TELEMETRY", "1")
    .registry_auth_env(registry_auth_env)
}

pub(crate) fn run_clean_preparation(ctx: &mut Ctx, plan: &BuildPlan) -> Result<(), Failure> {
    ensure_running(ctx.runner, "build")?;
    let platform = platform_dir(ctx.record.scenario.platform);
    let project_root = ctx.record.candidate.project_root.clone();
    let appeared_while_waiting = !plan.regenerate_native_dir
        && ctx
            .plan_fingerprint
            .as_ref()
            .is_some_and(|fp| !fp.native_dir_in_candidate)
        && project_root.join(platform).is_dir();
    if plan.regenerate_native_dir || appeared_while_waiting {
        if appeared_while_waiting {
            ctx.record
                .build
                .as_mut()
                .expect("build planned")
                .regenerate_native_dir = true;
            ctx.save()?;
        }
        withdraw_generated_dir(ctx, platform)?;
        let spec = crate::package_manager::app_cli_spec(
            native_prebuild_spec(
                &project_root,
                platform,
                build_seconds_left(ctx),
                &ctx.record.scenario.deps.registry_auth_env,
            ),
            ctx.record.candidate.manager(),
            &project_root,
        )?;
        note_build_policy(ctx, &spec.label, "none");
        run_finite_build(ctx, &spec, BuildWork::Prebuild)?;
        ctx.notes.push((
            "clean_preparation".to_string(),
            format!("deleted and regenerated the generated {platform}/ dir, including its installed native dependencies and build outputs, via expo prebuild --clean"),
        ));
        return Ok(());
    }
    // A git-visible native dir is candidate input and is never deleted; clean
    // means dropping the derived build outputs inside it.
    let mut removed = Vec::new();
    for rel in native_build_output_dirs(platform) {
        let path = project_root.join(rel);
        if !path.exists() {
            continue;
        }
        ensure_running(ctx.runner, "build")?;
        std::fs::remove_dir_all(&path).map_err(|e| {
            Failure::new(
                "build",
                FailureCode::BuildFailed,
                format!("cannot remove build output {}: {e}", path.display()),
                "fix the build directory permissions, then re-run prepare",
            )
        })?;
        removed.push(rel.to_string());
    }
    ctx.notes.push((
        "clean_preparation".to_string(),
        if platform == "ios" && project_root.join(platform).is_dir() {
            "kept ios/ as it is, including anything pod install prepared in ios/build".to_string()
        } else if removed.is_empty() {
            "no build outputs existed to remove".to_string()
        } else {
            format!("removed build outputs: {}", removed.join(", "))
        },
    ));
    Ok(())
}

fn withdraw_generated_dir(ctx: &mut Ctx, platform: &str) -> Result<(), Failure> {
    let repo_root = ctx.record.candidate.repo_root.clone();
    let app_id = ctx.record.candidate.app_id.clone();
    let Err(e) = buildplan::withdraw_generated_dir(&repo_root, platform, &app_id) else {
        return Ok(());
    };
    let path = buildplan::state_path(&repo_root, platform, &app_id);
    let removal = match std::fs::remove_file(&path) {
        Ok(()) => None,
        Err(removal) if removal.kind() == std::io::ErrorKind::NotFound => None,
        Err(removal) => Some(removal),
    };
    let outcome = match &removal {
        None => "removed the native cache state instead".to_string(),
        Some(removal) => format!("the state could not be removed either: {removal}"),
    };
    let detail =
        format!("could not withdraw the generated {platform}/ dir's provenance: {e}; {outcome}");
    ctx.notes
        .push(("native_cache_state_withdrawal".to_string(), detail));
    // iOS continues with the outcome note. Its reuse ignores this record's provenance
    // and it has no ABI-only decision that could trust a stale generated directory.
    if platform == "android" && removal.is_some() {
        let mut failure = Failure::new(
            "build",
            FailureCode::BuildFailed,
            "QaReN could not update its native build record for this worktree, so it did not regenerate android/ and did not build.",
            "Make `.qaren/native-cache` in this worktree writable for this user, or remove it, then run again.",
        );
        failure.subreason = Some(ANDROID_CACHE_WITHDRAWAL_FAILED.to_string());
        return Err(failure);
    }
    Ok(())
}

fn record_listen_exposure(ctx: &mut Ctx, port: u16, owner: i32, pgid: i32) -> u64 {
    let run_dir = RunRecord::run_dir(&ctx.runs_root, &ctx.record.run_id);
    let started = ctx.runner.monotonic_ms();
    let (seen, listeners) = metro::listen_exposure(ctx.runner, port);
    let wider = (seen == metro::Exposure::Wider).then(|| {
        let deadline = started + metro::LISTEN_DIAGNOSIS_MS;
        metro::wider_listener(ctx.runner, &listeners, owner, pgid, deadline)
    });
    let read_ms = ctx.runner.monotonic_ms().saturating_sub(started);
    ctx.record.metro_bind = Some(match seen {
        metro::Exposure::Loopback => MetroBind::V4,
        metro::Exposure::Wider => MetroBind::V4Wide,
        metro::Exposure::Unread => MetroBind::V4Unread,
    });
    let cause = match wider {
        None => None,
        Some(metro::WiderListener::Metro) if crate::metro_listen_pin::applied(&run_dir) => {
            Some("pin-loaded")
        }
        Some(metro::WiderListener::Metro) => Some("pin-not-loaded"),
        Some(metro::WiderListener::OtherProcess) => Some("other-process"),
        Some(metro::WiderListener::Unattributed) => Some("unattributed"),
    };
    if let Some(cause) = cause {
        ctx.notes.push(("metro_bind_exposure".into(), cause.into()));
    }
    read_ms
}

fn spawn_metro_only(ctx: &mut Ctx, listen: metro::Listen) -> Result<(), Failure> {
    let port = qaren_metro_port(&ctx.record.scenario);
    let project_root = ctx.record.candidate.project_root.clone();
    let run_dir = RunRecord::run_dir(&ctx.runs_root, &ctx.record.run_id);
    let ios = ctx.record.scenario.platform == Platform::Ios;
    let runtime_pin = if ios {
        crate::expo_updates::write_preload(&run_dir, &project_root)
    } else {
        None
    };
    let listen_pin = if listen == metro::Listen::AllPinned {
        None
    } else {
        match crate::metro_listen_pin::write(&run_dir, port) {
            Some(path) => Some(path),
            None => {
                ctx.notes.push((
                    "metro_listen_pin".into(),
                    "not written; Metro starts without it".into(),
                ));
                None
            }
        }
    };
    let mut preloads = Vec::new();
    if let Some(path) = runtime_pin.as_deref() {
        preloads.push(path);
    }
    if let Some(path) = listen_pin.as_deref() {
        preloads.push(path);
    }
    let inherited = ctx.runner.env_var("NODE_OPTIONS");
    let manager = ctx.record.candidate.manager();
    // Metro starts with this answer and runs the app's own code, so the read is given no registry variable: npm would
    // write its value into the answer.
    let options = crate::package_manager::node_options_spec(manager, &project_root);
    let output = ctx.runner.run_private(&options, &[]);
    let read = (output.exit_code() == Some(0)
        && !output.timed_out()
        && ctx.runner.cancellation().is_none())
    .then(|| metro::parse_pnpm_node_options(output.stdout()))
    .flatten();
    if read.is_none() {
        let key = match manager {
            Manager::Pnpm => "pnpm_node_options",
            Manager::Npm => "npm_node_options",
        };
        ctx.notes.push((
            key.into(),
            "effective configuration unavailable or unreadable; inherited NODE_OPTIONS used".into(),
        ));
    }
    let configured = read.flatten();
    let mut spec = crate::package_manager::app_cli_spec(
        metro::start_spec(
            &project_root,
            port,
            listen,
            metro::expo_online(ctx.runner),
            &preloads,
            configured.as_deref().or(inherited.as_deref()),
        ),
        manager,
        &project_root,
    )?;
    if ctx.mock_launch.is_some() {
        spec.withhold_log = true;
    }
    // The restart writes its own log, so the first Metro's log is kept.
    let metro_log = run_dir
        .join("logs")
        .join(if listen == metro::Listen::AllPinned {
            "metro-restart.log"
        } else {
            "metro.log"
        });
    ensure_running(ctx.runner, "build")?;
    let spec = spec.held();
    let spawned = ctx.runner.spawn_group(&spec, &metro_log).map_err(|e| {
        Failure::new(
            "build",
            FailureCode::BuildFailed,
            format!("cannot spawn {}: {e}", spec.rendered()),
            format!(
                "check {}/expo availability, run qaren cleanup, then retry prepare",
                manager.name()
            ),
        )
    })?;
    if listen == metro::Listen::AllPinned {
        ctx.notes.push((
            "metro_bind_recovery".into(),
            "restarted-all-interfaces".into(),
        ));
    }
    let pid = spawned.pid;
    let identity = capture_pid_identity(ctx.runner, pid);
    ctx.record.resources.metro = Some(MetroResource {
        port,
        endpoint: format!("http://127.0.0.1:{port}"),
        spawned,
        identity: identity.clone(),
        log: metro_log.clone(),
    });
    ctx.record.phase = Phase::Building;
    ctx.save()?;
    // Only now: a Metro that ran before the save would outlive a killed qaren with no record to name it.
    if identity.is_none() || ctx.runner.start_held(pid).is_err() {
        return Err(Failure::new(
            "build",
            FailureCode::BuildFailed,
            format!("metro exited immediately; see {}", metro_log.display()),
            format!(
                "inspect the log, then qaren cleanup {} --json",
                ctx.record.run_id
            ),
        )
        .with_log(&metro_log));
    }
    Ok(())
}

// Metro and `expo run:android` are only watched, so their exit is asked for here, and left for cleanup to collect.
fn refuse_stopped_start(ctx: &mut Ctx, metro: &MetroResource) -> Result<(), Failure> {
    match ctx.runner.start_stop(metro.spawned.pid) {
        Some(stop) => Err(stop.failure("build").with_log(&metro.log)),
        None => Ok(()),
    }
}

// Ok holds the milliseconds the listener read after the answer took; the caller adds them to the
// launch budget, because that read is a diagnosis and must not shorten the launch.
fn wait_metro_responding(ctx: &mut Ctx) -> Result<u64, Failure> {
    let deadline = ctx.runner.monotonic_ms() + ctx.record.scenario.deadlines.build_seconds * 1000;
    let mut restarted = false;
    loop {
        ensure_running(ctx.runner, "build")?;
        // Read every turn: after the restart the recorded Metro is the second one.
        let metro_resource = ctx.record.resources.metro.clone().expect("metro spawned");
        let identity = metro_resource.identity.clone().expect("identity captured");
        if probe_pid_identity(ctx.runner, &identity) == PidLiveness::Dead {
            refuse_stopped_start(ctx, &metro_resource)?;
            return Err(Failure::new(
                "build",
                FailureCode::BuildFailed,
                format!("metro exited; see {}", metro_resource.log.display()),
                format!(
                    "inspect the log, then qaren cleanup {} --json",
                    ctx.record.run_id
                ),
            )
            .with_log(&metro_resource.log));
        }
        let port_output = ctx.runner.run(&metro::port_owner_spec(metro_resource.port));
        let owner = match metro::parse_port_owner(&port_output) {
            metro::PortOwners::Owned(pid)
                if metro::pgid_of(ctx.runner, pid) == Some(metro_resource.spawned.pgid) =>
            {
                Some(pid)
            }
            metro::PortOwners::Multiple => metro::owner_among_listeners(
                ctx.runner,
                metro_resource.port,
                metro_resource.spawned.pgid,
                deadline,
            ),
            _ => None,
        };
        if let Some(owner) = owner {
            if ctx.record.scenario.platform != Platform::Ios {
                if metro::metro_responding(ctx.runner, metro_resource.port) {
                    let read_ms = record_listen_exposure(
                        ctx,
                        metro_resource.port,
                        owner,
                        metro_resource.spawned.pgid,
                    );
                    ctx.save()?;
                    ensure_running(ctx.runner, "build")?;
                    return Ok(read_ms);
                }
            } else {
                let (seen, class) =
                    metro::observe_bind(ctx.runner, metro_resource.port, Some(owner));
                match class {
                    metro::BindClass::V4 => {
                        let read_ms = if restarted {
                            ctx.record.metro_bind = Some(MetroBind::V4AfterRestart);
                            0
                        } else {
                            record_listen_exposure(
                                ctx,
                                metro_resource.port,
                                owner,
                                metro_resource.spawned.pgid,
                            )
                        };
                        ctx.save()?;
                        ensure_running(ctx.runner, "build")?;
                        return Ok(read_ms);
                    }
                    metro::BindClass::V6Only if !restarted => {
                        restart_metro_on_all_interfaces(ctx, &metro_resource, &seen.listeners)?;
                        restarted = true;
                    }
                    metro::BindClass::V6Only => {
                        ctx.record.metro_bind = Some(MetroBind::V6Only);
                        ctx.save()?;
                        return Err(ipv6_only_refusal(
                            ctx.record.candidate.manager(),
                            metro_resource.port,
                            &seen.listeners,
                            "QaReN restarted its Metro once on all interfaces",
                        ));
                    }
                    metro::BindClass::Pending | metro::BindClass::Inconclusive => {}
                }
            }
        }
        if ctx.runner.monotonic_ms() >= deadline {
            if ctx.record.scenario.platform == Platform::Ios {
                ctx.record.metro_bind = Some(MetroBind::Inconclusive);
            }
            // After a restart in this turn the recorded log is the second Metro's.
            let log = ctx
                .record
                .resources
                .metro
                .as_ref()
                .map_or(metro_resource.log, |metro| metro.log.clone());
            return Err(Failure::new(
                "build",
                FailureCode::ReadyDeadlineExceeded,
                format!("metro did not become ready in time; see {}", log.display()),
                format!(
                    "inspect the log, then qaren cleanup {} --json",
                    ctx.record.run_id
                ),
            )
            .with_log(&log));
        }
        ctx.runner.sleep(Duration::from_secs(2));
    }
}

// The one recovery from a [::1]-only Metro: stop it through the group stop and start it again on all
// interfaces. The caller's deadline still applies.
fn restart_metro_on_all_interfaces(
    ctx: &mut Ctx,
    first: &MetroResource,
    listeners: &metro::Listeners,
) -> Result<(), Failure> {
    // Recorded first, so a restart that cannot stop or start a Metro still names why it was tried.
    ctx.record.metro_bind = Some(MetroBind::V6Only);
    let stopped = super::cleanup::cleanup_process_group(
        ctx.runner,
        first.identity.as_ref(),
        first.spawned.pgid,
        Some(first.port),
    );
    if !stopped.clean() {
        ctx.save()?;
        return Err(ipv6_only_refusal(
            ctx.record.candidate.manager(),
            first.port,
            listeners,
            "the first Metro could not be stopped",
        ));
    }
    ctx.record.resources.metro = None;
    ctx.save()?;
    ensure_running(ctx.runner, "build")?;
    spawn_metro_only(ctx, metro::Listen::AllPinned)
}

// The listener forms carry only loopback forms, `*` and `other`, never another address.
fn ipv6_only_refusal(
    manager: Manager,
    port: u16,
    listeners: &metro::Listeners,
    tried: &str,
) -> Failure {
    Failure::new(
        "build",
        FailureCode::MetroBindIpv6Only,
        format!(
            "Metro answered on [::1]:{port} and never on 127.0.0.1:{port}, which QaReN and the dev client use; listeners seen: {}; {tried}",
            metro::listener_forms(listeners, port)
        ),
        match manager {
            Manager::Pnpm => "check whether the project sets Node's DNS result order (its Metro configuration, NODE_OPTIONS, or a pnpm node-options setting), then run again",
            Manager::Npm => "check whether the project sets Node's DNS result order (its Metro configuration, NODE_OPTIONS, or an npm node-options setting), then run again",
        },
    )
}

const IOS_SUBSTAGES: [&str; 6] = [
    "install_cached",
    "metro_ready",
    "dev_client_manifest",
    "dev_menu_defaults",
    "app_launch",
    "ready_probes",
];

// Saved for a separate `qaren status`, best effort: observation never changes the run's outcome.
fn enter_substage(ctx: &mut Ctx, next: Option<&'static str>) {
    if ctx.record.scenario.platform != Platform::Ios {
        return;
    }
    if let Some(open) = IOS_SUBSTAGES
        .into_iter()
        .find(|s| ctx.record.substage.as_deref() == Some(*s))
    {
        crate::events::stage(open, StageState::Passed, None, None);
    }
    if let Some(next) = next {
        crate::events::stage(next, StageState::Running, None, None);
    }
    ctx.record.substage = next.map(str::to_string);
    let _ = ctx.save();
}

pub(crate) fn run_reuse_path(ctx: &mut Ctx, plan: &BuildPlan, t: u64) -> Result<(), Failure> {
    ensure_running(ctx.runner, "build")?;
    enter_substage(ctx, Some("install_cached"));
    let artifact = plan.artifact.clone().expect("reuse carries an artifact");
    let metro_port = qaren_metro_port(&ctx.record.scenario);
    let deadline = ctx.runner.monotonic_ms() + ctx.record.scenario.deadlines.build_seconds * 1000;
    match ctx.record.scenario.platform {
        Platform::Ios => {
            if plan.decision == buildplan::BuildDecision::Reuse {
                let entry = ctx.native_store_entry.as_ref().ok_or_else(|| {
                    artifact_install_failure(
                        &ctx.record.run_id,
                        &artifact,
                        "native cache entry: unavailable".into(),
                        ArtifactInstallFailure::ArtifactInvalid,
                    )
                })?;
                if !entry.check_artifact(&artifact).map_err(|reason| {
                    artifact_install_failure(
                        &ctx.record.run_id,
                        &artifact,
                        reason,
                        ArtifactInstallFailure::ArtifactInvalid,
                    )
                })? {
                    return Err(artifact_install_failure(
                        &ctx.record.run_id,
                        &artifact,
                        "artifact changed before install".into(),
                        ArtifactInstallFailure::ArtifactInvalid,
                    ));
                }
            }
            let verified = ios::verify_app(
                ctx.runner,
                &artifact.path,
                &ctx.record.candidate.app_id,
                ctx.record
                    .scenario
                    .candidate
                    .dev_client_scheme
                    .as_deref()
                    .expect("scheme validated"),
            )
            .map_err(|reason| {
                artifact_install_failure(
                    &ctx.record.run_id,
                    &artifact,
                    reason,
                    ArtifactInstallFailure::ArtifactInvalid,
                )
            })?;
            if verified.sha256 != artifact.sha256 || verified.kind != artifact.kind {
                return Err(artifact_install_failure(
                    &ctx.record.run_id,
                    &artifact,
                    "artifact changed before install".into(),
                    ArtifactInstallFailure::ArtifactInvalid,
                ));
            }
            // The installed artifact is what the app compares the manifest against, never a fresh resolve.
            let embedded = crate::expo_updates::read_ios(ctx.runner, &artifact.path);
            ctx.record.runtime_version = Some(crate::expo_updates::pin(
                &RunRecord::run_dir(&ctx.runs_root, &ctx.record.run_id),
                platform_dir(Platform::Ios),
                &embedded,
            ));
            if ctx.record.resources.metro.is_none() {
                spawn_metro_only(ctx, metro::Listen::Loopback)?;
            }
            let sim = ctx
                .record
                .resources
                .ios_simulator
                .clone()
                .expect("ios allocated");
            if plan.decision == buildplan::BuildDecision::Reuse {
                ctx.native_store_entry
                    .as_ref()
                    .expect("selected entry")
                    .recheck()
                    .map_err(|reason| {
                        artifact_install_failure(
                            &ctx.record.run_id,
                            &artifact,
                            reason,
                            ArtifactInstallFailure::ArtifactInvalid,
                        )
                    })?;
            }
            if decide_continuation(ctx, plan, Some(&artifact))? {
                // simctl install would end the kept process, so it runs only when the bundle differs; the
                // custody proofs stand either way.
                if let InstallTarget::BudgetSpent = prove_sim_booted_before_install(ctx, deadline)?
                {
                    return Err(artifact_install_failure(
                        &ctx.record.run_id,
                        &artifact,
                        "preparation budget spent before the kept app was proven".into(),
                        ArtifactInstallFailure::InstallTimeout,
                    ));
                }
                require_sim_custody(ctx)?;
                ctx.notes
                    .push(("install".into(), "skipped: kept app continued".into()));
            } else {
                install_cached_ios_app(ctx, &sim.udid, &artifact, deadline)?;
            }
        }
        Platform::Android => {
            let (adb, serial, server_port) =
                ctx.record.resources.adb_endpoint().expect("allocated");
            // Decided before anything on the device changes: an install, its force-stop or the dev-button
            // preference write would each end or reset the kept app.
            let continuing = decide_continuation(ctx, plan, Some(&artifact))?;
            // The selection read can be half an hour old after a cold build: read again here.
            if ctx.record.resources.borrowed_android().is_some() {
                wake_and_unlock(ctx, &adb, server_port, &serial)?;
            }
            if continuing {
                ctx.notes
                    .push(("install".into(), "skipped: kept app continued".into()));
            } else {
                let via = install_cached_android_apk(
                    ctx,
                    &plan.fingerprint,
                    &artifact,
                    &adb,
                    server_port,
                    &serial,
                    deadline,
                    plan.decision,
                )?;
                ctx.record.resources.app_install = Some(AppInstallResource {
                    app_id: ctx.record.candidate.app_id.clone(),
                    serial: serial.clone(),
                    server_port,
                    artifact: artifact.clone(),
                    via: via.to_string(),
                    installed_at: timefmt::iso8601_utc(ctx.runner.now_epoch_ms()),
                    removal: None,
                });
            }
            // Recorded before the mutation so cleanup knows a reverse mapping
            // may exist on the device.
            ctx.record.resources.adb_reverse_port = Some(metro_port);
            ctx.save()?;
            let borrowed = ctx.record.resources.borrowed_android().is_some();
            let reverse = if borrowed {
                android::adb_reverse_no_rebind_spec(&adb, server_port, &serial, metro_port)
            } else {
                android::adb_reverse_spec(&adb, server_port, &serial, metro_port)
            };
            if !borrowed {
                ensure_running(ctx.runner, "build")?;
            }
            let executed = ctx.runner.commands_executed();
            let reversed = ctx.runner.run(&reverse);
            if borrowed && ctx.runner.commands_executed() == executed {
                // A cancelled run refuses the command unexecuted, so any
                // mapping on the port is not this run's.
                ctx.record.resources.adb_reverse_port = None;
                ctx.save()?;
                ensure_running(ctx.runner, "build")?;
            }
            if borrowed && !reversed.ok() && reverse_already_bound(&reversed) {
                // Not this run's mapping, so cleanup must never remove it.
                ctx.record.resources.adb_reverse_port = None;
                ctx.save()?;
                return Err(device_metro_port_mapped("build", &serial, metro_port));
            }
            if !reversed.ok() && reverse_port_in_use(&reversed) {
                // The device made no mapping, so cleanup has none to remove.
                ctx.record.resources.adb_reverse_port = None;
                ctx.save()?;
                let held = android::read_held_ports(ctx.runner, &adb, server_port, &serial);
                return Err(device_metro_port_held(ctx, "build", &held));
            }
            if !reversed.ok() {
                return Err(Failure::new(
                    "build",
                    FailureCode::DeviceUnavailable,
                    format!("adb reverse tcp:{metro_port}: {}", reversed.summary()),
                    format!(
                        "run qaren cleanup {} --json, then retry prepare",
                        ctx.record.run_id
                    ),
                ));
            }
        }
    }
    let t = ctx.mark("install_cached", t);

    enter_substage(ctx, Some("metro_ready"));
    if ctx.record.resources.metro.is_none() {
        let listen = if ctx.record.scenario.platform == Platform::Ios {
            metro::Listen::Loopback
        } else {
            metro::Listen::Default
        };
        spawn_metro_only(ctx, listen)?;
    }
    let deadline = deadline + wait_metro_responding(ctx)?;
    let t = ctx.mark("metro_ready", t);

    enter_substage(ctx, Some("dev_client_manifest"));
    warm_dev_client_manifest(ctx, metro_port, deadline)?;
    let continuing = ctx
        .record
        .continuation
        .as_ref()
        .is_some_and(|c| c.state == crate::continuation::State::Continued);
    let launch = match ctx.record.scenario.platform {
        Platform::Ios => {
            reprove_borrowed_prepare(ctx, Some(deadline))?;
            let sim = ctx
                .record
                .resources
                .ios_simulator
                .clone()
                .expect("ios allocated");
            if ctx.lane_owned {
                enter_substage(ctx, Some("lane_normalize"));
                normalize_lane(ctx, &sim.udid, deadline)?;
            }
            if continuing {
                // Dev-menu defaults are read at the next launch, and the kept app is not launched again.
                ios::foreground_spec(&sim.udid, &ctx.record.candidate.app_id)
            } else {
                enter_substage(ctx, Some("dev_menu_defaults"));
                let defaults = ios::devmenu_defaults_specs(&sim.udid, &ctx.record.candidate.app_id);
                let mut failed = 0;
                let mut attempts = 0;
                for spec in &defaults {
                    let output =
                        run_launch_command(ctx, spec, deadline, &mut attempts, &mut |_| false)?;
                    if output.timed_out {
                        return Err(launch_failure(
                            "dev-menu defaults",
                            &output,
                            crate::core::host_load_1m(),
                            attempts,
                            &ctx.record.run_id,
                        ));
                    }
                    failed += usize::from(!output.ok());
                }
                if failed > 0 {
                    ctx.notes
                        .push(("dev_menu_defaults".to_string(), "unconfirmed".to_string()));
                }
                ios::launch_spec_with_mock(
                    &sim.udid,
                    &ctx.record.candidate.app_id,
                    metro_port,
                    ctx.mock_launch.as_ref(),
                )
            }
        }
        Platform::Android if continuing => {
            // The launch URL would load a new bundle into the kept process, so the launcher event alone brings it
            // forward, and no URL is passed on: the core's one restart cannot fire either.
            let (adb, serial, server_port) =
                ctx.record.resources.adb_endpoint().expect("allocated");
            android::launcher_launch_spec(&adb, server_port, &serial, &ctx.record.candidate.app_id)
        }
        Platform::Android => {
            let scheme = ctx
                .record
                .scenario
                .candidate
                .dev_client_scheme
                .as_deref()
                .expect("reuse was decided with a scheme");
            let url = devclient::launch_url(scheme, metro_port);
            ctx.android_launch_url = Some(url.clone());
            let (adb, serial, server_port) =
                ctx.record.resources.adb_endpoint().expect("allocated");
            hide_android_dev_button(ctx, &adb, server_port, &serial, deadline)?;
            android::am_start_deeplink_spec_with_mock(
                &adb,
                server_port,
                &serial,
                &url,
                &ctx.record.candidate.app_id,
                ctx.mock_launch.as_ref(),
            )
        }
    };
    let mut launch = launch;
    if ctx.mock_launch.is_some() {
        launch.withhold_log = true;
    }
    let mut attempts = 0;
    let mut proven = false;
    let ios_udid = matches!(ctx.record.scenario.platform, Platform::Ios).then(|| {
        ctx.record
            .resources
            .ios_simulator
            .clone()
            .expect("ios allocated")
            .udid
    });
    let app_id = ctx.record.candidate.app_id.clone();
    let watch = AppWatch {
        launched_ms: ctx.runner.monotonic_ms(),
        launched_epoch_ms: ctx.runner.now_epoch_ms(),
        // simctl launch returns only once the process exists; am start returns before it does.
        first_pid_grace_ms: if ios_udid.is_some() {
            0
        } else {
            ANDROID_FIRST_PID_GRACE_MS
        },
        downs: 0,
    };
    ctx.app_launched_ms = Some(watch.launched_epoch_ms);
    enter_substage(ctx, Some("app_launch"));
    if continuing {
        // The kept app loaded its bundle in the earlier run, so no request is expected since this launch.
        ctx.bundle_requests_at_launch = None;
    } else if matches!(ctx.record.scenario.platform, Platform::Ios) {
        ctx.bundle_requests_at_launch =
            ctx.record
                .resources
                .metro
                .as_ref()
                .map(|metro| LaunchCounts {
                    requests: crate::exec::log::read_bundle_requests(&metro.log).unwrap_or(0),
                    outcomes: crate::exec::log::read_bundle_outcomes(&metro.log).unwrap_or((0, 0)),
                    registered: crate::exec::log::read_bundle_registrations(&metro.log),
                });
    } else {
        ctx.bundle_requests_at_launch = ctx.record.resources.metro.as_ref().and_then(|metro| {
            android_launch_counts(
                crate::exec::log::read_bundle_requests(&metro.log),
                crate::exec::log::read_bundle_outcomes(&metro.log),
            )
            .map(|(requests, outcomes)| LaunchCounts {
                requests,
                outcomes,
                registered: None,
            })
        });
        if ctx.bundle_requests_at_launch.is_none() {
            ctx.notes
                .push(("bundle_request_count".into(), "unavailable".into()));
        }
    }
    let launched = run_launch_command(ctx, &launch, deadline, &mut attempts, &mut |ctx| {
        proven = ios_udid
            .as_deref()
            .is_some_and(|udid| ios_app_running(ctx, udid, &app_id));
        proven
    })?;
    let load = launched.timed_out.then(crate::core::host_load_1m).flatten();
    if !launched.ok() && !proven {
        return Err(launch_failure(
            "dev client launch",
            &launched,
            load,
            attempts,
            &ctx.record.run_id,
        ));
    }
    if continuing {
        let foregrounded = ios_udid
            .is_some()
            .then(|| ios::launched_pid(&launched.stdout))
            .flatten();
        require_kept_process(ctx, foregrounded, "after QaReN brought it to the front")?;
    }
    let t = ctx.mark("app_launch", t);

    enter_substage(ctx, Some("ready_probes"));
    if let Err(seen) = wait_ready_until(ctx, deadline, Some(watch), None) {
        // This check did not launch the kept app, so readiness seeing it gone or replaced lost the continuation.
        if continuing && seen.code == FailureCode::AppExitedAtLaunch {
            use crate::continuation::{AppIdentity, Reason};
            // The wait proved the kept process gone, so no answer here restores it; this read only tells an ended
            // app from a replaced one.
            let reason = match observe_kept_app(ctx) {
                AppIdentity::NotRunning => Reason::AppNotRunning,
                _ => Reason::AppProcessChanged,
            };
            let mut lost = lose_kept_process(ctx, reason)?;
            lost.evidence.push(crate::redact::OutputText::from_output(
                "the readiness probes saw the kept app exit or run as another process",
            ));
            return Err(lost);
        }
        return Err(seen);
    }
    if continuing {
        require_kept_process(ctx, None, "once it was ready")?;
    }
    ctx.mark("ready_probes", t);
    enter_substage(ctx, None);
    Ok(())
}

// Decides a check --continue-from before anything on the device changes. true: walk on the kept process;
// false: install and launch as usual (no continuation, or relaunched under --relaunch-if-unproven).
// artifact is None before a native build, which would replace the installed app.
pub(crate) fn decide_continuation(
    ctx: &mut Ctx,
    plan: &BuildPlan,
    artifact: Option<&CachedArtifact>,
) -> Result<bool, Failure> {
    use crate::continuation::{AppIdentity, Decision, Reason, State};
    let Some(pending) = ctx.continuation.clone() else {
        return Ok(false);
    };
    if let Some(decided) = &ctx.record.continuation {
        return Ok(decided.state == State::Continued);
    }
    let decision = match (&pending.source, artifact) {
        (Err(reason), _) => Decision::Unproven(*reason),
        (Ok(recorded), Some(artifact)) if plan.decision == BuildDecision::Reuse => {
            let running = observe_kept_app(ctx);
            // The bundle is read only for a process that can still be the kept one.
            let bundle_matches = match &running {
                AppIdentity::Known(_) => {
                    let udid = ctx
                        .record
                        .resources
                        .ios_simulator
                        .as_ref()
                        .expect("ios allocated")
                        .udid
                        .clone();
                    installed_bundle_matches(ctx, &udid, artifact)
                }
                AppIdentity::KnownAndroid(running) => running.apk_sha256 == artifact.sha256,
                AppIdentity::Unknown | AppIdentity::NotRunning => false,
            };
            crate::continuation::decide(recorded, &pending.here.observed(&running, bundle_matches))
        }
        (Ok(_), _) => Decision::Unproven(Reason::BuildChanged),
    };
    let decided = match decision {
        Decision::Continue => pending.continued(),
        Decision::Unproven(reason) => pending.unproven("build", reason)?,
    };
    let continuing = decided.state == State::Continued;
    ctx.record.continuation = Some(decided);
    ctx.save()?;
    Ok(continuing)
}

// The app process on the leased simulator, emulator or USB Android device, as the continuation compares it.
fn observe_kept_app(ctx: &mut Ctx) -> crate::continuation::AppIdentity {
    let app_id = ctx.record.candidate.app_id.clone();
    match ctx.record.scenario.platform {
        Platform::Ios => {
            let udid = ctx
                .record
                .resources
                .ios_simulator
                .as_ref()
                .expect("ios allocated")
                .udid
                .clone();
            ios::observe_app_process(ctx.runner, &udid, &app_id)
        }
        Platform::Android => {
            let (adb, serial, server_port) = ctx
                .record
                .resources
                .adb_endpoint()
                .expect("android allocated");
            android::observe_app_process(ctx.runner, &adb, server_port, &serial, &app_id)
        }
    }
}

// After QaReN chose to continue, the app it foregrounds and waits on must still be the recorded process.
fn require_kept_process(
    ctx: &mut Ctx,
    foregrounded: Option<i32>,
    when: &str,
) -> Result<(), Failure> {
    use crate::continuation::{AppIdentity, Reason};
    let pending = ctx.continuation.clone().expect("continued check");
    let kept = pending.kept().expect("continued from a known process");
    if foregrounded.is_some_and(|pid| Some(pid) != kept.pid()) {
        return Err(lose_kept_process(ctx, Reason::AppProcessChanged)?);
    }
    match observe_kept_app(ctx) {
        running if &running == kept => Ok(()),
        AppIdentity::Unknown => {
            let mut lost = lose_kept_process(ctx, Reason::AppIdentityUnknown)?;
            lost.evidence
                .push(crate::redact::OutputText::from_output(&format!(
                    "the read of the kept app's process {when} gave no answer QaReN could use"
                )));
            Err(lost)
        }
        AppIdentity::NotRunning => Err(lose_kept_process(ctx, Reason::AppNotRunning)?),
        AppIdentity::Known(_) | AppIdentity::KnownAndroid(_) => {
            Err(lose_kept_process(ctx, Reason::AppProcessChanged)?)
        }
    }
}

// Records a continuation lost before the walk ran on the kept app, and returns the refusal that says so.
fn lose_kept_process(
    ctx: &mut Ctx,
    reason: crate::continuation::Reason,
) -> Result<Failure, Failure> {
    if let Some(decided) = ctx.record.continuation.as_mut() {
        decided.lose_for(reason, false, None);
    }
    ctx.save()?;
    let pending = ctx.continuation.as_ref().expect("continued check");
    Ok(pending.lost_after_continue("build", reason))
}

// The ABI a borrowed device's build targets enters the fingerprint, on an emulator as on a phone:
// an APK cached for one ABI is reused on any borrowed device of that ABI and never on another.
fn device_abi(ctx: &Ctx) -> Option<String> {
    ctx.record
        .resources
        .borrowed_android()
        .map(|device| device.abi)
}

pub(crate) fn recheck_fingerprint(
    ctx: &mut Ctx,
    plan: &BuildPlan,
    timing_prefix: &str,
) -> Result<NativeFingerprint, Failure> {
    let platform = platform_dir(ctx.record.scenario.platform);
    let repo_root = ctx.record.candidate.repo_root.clone();
    let project_root = ctx.record.candidate.project_root.clone();
    let abi = device_abi(ctx);
    let mut fp = fingerprint::compute_with(
        ctx.runner,
        &repo_root,
        &project_root,
        platform,
        ctx.record.candidate.package_manager,
    )?
        .with_ios_workspace(ctx.record.scenario.build.ios_workspace.as_ref())
        .with_android_abi(abi.as_deref());
    record_fingerprint_timings(ctx, timing_prefix, &fp);
    if platform == "android" {
        let planned = ctx.plan_fingerprint.clone().expect("fingerprint planned");
        if !planned.parts.contains_key("expo") {
            if fp.parts.get("rnfp") != planned.parts.get("rnfp") {
                return Err(native_input_drift(ctx, "rnfp"));
            }
            // Late evaluation cannot attest the build that already ran.
            return Ok(planned);
        }
        if fp.expo_unavailable.is_some() {
            ensure_running(ctx.runner, "verify")?;
            fp = fingerprint::compute_with(
        ctx.runner,
        &repo_root,
        &project_root,
        platform,
        ctx.record.candidate.package_manager,
    )?
                .with_ios_workspace(ctx.record.scenario.build.ios_workspace.as_ref())
                .with_android_abi(abi.as_deref());
            record_fingerprint_timings(ctx, timing_prefix, &fp);
            if let Some(cause) = &fp.expo_unavailable {
                let mut failure = Failure::new(
                    "verify",
                    FailureCode::BuildFailed,
                    format!("the app config could not be evaluated again after the build: {cause}"),
                    "re-run prepare when the app's Expo config can be evaluated",
                );
                failure.subreason = Some(EXPO_CONFIG_UNAVAILABLE.to_string());
                return Err(failure);
            }
        }
        if fp.value != plan.fingerprint {
            let changed = planned
                .parts
                .keys()
                .chain(fp.parts.keys())
                .collect::<std::collections::BTreeSet<_>>()
                .into_iter()
                .filter(|part| planned.parts.get(*part) != fp.parts.get(*part))
                .map(String::as_str)
                .collect::<Vec<_>>();
            return Err(native_input_drift(ctx, &changed.join(", ")));
        }
        return Ok(fp);
    }
    if fp.value != plan.fingerprint {
        let moved = format!("planned fingerprint {}, now {}", plan.fingerprint, fp.value);
        return Err(native_input_drift(ctx, &moved));
    }
    Ok(fp)
}

// adb's own refusal of `reverse --no-rebind` for a port the device already maps.
fn reverse_already_bound(output: &crate::exec::CmdOutput) -> bool {
    output.stdout.contains("cannot rebind") || output.stderr.contains("cannot rebind")
}

// The device's own refusal to listen on a port that something other than adb holds.
fn reverse_port_in_use(output: &crate::exec::CmdOutput) -> bool {
    let refused = "Address already in use";
    output.stdout.contains(refused) || output.stderr.contains(refused)
}

fn locate_built_apk(project_root: &Path) -> Result<(PathBuf, ArtifactKind), String> {
    let apk = project_root
        .join("android")
        .join("app")
        .join("build")
        .join("outputs")
        .join("apk")
        .join("debug")
        .join("app-debug.apk");
    if apk.is_file() {
        Ok((apk, ArtifactKind::Apk))
    } else {
        Err(format!("no apk at {}", apk.display()))
    }
}

// Prune only exact app/fingerprint keys, never another app sharing the prefix.
fn prune_stale_artifacts(platform_dir: &Path, app_id: &str, keep_fp_key: &str) -> usize {
    let prefix = format!("{app_id}-");
    let mut pruned = 0;
    let entries = match std::fs::read_dir(platform_dir) {
        Ok(entries) => entries,
        Err(_) => return 0,
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        let Some(fp_key) = name.strip_prefix(&prefix) else {
            continue;
        };
        if fp_key == keep_fp_key
            || fp_key.len() != 16
            || !fp_key.chars().all(|c| c.is_ascii_hexdigit())
            || !entry.path().is_dir()
        {
            continue;
        }
        if std::fs::remove_dir_all(entry.path()).is_ok() {
            pruned += 1;
        }
    }
    pruned
}

pub(crate) fn record_build_result(
    ctx: &mut Ctx,
    fp: &NativeFingerprint,
) -> Result<Option<CachedArtifact>, Failure> {
    let platform = platform_dir(ctx.record.scenario.platform);
    let repo_root = ctx.record.candidate.repo_root.clone();
    let project_root = ctx.record.candidate.project_root.clone();
    let app_id = ctx.record.candidate.app_id.clone();
    let verified = ctx.record.build.as_ref().and_then(|p| p.artifact.clone());
    let source = if platform == "ios" {
        verified
            .as_ref()
            .map(|a| (a.path.clone(), a.kind))
            .ok_or("no verified iOS build artifact".to_string())
    } else {
        locate_built_apk(&project_root)
    };
    let (src, kind) = match source {
        Ok(source) => source,
        Err(reason) => {
            ensure_running(ctx.runner, "native_cache")?;
            ctx.notes
                .push(("artifact_cache".into(), format!("skipped: {reason}")));
            return Ok(None);
        }
    };
    let ios = platform == "ios";
    let bucket = if ios {
        buildplan::store_dir(&ctx.native_cache_root, platform, &app_id, &fp.value)
    } else {
        buildplan::android_artifact_bucket(&repo_root, &app_id, &fp.value)
    };
    let staging = bucket.join(format!(
        ".staging-{}-{}",
        ctx.record.run_id,
        std::process::id()
    ));
    let dest_dir = bucket.join(&ctx.record.run_id);
    let staged = staging.join(src.file_name().unwrap_or_default());
    let dest = dest_dir.join(src.file_name().unwrap_or_default());
    let mut private_copy = None;
    let mut private_entry = None;
    let copied = if ios {
        (|| {
            let root = buildplan::open_native_store_root(&ctx.native_cache_root, true)?
                .ok_or("native cache root: unavailable")?;
            let entry = root
                .entry(
                    bucket
                        .strip_prefix(&ctx.native_cache_root)
                        .expect("store child"),
                    true,
                )?
                .ok_or("native cache entry: unavailable")?;
            if let Some(existing) = buildplan::load_store_record(&entry)? {
                entry.check_artifact(&existing.artifact)?;
            }
            let expected = &verified.as_ref().expect("verified iOS artifact").sha256;
            ensure_build_budget(ctx).map_err(|failure| failure.detail.to_string())?;
            let copy = entry.copy_app(
                ctx.runner,
                &src,
                std::ffi::OsStr::new(&ctx.record.run_id),
                expected,
            )?;
            private_copy = Some(copy);
            private_entry = Some(entry);
            Ok(expected.clone())
        })()
    } else {
        buildplan::copy_artifact(ctx.runner, &src, &staged)
            .and_then(|()| buildplan::hash_artifact(&staged))
            .and_then(|hash| {
                if verified.as_ref().is_some_and(|a| a.sha256 != hash) {
                    Err("copied artifact differs from the verified build".into())
                } else {
                    Ok(hash)
                }
            })
    };
    if ios {
        ensure_build_budget(ctx)?;
    }
    let sha256 = match copied {
        Ok(hash) => hash,
        Err(reason) => {
            if !ios {
                let _ = std::fs::remove_dir_all(&staging);
            }
            ensure_running(ctx.runner, "native_cache")?;
            ctx.notes
                .push(("artifact_cache".into(), format!("skipped: {reason}")));
            return Ok(None);
        }
    };
    let artifact = CachedArtifact {
        path: dest,
        sha256,
        kind,
    };
    let built_at = timefmt::iso8601_utc(ctx.runner.now_epoch_ms());
    let generated =
        ctx.record.candidate.project_root.join(platform).is_dir() && !fp.native_dir_in_candidate;
    let state = buildplan::NativeCacheState {
        schema: buildplan::CACHE_SCHEMA.to_string(),
        platform: platform.to_string(),
        app_id: app_id.clone(),
        worktree_root: repo_root.clone(),
        fingerprint: fp.value.clone(),
        built_at: built_at.clone(),
        candidate_sha: ctx.record.candidate.git_sha.clone(),
        lockfile_sha256: ctx
            .record
            .candidate
            .lockfile_sha256
            .clone()
            .unwrap_or_default(),
        generated_native_dirs: if generated {
            vec![platform.to_string()]
        } else {
            Vec::new()
        },
        artifact: (!ios).then(|| artifact.clone()),
        fingerprint_parts: fp.parts.clone(),
    };
    if !ios {
        let mut recovery = state.clone();
        recovery.generated_native_dirs.clear();
        if let Err(e) =
            buildplan::save_json(&staging.join(buildplan::ARTIFACT_STATE_RECORD), &recovery)
        {
            ctx.notes.push((
                "artifact_cache_record".into(),
                format!("not written: {:?}", e.kind()),
            ));
        }
    }
    let path = buildplan::state_path(&repo_root, platform, &app_id);
    if let Err(f) = ensure_running(ctx.runner, "native_cache") {
        if !ios {
            let _ = std::fs::remove_dir_all(&staging);
        }
        return Err(f);
    }
    if let Err(e) = if ios {
        Ok(())
    } else {
        std::fs::rename(&staging, &dest_dir)
    } {
        if !ios {
            let _ = std::fs::remove_dir_all(&staging);
        }
        ctx.notes
            .push(("artifact_cache".into(), format!("skipped: {e}")));
        return Ok(None);
    }
    if ios {
        ensure_build_budget(ctx)?;
    }
    if let Err(e) = buildplan::save_json(&path, &state) {
        if !ios {
            let _ = std::fs::remove_dir_all(&dest_dir);
        }
        ctx.notes.push((
            "native_cache_state".to_string(),
            format!("could not persist {}: {e}", path.display()),
        ));
        return Ok(None);
    }
    note_cache_ignore(&repo_root, &mut ctx.notes);
    if let Some(copy) = private_copy.take() {
        copy.retain();
    }
    // Only expo run:android installs during the build. A borrowed device's install is recorded when it succeeds,
    // which can be after this.
    if let (None, ArtifactKind::Apk, Some((_, serial, server_port)), None) = (
        ctx.record.resources.borrowed_android(),
        kind,
        ctx.record.resources.adb_endpoint(),
        &ctx.record.resources.app_install,
    ) {
        ctx.record.resources.app_install = Some(AppInstallResource {
            app_id: app_id.clone(),
            serial,
            server_port,
            artifact: artifact.clone(),
            via: "expo-run-android".into(),
            installed_at: timefmt::iso8601_utc(ctx.runner.now_epoch_ms()),
            removal: None,
        });
    }
    let record = StoreRecord {
        artifact: artifact.clone(),
        built_at,
        candidate_sha: ctx.record.candidate.git_sha.clone(),
    };
    if ios {
        ensure_build_budget(ctx)?;
    }
    let mut publication_failed = false;
    let deadline = ctx.build_deadline_ms;
    let runner: &dyn Runner = &*ctx.runner;
    let in_budget = || deadline.is_none_or(|deadline| runner.monotonic_ms() < deadline);
    let published = match (ios, fp.complete) {
        (false, _) => {
            "cached the built dev client for fingerprint-matched reuse in this worktree".to_string()
        }
        (true, false) => "kept this run's copy; an incomplete fingerprint is never published for reuse".to_string(),
        (true, true) => match buildplan::publish_store_record_within(private_entry.as_ref().expect("private iOS entry"), &record, &in_budget) {
            Ok(true) => format!(
                "published the built dev client to the machine store at {}",
                bucket.display()
            ),
            Ok(false) => format!(
                "kept this run's copy; the machine store already holds a build of this fingerprint at {}",
                bucket.display()
            ),
            Err(e) => {
                publication_failed = true;
                format!("kept this run's copy; could not publish to the machine store: {e}")
            },
        },
    };
    ctx.notes.push(("artifact_cache".into(), published));
    if publication_failed {
        ensure_running(ctx.runner, "native_cache")?;
        return Ok(None);
    }
    if !ios {
        let keep = bucket
            .file_name()
            .and_then(|name| name.to_str())
            .and_then(|name| name.strip_prefix(&format!("{app_id}-")))
            .unwrap_or_default()
            .to_string();
        let pruned =
            prune_stale_artifacts(bucket.parent().expect("platform cache"), &app_id, &keep);
        if pruned > 0 {
            ctx.notes.push((
                "artifact_cache".into(),
                format!(
                    "pruned {pruned} artifact director{} for older native fingerprints",
                    if pruned == 1 { "y" } else { "ies" }
                ),
            ));
        }
        if let Some(plan) = ctx.record.build.as_mut().filter(|p| p.artifact.is_some()) {
            plan.artifact = Some(artifact);
        }
        return Ok(None);
    }
    if !ctx.record.resources.can_release_build_ownership() {
        return Ok(None);
    }
    let (Some(source), cached) = (verified, artifact) else {
        return Ok(None);
    };
    ensure_build_budget(ctx)?;
    ctx.record.build.as_mut().expect("build planned").artifact = Some(cached);
    if let Err(e) = ctx.save() {
        ctx.record.build.as_mut().expect("build planned").artifact = Some(source);
        ctx.notes
            .push(("ios_build_output".into(), format!("retained: {}", e.detail)));
        return Ok(None);
    }
    Ok(Some(source))
}

fn retire_ios_build_output(ctx: &mut Ctx, source: CachedArtifact) -> Result<(), Failure> {
    let run_dir = RunRecord::run_dir(&ctx.runs_root, &ctx.record.run_id);
    let output = run_dir.join("ios-build");
    if source.kind != ArtifactKind::AppBundle
        || source.path.parent() != Some(output.as_path())
        || source.path.extension().is_none_or(|ext| ext != "app")
        || [&run_dir, &output, &source.path]
            .iter()
            .any(|path| !std::fs::symlink_metadata(path).is_ok_and(|meta| meta.is_dir()))
    {
        ctx.notes.push((
            "ios_build_output".into(),
            "retained: source is not a run-owned app directory".into(),
        ));
        return Ok(());
    }
    if ctx.record.scenario.build.ios_workspace.is_some() {
        let derived = run_dir.join("ios-derived-data");
        let derived_exists = match std::fs::symlink_metadata(&derived) {
            Ok(meta) if meta.is_dir() => true,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => false,
            _ => {
                ctx.notes.push((
                    "ios_build_output".into(),
                    "retained: derived data is not a plain run-owned directory".into(),
                ));
                return Ok(());
            }
        };
        if std::fs::remove_dir_all(&output)
            .and_then(|()| {
                if derived_exists {
                    std::fs::remove_dir_all(&derived)
                } else {
                    Ok(())
                }
            })
            .is_err()
        {
            ctx.notes.push((
                "ios_build_output".into(),
                "retirement incomplete: could not remove run-owned build products".into(),
            ));
        }
        return Ok(());
    }
    if let Err(e) =
        std::fs::remove_dir_all(&source.path).and_then(|()| std::fs::remove_dir(&output))
    {
        ctx.notes.push((
            "ios_build_output".into(),
            format!("could not retire output: {e}"),
        ));
    }
    Ok(())
}

fn write_private_file(path: &Path, content: &str) -> std::io::Result<()> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .truncate(true)
        .write(true)
        .mode(0o600)
        .open(path)?;
    file.write_all(content.as_bytes())
}

// The build can run for many minutes; the receipt's provenance claim is only
// honest if the checkout still matches what was recorded at validation time.
fn recheck_candidate(ctx: &mut Ctx) -> Result<(), Failure> {
    // Handoff baselines are recorded through the integration filter, so the
    // recheck must look through the same filter to compare like with like.
    let tolerate = ctx.record.scenario.build.owner == BuildOwner::Qaren;
    candidate::verify_unchanged_with(ctx.runner, &ctx.record.candidate, tolerate).map_err(|check| {
        match check {
            candidate::CandidateCheck::Unreadable(_) => Failure::candidate_unavailable("verify"),
            candidate::CandidateCheck::Drifted(detail) => {
                candidate_drift(&ctx.record.run_id, format!("{detail} during the run"))
            }
        }
    })
}

// The candidate names the file that changed. What moved in the native inputs stands in for a change it does not
// hold, such as a Git-ignored file or the app config's environment.
fn native_input_drift(ctx: &mut Ctx, moved: &str) -> Failure {
    match recheck_candidate(ctx) {
        Err(drift) if drift.code == FailureCode::CandidateDrifted => drift,
        _ => candidate_drift(
            &ctx.record.run_id,
            format!("native inputs changed during preparation: {moved}"),
        ),
    }
}

fn candidate_drift(run_id: &str, detail: String) -> Failure {
    Failure::new(
        "verify",
        FailureCode::CandidateDrifted,
        detail,
        format!("qaren cleanup {run_id} --json, then re-run prepare on a stable checkout"),
    )
    .with_recovery(RecoveryReason::CandidateDrifted)
}

fn check_tunnel_port_free(runner: &mut dyn Runner, port: u16) -> Result<(), Failure> {
    let output = runner.run(&metro::port_owner_spec(port));
    match metro::parse_port_owner(&output) {
        metro::PortOwners::Free => Ok(()),
        metro::PortOwners::Owned(pid) => Err(Failure::new(
            "allocate",
            FailureCode::TunnelFailed,
            format!("farm adb port {port} already has a local listener (pid {pid}); refusing to bind the tunnel over it"),
            "stop the local listener yourself (a local emulator commonly owns 5555) or lease a slot with a different adb_port",
        )),
        metro::PortOwners::Multiple => Err(Failure::new(
            "allocate",
            FailureCode::TunnelFailed,
            format!("farm adb port {port} has multiple local listeners; refusing to bind the tunnel over them"),
            "stop the local listeners yourself or lease a slot with a different adb_port",
        )),
        metro::PortOwners::Unknown => Err(Failure::new(
            "allocate",
            FailureCode::TunnelFailed,
            format!(
                "cannot determine local state of farm adb port {port}: {}",
                output.summary()
            ),
            "ensure lsof works on this host, then re-run prepare",
        )),
    }
}

// A listener on the port only counts once it is proven to belong to the group
// we just spawned; adopting a foreign listener would silently swap the device
// identity behind the receipt.
fn wait_for_local_listener(
    ctx: &mut Ctx,
    port: u16,
    expected_pgid: i32,
    leader: &crate::runrecord::PidIdentity,
    log: &Path,
    deadline_seconds: u64,
    failure_code: FailureCode,
) -> Result<(), Failure> {
    let deadline = ctx.runner.monotonic_ms() + deadline_seconds * 1000;
    loop {
        ensure_running(ctx.runner, "allocate")?;
        let output = ctx.runner.run(&metro::port_owner_spec(port));
        match metro::parse_port_owner(&output) {
            metro::PortOwners::Owned(pid) => match metro::pgid_of(ctx.runner, pid) {
                Some(pgid) if pgid == expected_pgid => {
                    ensure_running(ctx.runner, "allocate")?;
                    return Ok(());
                }
                Some(foreign_pgid) => {
                    return Err(Failure::new(
                        "allocate",
                        failure_code,
                        format!(
                            "local port {port} is owned by pid {pid} in foreign process group {foreign_pgid}, not the spawned group {expected_pgid}"
                        ),
                        "run qaren cleanup for this run, resolve the foreign listener yourself, then retry prepare",
                    ));
                }
                // The owner exited between lsof and ps; keep polling.
                None => {}
            },
            metro::PortOwners::Multiple => {
                return Err(Failure::new(
                    "allocate",
                    failure_code,
                    format!("local port {port} has multiple listeners; refusing to adopt any of them"),
                    "run qaren cleanup for this run, resolve the foreign listeners yourself, then retry prepare",
                ));
            }
            _ => {}
        }
        // The listener is the spawned leader itself; once it dies, waiting out
        // the full deadline would only hide the real cause in its log.
        if probe_pid_identity(ctx.runner, leader) == PidLiveness::Dead {
            return Err(Failure::new(
                "allocate",
                failure_code,
                format!(
                    "the process spawned for local port {port} exited before the port started listening; see {}",
                    log.display()
                ),
                "run qaren cleanup for this run, then retry prepare",
            )
            .with_log(log));
        }
        if ctx.runner.monotonic_ms() >= deadline {
            return Err(Failure::new(
                "allocate",
                failure_code,
                format!(
                    "local port {port} did not start listening (owned by the spawned group) within {deadline_seconds}s; see {}",
                    log.display()
                ),
                "run qaren cleanup for this run, then retry prepare",
            )
            .with_log(log));
        }
        ctx.runner.sleep(Duration::from_millis(500));
    }
}

fn build_failure(ctx: &Ctx, detail: impl Into<String>) -> Failure {
    Failure::new(
        "build",
        FailureCode::BuildFailed,
        detail,
        format!(
            "inspect the build log, then qaren cleanup {} --json",
            ctx.record.run_id
        ),
    )
}

fn release_build_slot(ctx: &mut Ctx) -> Result<(), Failure> {
    let previous = ctx.record.resources.build_slot.clone();
    let Some(outcome) = super::cleanup::cleanup_build_slot(ctx.runner, &mut ctx.record) else {
        return Ok(());
    };
    if !outcome.clean() {
        return Err(Failure::new(
            "build",
            FailureCode::RunRecordUpdateFailed,
            format!("native-build-slot retained: {}", outcome.render()),
            format!(
                "qaren cleanup {} --json retains unproven build ownership",
                ctx.record.run_id
            ),
        ));
    }
    if let Err(failure) = ctx.save() {
        ctx.record.resources.build_slot = previous;
        return Err(failure);
    }
    Ok(())
}

// Only compilation gets the progress rule and learned timing; prebuild keeps its bound.
#[derive(Clone, Copy, PartialEq, Eq)]
enum BuildWork {
    Prebuild,
    Compile,
    // An npm install: the same group ownership as a build, in the deps phase.
    Install,
}

// How far a finite command got when it did not succeed.
#[derive(Clone, Copy, PartialEq, Eq)]
enum CommandEnd {
    NotStarted,
    Unfinished,
    // It exited by itself and its group is gone.
    OwnExit,
}

fn run_finite_build(ctx: &mut Ctx, spec: &CmdSpec, work: BuildWork) -> Result<(), Failure> {
    run_finite_build_exit(ctx, spec, work).0
}

// True beside a failure only when the command exited non-zero by itself and its process group is gone:
// never after a cancel, the deadline or the no-progress limit.
fn run_finite_build_exit(
    ctx: &mut Ctx,
    spec: &CmdSpec,
    work: BuildWork,
) -> (Result<(), Failure>, bool) {
    if let Err(failure) = claim_build_slot(ctx) {
        return (Err(failure), false);
    }
    let package = ctx.record.candidate.project_root.join("package.json");
    let prebuild = work == BuildWork::Prebuild;
    let before = (prebuild || spec.label == "expo-run-ios")
        .then(|| crate::recipes::read_regular(&package))
        .flatten();
    let mut cleanup_attempted = false;
    let mut end = CommandEnd::NotStarted;
    let result = run_finite_build_command(ctx, spec, work, &mut cleanup_attempted, &mut end);
    if result.is_err() && !cleanup_attempted {
        let _ = super::cleanup::cleanup_build(ctx.runner, &mut ctx.record, &ctx.runs_root);
    }
    // Only SDK 54 and older add missing scripts, and expo run:ios here needs SDK 56.
    if let Some(line) =
        before.and_then(|before| crate::expo_setup::put_back(&package, &before, prebuild))
    {
        ctx.notes.push(("expo_setup".into(), line));
    }
    let released = release_build_slot(ctx);
    if let Err(failure) = &released {
        ctx.notes
            .push(("build_slot_release".into(), failure.detail.to_string()));
    }
    let own_exit = end == CommandEnd::OwnExit && result.is_err() && released.is_ok();
    (result.and(released), own_exit)
}

// The worker cap of a build whose command line QaReN controls, and how the receipt names it.
fn build_jobs(ctx: &mut Ctx) -> (Option<std::num::NonZeroU32>, String) {
    if let Some(jobs) = ctx.record.scenario.build.jobs {
        return (Some(jobs), format!("{jobs} (build.jobs)"));
    }
    let host = crate::host_capacity::build_sample(ctx.runner, std::env::consts::OS);
    match (
        crate::host_capacity::build_jobs(host.cores, host.total_bytes),
        host.cores,
        host.total_bytes,
    ) {
        (Some(jobs), Some(cores), Some(bytes)) => (
            Some(jobs),
            format!("{jobs} (machine: {cores} cores, {} GiB)", bytes >> 30),
        ),
        _ => (None, "uncapped (machine size unknown)".into()),
    }
}

// The job number comes back too, so the host is probed once for Gradle's workers and the native compile cap.
fn gradle_build_opts(
    ctx: &mut Ctx,
    no_daemon: bool,
) -> (Option<String>, String, Option<std::num::NonZeroU32>) {
    let user = ctx.runner.env_var("GRADLE_OPTS");
    let (jobs, mut applied) = build_jobs(ctx);
    if jobs.is_some() {
        // Appended last, so it wins over a worker value in the user's own GRADLE_OPTS for this build.
        applied
            .push_str(", set as org.gradle.workers.max over any value in the user's GRADLE_OPTS");
    }
    (
        android::gradle_opts(user.as_deref(), jobs, no_daemon),
        applied,
        jobs,
    )
}

// The last bytes of a failed attempt's Gradle log: enough for Gradle's failure summary, bounded for a huge log.
fn gradle_log_tail(log: &Path) -> String {
    use std::io::{Read, Seek, SeekFrom};
    const TAIL_BYTES: u64 = 256 * 1024;
    let Ok(mut file) = std::fs::File::open(log) else {
        return String::new();
    };
    let start = file
        .metadata()
        .map_or(0, |meta| meta.len().saturating_sub(TAIL_BYTES));
    let mut bytes = Vec::new();
    if file.seek(SeekFrom::Start(start)).is_err()
        || file.take(TAIL_BYTES).read_to_end(&mut bytes).is_err()
    {
        return String::new();
    }
    String::from_utf8_lossy(&bytes).into_owned()
}

// The direct Gradle build with the native compile cap, and its one retry when the cap itself broke the build.
fn run_capped_gradle(
    ctx: &mut Ctx,
    project_root: &Path,
    abi: &str,
    gradle_opts: Option<&str>,
    applied: &str,
    jobs: Option<std::num::NonZeroU32>,
) -> Result<(), Failure> {
    let run_dir = RunRecord::run_dir(&ctx.runs_root, &ctx.record.run_id);
    let cap_dir = run_dir.join(android::NATIVE_CAP_DIR);
    let mut retry = None;
    // Both attempts share the first attempt's limit: without an iOS window, build_work_seconds_left never shrinks.
    let budget = build_work_seconds_left(ctx);
    let started = ctx.runner.monotonic_ms();
    let seconds_left = |ctx: &Ctx| {
        let spent = ctx.runner.monotonic_ms().saturating_sub(started).div_ceil(1000);
        budget
            .saturating_sub(spent)
            .min(build_work_seconds_left(ctx))
    };
    loop {
        let mut gradle =
            android::gradle_assemble_spec(project_root, abi, seconds_left(ctx), gradle_opts);
        let capped = match (jobs, retry) {
            (None, _) => Err("uncapped (machine size unknown)".to_string()),
            (Some(jobs), Some(android::CapFailure::Script)) => {
                Err(android::native_cap_applied(&run_dir, jobs, retry))
            }
            (Some(jobs), _) => {
                let pool = retry != Some(android::CapFailure::PoolRejected);
                android::cap_native_compile(&mut gradle, &run_dir, jobs, pool)
                    .map(|()| jobs)
                    .map_err(|e| format!("uncapped (the cap script could not be written: {e})"))
            }
        };
        let (built, own_exit) = run_finite_build_exit(ctx, &gradle, BuildWork::Compile);
        let words = match capped {
            Ok(jobs) => android::native_cap_applied(&run_dir, jobs, retry),
            Err(ref words) => words.clone(),
        };
        // Read before anything else appends to the log; decided from how the build ended, never from the log alone.
        let cause = (built.is_err()
            && own_exit
            && capped.is_ok()
            && retry.is_none()
            && seconds_left(ctx) > 0)
            .then(|| {
                let log = run_dir.join("logs").join(format!("{}.log", gradle.label));
                android::cap_failure(&gradle_log_tail(&log))
            })
            .flatten();
        // Removed after each attempt, so a retry writes a new script and starts an empty marker.
        if capped.is_ok() {
            match std::fs::remove_dir_all(&cap_dir) {
                Err(error) if error.kind() != std::io::ErrorKind::NotFound => ctx
                    .notes
                    .push(("gradle_native_cap".into(), format!("not removed: {error}"))),
                _ => {}
            }
        }
        if let Some(cause) = cause {
            // The receipt keys notes by name, so the retry's would replace the failed attempt's.
            let peak = format!("{}{}", crate::host_capacity::BUILD_HOST_PEAK_PREFIX, gradle.label);
            for (name, _) in ctx.notes.iter_mut() {
                if *name == gradle.label || *name == peak {
                    name.push_str(" (first attempt)");
                }
            }
            ctx.notes
                .push(("gradle_native_cap_retry".into(), cause.as_str().into()));
            retry = Some(cause);
            continue;
        }
        note_build_policy(
            ctx,
            &gradle.label,
            &format!("{applied}; native compile {words}"),
        );
        return built;
    }
}

fn note_build_policy(ctx: &mut Ctx, label: &str, jobs: &str) {
    let priority = if ctx.record.scenario.build.niced() {
        "nice 10"
    } else {
        "normal"
    };
    ctx.notes.push((
        format!("build_policy:{label}"),
        format!("priority {priority}; jobs {jobs}"),
    ));
}

// The build waits for `start` on stdin, which comes once its process and group are recorded.
pub fn gated_build(spec: &CmdSpec, niced: bool) -> CmdSpec {
    // nice execs the build, so the recorded process and group stay the build's own.
    let nice = if niced { "nice -n 10 " } else { "" };
    let gate = format!("{} {nice}\"$@\" >&2", crate::exec::START_GATE);
    // Also for a direct Xcode or Gradle build: its scripts may call pnpm.
    crate::exec::behind_shell(&gate, spec)
        .private_terminal()
        .env("BASH_ENV", "/dev/null")
        .env("TYPESAFE_API_KEY", "")
}

fn run_finite_build_command(
    ctx: &mut Ctx,
    spec: &CmdSpec,
    work: BuildWork,
    cleanup_attempted: &mut bool,
    end: &mut CommandEnd,
) -> Result<(), Failure> {
    ensure_running(ctx.runner, "build")?;
    use crate::runrecord::BuildCompletionEvidence;
    use std::io::Write;
    let log = RunRecord::run_dir(&ctx.runs_root, &ctx.record.run_id)
        .join("logs")
        .join(format!("{}.log", spec.label));
    let gated = gated_build(spec, ctx.record.scenario.build.niced());
    // An install saves no pending build: its gated child is recorded with its group before it may start, so a run
    // stopped in between leaves a record cleanup can settle, and the child, reading end of input, never runs.
    let install = work == BuildWork::Install;
    if !install {
        ctx.record.resources.begin_build()?;
        ctx.record.phase = Phase::Building;
        if let Err(failure) = ctx.save() {
            ctx.record
                .resources
                .finish_build(BuildCompletionEvidence::NotSpawned)?;
            return Err(failure);
        }
    }
    if let Err(failure) = ensure_running(ctx.runner, "build") {
        if !install {
            ctx.record
                .resources
                .finish_build(BuildCompletionEvidence::NotSpawned)?;
            ctx.save()?;
        }
        return Err(failure);
    }
    let mut child = match ctx.runner.spawn_piped(&gated, &log) {
        Ok(child) => child,
        Err(error) => {
            if install {
                if let Some(reason) = crate::exec::terminal_loss(&error.to_string()) {
                    return Err(crate::adapters::pnpm::npm_terminal_lost(reason));
                }
            } else {
                let mut cancelled = ctx.record.clone();
                cancelled
                    .resources
                    .finish_build(BuildCompletionEvidence::NotSpawned)?;
                cancelled.save(&ctx.runs_root)?;
                ctx.record = cancelled;
            }
            // Without a private terminal the error speaks to pnpm users.
            let error = match ctx.record.candidate.manager() {
                Manager::Pnpm => error.to_string(),
                Manager::Npm => error
                    .to_string()
                    .replace("pnpm is not the cause", "npm is not the cause"),
            };
            return Err(build_failure(
                ctx,
                format!("build command did not spawn: {error}"),
            ));
        }
    };
    let identity = capture_pid_identity(ctx.runner, child.pid);
    let known = identity.is_some();
    if install {
        let mut next = ctx.record.clone();
        next.resources.begin_build()?;
        next.resources.record_build_spawned(child.pid, identity)?;
        ctx.record = next;
    } else {
        ctx.record
            .resources
            .record_build_spawned(child.pid, identity)?;
    }
    ctx.save()?;
    let grouped = ctx
        .record
        .resources
        .build_lock
        .iter()
        .chain(
            ctx.record
                .resources
                .build_slot
                .iter()
                .map(|slot| &slot.lock),
        )
        .try_for_each(|lock| {
            buildplan::record_holder_group(
                &lock.lock_dir,
                &lock.holder,
                &ctx.record.run_id,
                child.pid,
            )
        });
    if let Err(detail) = &grouped {
        ctx.notes
            .push(("build_lock_group".to_string(), detail.clone()));
    }
    let started = known
        && ctx
            .build_deadline_ms
            .is_none_or(|deadline| ctx.runner.monotonic_ms() < deadline)
        && grouped.is_ok()
        && ctx.runner.cancellation().is_none()
        && child
            .stdin
            .write_all(crate::exec::START)
            .and_then(|_| child.stdin.flush())
            .is_ok();
    if started {
        *end = CommandEnd::Unfinished;
    }
    drop(child.stdin);
    drop(child.stdout);
    let mut exit = None;
    let mut cancelled = ctx.runner.cancellation();
    let compile = work == BuildWork::Compile;
    let limit_s = if compile {
        build_limit_seconds(ctx)
    } else {
        spec.timeout_seconds
    };
    let work_start = ctx.runner.monotonic_ms();
    let hard = work_start
        .saturating_add(spec.timeout_seconds.saturating_mul(1000))
        .min(ctx.build_deadline_ms.unwrap_or(u64::MAX));
    let idle_ms = build_idle_seconds(limit_s).saturating_mul(1000);
    let mut last_count = if compile {
        ctx.runner.log_lines(&log).unwrap_or(0)
    } else {
        0
    };
    let mut last_growth = work_start;
    let mut ended_by = None;
    let work_end = if started {
        use crate::host_capacity::{BuildHostPeak, BUILD_HOST_PEAK_PREFIX, BUILD_HOST_SAMPLE_MS};
        let mut host_peak = BuildHostPeak::start(work_start, ctx.runner.host_reading());
        let mut next_host_read = work_start.saturating_add(BUILD_HOST_SAMPLE_MS);
        let mut next_read = work_start.saturating_add(1000);
        loop {
            if let Some(reason) = ctx.runner.cancellation() {
                cancelled = Some(reason);
                break;
            }
            match child.handle.try_wait() {
                Ok(Some(code)) => {
                    exit = Some(code);
                    break;
                }
                Err(_) => break,
                Ok(None) => {}
            }
            let now = ctx.runner.monotonic_ms();
            if now >= hard {
                ended_by = Some(if compile {
                    LimitEnd::Window
                } else {
                    LimitEnd::CommandLimit
                });
                break;
            }
            if now >= next_host_read {
                next_host_read = now.saturating_add(BUILD_HOST_SAMPLE_MS);
                host_peak.observe(now, ctx.runner.host_reading());
            }
            if compile {
                if now >= next_read {
                    next_read = now.saturating_add(1000);
                    match ctx.runner.log_lines(&log) {
                        Some(count) if count > last_count => {
                            last_count = count;
                            last_growth = now;
                        }
                        // A drain that started again counts from a smaller number: a new baseline.
                        Some(count) => last_count = count,
                        None => {}
                    }
                }
                if now.saturating_sub(work_start) >= limit_s.saturating_mul(1000)
                    && now.saturating_sub(last_growth) >= idle_ms
                {
                    ended_by = Some(LimitEnd::NoProgress);
                    break;
                }
            }
            ctx.runner.sleep(Duration::from_millis(100));
        }
        let work_end = ctx.runner.monotonic_ms();
        host_peak.observe(work_end, ctx.runner.host_reading());
        if let Some(summary) = host_peak.finish(work_end) {
            ctx.notes
                .push((format!("{BUILD_HOST_PEAK_PREFIX}{}", spec.label), summary));
        }
        work_end
    } else {
        ctx.runner.monotonic_ms()
    };
    let work_ms = work_end.saturating_sub(work_start);
    *cleanup_attempted = true;
    let mut outcome = super::cleanup::cleanup_build(ctx.runner, &mut ctx.record, &ctx.runs_root)
        .expect("build recorded");
    if !outcome.clean() && exit.is_none() && matches!(child.handle.try_wait(), Ok(Some(_))) {
        outcome = super::cleanup::cleanup_build(ctx.runner, &mut ctx.record, &ctx.runs_root)
            .expect("unresolved build retained");
    }
    let _ = child.handle.try_wait();
    ctx.notes.push((
        spec.label.clone(),
        format!("exit={exit:?}; group={}", outcome.render()),
    ));
    let windowed = ctx.build_deadline_ms.is_some();
    if let Some(reason) = cancelled.or_else(|| ctx.runner.cancellation()) {
        let failure = Failure::cancelled("build", &reason);
        return Err(if windowed {
            failure.with_recovery(RecoveryReason::RunCancelled)
        } else {
            failure
        });
    }
    if !started || exit != Some(0) || !matches!(outcome, super::cleanup::Outcome::Absent) {
        // -1 is a command that a signal ended, which an installer did not choose. A native build's log decides instead.
        let signalled = exit == Some(-1) && work == BuildWork::Install;
        if started
            && exit.is_some()
            && !signalled
            && ended_by.is_none()
            && matches!(outcome, super::cleanup::Outcome::Absent)
        {
            *end = CommandEnd::OwnExit;
        }
        if let Some(stop) = child.handle.start_stop() {
            return Err(stop.failure("build").with_log(&log));
        }
        let budget_spent = ctx
            .build_deadline_ms
            .is_some_and(|deadline| ctx.runner.monotonic_ms() >= deadline);
        let mut failure = build_failure(
            ctx,
            format!(
                "{} did not finish cleanly: exit={exit:?}; group={}; see {}",
                spec.label,
                outcome.render(),
                log.display()
            ),
        )
        .with_log(&log);
        if ended_by.is_some() && work == BuildWork::Install {
            failure.detail = crate::redact::OutputText::from_output(&format!(
                "{} was stopped after {} s, its limit (deadlines.install_deps_seconds); see {}",
                spec.rendered(),
                work_ms / 1000,
                log.display()
            ));
            return Err(failure);
        }
        if let Some(ended_by) = ended_by {
            let window_s = if compile || ctx.build_deadline_ms.is_some() {
                build_ceiling_seconds(build_limit_seconds(ctx))
            } else {
                spec.timeout_seconds
            };
            let facts = LimitFacts {
                phase: if compile { "native_build" } else { "prebuild" }.into(),
                setting: "deadlines.build_seconds".into(),
                limit_s,
                window_s,
                idle_s: compile.then_some(idle_ms / 1000),
                elapsed_s: work_ms / 1000,
                ended_by,
                last_progress_age_s: compile.then_some(work_end.saturating_sub(last_growth) / 1000),
                next_limit_s: match ended_by {
                    LimitEnd::Window => (window_s < BUILD_CEILING_S).then_some(window_s),
                    LimitEnd::NoProgress | LimitEnd::CommandLimit => Some(limit_s),
                },
                learned: compile
                    && ctx
                        .build_limit
                        .as_ref()
                        .is_some_and(crate::build_timings::Limit::learned),
                manager: ctx.record.candidate.package_manager,
            };
            let given = if spec.timeout_seconds < ctx.record.scenario.deadlines.build_seconds {
                "what was left of the build window".to_string()
            } else {
                format!("the limit of {limit_s} s")
            };
            let age = facts.last_progress_age_s.unwrap_or_default();
            let detail = match ended_by {
                LimitEnd::NoProgress => format!(
                    "the native build was stopped after {} s: it had produced no output for {age} s, past its limit of {limit_s} s; see {}",
                    facts.elapsed_s,
                    log.display()
                ),
                LimitEnd::Window => format!(
                    "the native build was stopped after {} s: it reached the end of its window of {window_s} s; its last output came {age} s ago; see {}",
                    facts.elapsed_s,
                    log.display()
                ),
                LimitEnd::CommandLimit => format!(
                    "prebuild was stopped after {} s, the time it was given: {given}; see {}",
                    facts.elapsed_s,
                    log.display()
                ),
            };
            failure.detail = crate::redact::OutputText::from_output(&detail);
            failure.next_action = crate::redact::OutputText::from_output(&facts.remedy());
            ctx.notes
                .push(("build_failure_next_action".into(), facts.remedy()));
            return Err(failure.with_limit(facts));
        }
        if spec.withholds_registry_output() {
            failure.next_action = crate::redact::OutputText::from_output(&format!("dependency output was withheld; check the declared registry auth environment names and registry setup, then qaren cleanup {} --json", ctx.record.run_id));
        } else if started
            && exit.is_some_and(|code| code != 0)
            && ctx.record.scenario.platform == Platform::Ios
        {
            if let Some(diagnostic) = inspect_interface_failure(&log, ctx.ios_observation.as_ref())
            {
                failure.detail = crate::redact::OutputText::from_output(&diagnostic.detail());
                let source_mode = ctx
                    .linkage_before_build
                    .as_ref()
                    .map_or(crate::ios_toolchain::Mode::Unknown, |linkage| linkage.expo);
                let recovery = diagnostic.recovery(
                    ctx.verb == "prepare" && ctx.ios_generated_native,
                    source_mode,
                );
                let next_action = recovery.next_action;
                failure.next_action = crate::redact::OutputText::from_output(&next_action);
                if let Some(cause) = diagnostic.cause() {
                    ctx.notes.push(("build_failure_cause".into(), cause.into()));
                }
                ctx.notes.extend([
                    ("build_failure_next_action".into(), next_action),
                    ("recovery_next_rung".into(), recovery.next_rung.into()),
                    ("recovery_requires_user_ok".into(), recovery.requires_user_ok.to_string()),
                    ("recovery_destroys_state".into(), recovery.destroys_state.into()),
                    ("recovery_unavailable_rungs".into(), "blind-retry, restart-app, restart-metro, restart-runner, restart-device, cleanup-as-repair".into()),
                ]);
            }
        }
        if windowed {
            failure = failure.with_recovery(if budget_spent && exit.is_none() {
                RecoveryReason::BuildBudgetExhausted
            } else {
                RecoveryReason::BuildProcessFailed
            });
        }
        return Err(failure);
    }
    if compile {
        // The compile command's own time: no lock wait, slot wait, prebuild or cleanup.
        ctx.timings.push(("native_build".into(), work_ms));
        if work_ms > limit_s.saturating_mul(1000) {
            ctx.notes.push((
                "build_limit".into(),
                format!(
                    "limit {limit_s} s; the build took {} s and went on because it kept producing output; window {} s",
                    work_ms / 1000,
                    build_ceiling_seconds(limit_s)
                ),
            ));
        }
        // A forecast: the next run reads the record again, and another run may replace it first.
        let next = match build_timings_path(ctx) {
            Some(path) => {
                let sample = crate::build_timings::Sample {
                    work_s: work_ms.div_ceil(1000),
                    at: timefmt::iso8601_utc(ctx.runner.now_epoch_ms()),
                };
                let samples = crate::build_timings::append(&path, sample).unwrap_or_else(
                    |(samples, kind)| {
                        ctx.notes.push((
                            "build_timings".into(),
                            format!("this build's time could not be recorded: {kind}"),
                        ));
                        samples
                    },
                );
                crate::build_timings::learned_limit(
                    ctx.record.scenario.deadlines.build_seconds,
                    &samples,
                )
            }
            None => limit_s,
        };
        ctx.notes
            .push(("build_next_limit".into(), format!("{next} s")));
    }
    Ok(())
}

fn build_timings_path(ctx: &Ctx) -> Option<PathBuf> {
    crate::build_timings::path(
        &ctx.runs_root,
        platform_dir(ctx.record.scenario.platform),
        &ctx.record.candidate.app_id,
    )
}

// Reads this machine's earlier compile times once per run, before the limit is first used.
fn learn_build_limit(ctx: &mut Ctx) {
    if ctx.build_limit.is_some() {
        return;
    }
    let configured = ctx.record.scenario.deadlines.build_seconds;
    let limit = crate::build_timings::limit(build_timings_path(ctx).as_deref(), configured);
    if let Some(reason) = &limit.unreadable {
        ctx.notes.push((
            "build_timings".into(),
            format!("earlier build times were not used ({reason}); the configured limit of {configured} s applies"),
        ));
    }
    if limit.learned() {
        ctx.notes.push((
            "build_limit_learned".into(),
            format!(
                "limit {} s, learned from {} earlier builds on this machine (configured {configured} s)",
                limit.limit_s, limit.samples
            ),
        ));
    }
    ctx.build_limit = Some(limit);
}

fn inspect_interface_failure(
    log: &Path,
    observation: Option<&crate::ios_toolchain::Observation>,
) -> Option<crate::ios_toolchain::InterfaceFailure> {
    use std::io::{BufRead, BufReader, Read};
    use std::os::unix::fs::OpenOptionsExt;
    let file = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(log)
        .ok()?;
    let metadata = file.metadata().ok()?;
    if !metadata.is_file() {
        return None;
    }
    let mut reader = BufReader::new(file.take(metadata.len()));
    let mut line = Vec::new();
    let mut fallback = None;
    loop {
        line.clear();
        let length = (&mut reader)
            .take(64 * 1024 + 1)
            .read_until(b'\n', &mut line)
            .ok()?;
        if length == 0 {
            return fallback;
        }
        if length > 64 * 1024 {
            if !line.ends_with(b"\n") {
                reader.skip_until(b'\n').ok()?;
            }
            continue;
        }
        if let Some(failure) = std::str::from_utf8(&line)
            .ok()
            .and_then(|text| crate::ios_toolchain::classify_failure(text, observation))
        {
            if failure.cause().is_some() {
                return Some(failure);
            }
            fallback.get_or_insert(failure);
        }
    }
}

pub(crate) fn build_ios_locked(
    ctx: &mut Ctx,
    plan: &BuildPlan,
    lock_root: &Path,
) -> Result<BuildPlan, Failure> {
    claim_build_lock(ctx, lock_root)?;
    let result = with_build_window(ctx, |ctx| {
        ensure_build_budget(ctx)?;
        let refreshed = revalidate_generated_dir_plan(ctx)?;
        if refreshed.is_some() && ctx.verb != "prepare" {
            crate::events::stage("build_decision", StageState::Passed, Some("clean"), None);
            let (kb, path) = crate::run::tightest_volume(
                ctx.runner,
                &[&ctx.runs_root, &ctx.record.candidate.project_root],
            )?;
            if let Some(detail) = crate::run::clean_ios_build_shortfall(kb, path) {
                let fix = crate::run::FREE_DISK_FIX;
                return Err(Failure::new(
                    "build",
                    FailureCode::DiskBudgetExceeded,
                    format!("{detail}; {fix}"),
                    fix,
                ));
            }
        }
        let plan = refreshed.as_ref().unwrap_or(plan);
        if plan.decision == BuildDecision::Clean {
            crate::events::stage("prebuild", StageState::Running, None, None);
            run_clean_preparation(ctx, plan)?;
            crate::events::stage("prebuild", StageState::Passed, None, None);
        } else {
            crate::events::stage("prebuild", StageState::Skipped, None, None);
        }
        ensure_build_budget(ctx)?;
        if ctx.ios_generated_native && !ctx.record.candidate.project_root.join("ios").is_dir() {
            withdraw_generated_dir(ctx, "ios")?;
        }
        crate::events::stage("native_build", StageState::Running, None, None);
        build_ios(ctx)?;
        crate::events::stage("native_build", StageState::Passed, None, None);
        ensure_build_budget(ctx)?;
        recheck_candidate(ctx)?;
        let fp = recheck_fingerprint(ctx, plan, "verify")?;
        ensure_build_budget(ctx)?;
        let retirement = record_build_result(ctx, &fp)?;
        // Publication refuses to commit after expiry; spending the budget inside it still fails the build.
        ensure_build_budget(ctx)?;
        Ok(retirement)
    });
    finish_ios_build(ctx, result, retire_ios_build_output)?;
    Ok(ctx.record.build.clone().expect("build planned"))
}

fn with_build_window<T>(
    ctx: &mut Ctx,
    operation: impl FnOnce(&mut Ctx) -> Result<T, Failure>,
) -> Result<T, Failure> {
    let mut runner = crate::exec::DeadlineRunner {
        inner: ctx.runner,
        deadline_ms: ctx.build_deadline_ms.expect("iOS build window started"),
    };
    let mut scoped = Ctx {
        runner: &mut runner,
        runs_root: ctx.runs_root.clone(),
        native_cache_root: ctx.native_cache_root.clone(),
        native_store_entry: ctx.native_store_entry.take(),
        plan_fingerprint: ctx.plan_fingerprint.clone(),
        ios_observation: ctx.ios_observation.take(),
        linkage_before_build: ctx.linkage_before_build.take(),
        ios_generated_native: ctx.ios_generated_native,
        record: ctx.record.clone(),
        started_ms: ctx.started_ms,
        timings: std::mem::take(&mut ctx.timings),
        notes: std::mem::take(&mut ctx.notes),
        verb: ctx.verb,
        bundle_requests_at_launch: ctx.bundle_requests_at_launch,
        app_launched_ms: ctx.app_launched_ms,
        android_launch_url: ctx.android_launch_url.take(),
        manifest_warm: ctx.manifest_warm.take(),
        lane_owned: ctx.lane_owned,
        build_deadline_ms: ctx.build_deadline_ms,
        build_limit: ctx.build_limit.take(),
        host_wait_ms: ctx.host_wait_ms,
        continuation: ctx.continuation.clone(),
        mock_launch: ctx.mock_launch.clone(),
        check_video: None,
    };
    let result = operation(&mut scoped);
    let budget = ensure_build_budget(&mut scoped);
    ctx.record = scoped.record;
    ctx.native_store_entry = scoped.native_store_entry;
    ctx.ios_observation = scoped.ios_observation;
    ctx.linkage_before_build = scoped.linkage_before_build;
    ctx.ios_generated_native = scoped.ios_generated_native;
    ctx.timings = scoped.timings;
    ctx.notes = scoped.notes;
    ctx.bundle_requests_at_launch = scoped.bundle_requests_at_launch;
    ctx.app_launched_ms = scoped.app_launched_ms;
    ctx.android_launch_url = scoped.android_launch_url;
    ctx.manifest_warm = scoped.manifest_warm;
    ctx.lane_owned = scoped.lane_owned;
    ctx.build_deadline_ms = scoped.build_deadline_ms;
    ctx.build_limit = scoped.build_limit;
    ctx.host_wait_ms = scoped.host_wait_ms;
    // A cut for time keeps its own facts and log pointer over the generic budget failure.
    if !matches!(&result, Err(failure) if failure.code == FailureCode::BuildContended || failure.limit.is_some())
    {
        budget?;
    }
    result
}

fn finish_ios_build(
    ctx: &mut Ctx,
    result: Result<Option<CachedArtifact>, Failure>,
    retire: impl FnOnce(&mut Ctx, CachedArtifact) -> Result<(), Failure>,
) -> Result<(), Failure> {
    let released = release_ios_build_lock(ctx);
    let retirement = result?;
    released?;
    if let Some(source) = retirement {
        retire(ctx, source)?;
    }
    Ok(())
}

fn build_ios(ctx: &mut Ctx) -> Result<(), Failure> {
    ensure_running(ctx.runner, "build")?;
    let project_root = ctx.record.candidate.project_root.clone();
    let linkage = crate::ios_toolchain::Linkage::inspect(&project_root);
    ctx.note_toolchain(linkage.expo);
    ctx.linkage_before_build = Some(linkage);
    if let Some(workspace) = ctx.record.scenario.build.ios_workspace.as_ref() {
        ios::validate_workspace(&project_root, workspace)?;
    }
    let output = RunRecord::run_dir(&ctx.runs_root, &ctx.record.run_id).join("ios-build");
    std::fs::create_dir(&output)
        .map_err(|_| build_failure(ctx, "cannot exclusively create iOS build output directory"))?;
    let workspace = ctx.record.scenario.build.ios_workspace.clone();
    let (jobs, mut applied) = build_jobs(ctx);
    let arch_all = ctx.record.scenario.build.arch == Some(crate::scenario::BuildArch::All);
    let user_env = ctx.runner.env_names();
    let arm64 = ios::arm64_only(
        arch_all,
        |name| user_env.iter().any(|set| set == name),
        || crate::host_capacity::apple_silicon_answer(ctx.runner),
    );
    let mut build = ios::build_spec(
        &project_root,
        &output,
        build_work_seconds_left(ctx),
        workspace.as_ref(),
        jobs,
        arm64.is_ok(),
    );
    let mut wrapped = false;
    if workspace.is_none() && jobs.is_some() {
        let path = ctx.runner.env_var("PATH");
        match ios::cap_expo_jobs(&mut build, &output, path.as_deref(), jobs) {
            Ok(true) => wrapped = true,
            Ok(false) => applied = "uncapped (xcodebuild not found on PATH)".into(),
            Err(error) => {
                applied = format!("uncapped (the xcodebuild wrapper could not be written: {error})")
            }
        }
    }
    let label = build.label.clone();
    // After the jobs wrapper, which writes PATH anew and would drop the app's bin folder from its end.
    let built = crate::package_manager::app_cli_spec(build, ctx.record.candidate.manager(), &project_root)
        .and_then(|build| run_finite_build(ctx, &build, BuildWork::Compile));
    if wrapped {
        applied = ios::expo_jobs_applied(&output, &applied);
    }
    // Also after a partly written wrapper, so output retirement finds only the app.
    match std::fs::remove_dir_all(output.join(ios::JOBS_WRAPPER_DIR)) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => ctx
            .notes
            .push(("xcodebuild_wrapper".into(), format!("not removed: {error}"))),
        _ => {}
    }
    let arch = match arm64 {
        Ok(()) => "arm64".to_string(),
        Err(why) => format!("all ({why})"),
    };
    note_build_policy(ctx, &label, &format!("{applied}; arch {arch}"));
    built?;
    ensure_build_budget(ctx)?;
    if ctx.record.scenario.build.ios_workspace.is_some() {
        let app_id = ctx.record.candidate.app_id.clone();
        let built =
            ios::built_workspace_app(ctx.runner, &ios::workspace_products(&output), &app_id)
                .map_err(|e| {
                    ctx.notes.push((
                        "build_failure_next_action".into(),
                        "make appId and the iOS build scheme match exactly one built app, then re-run".into(),
                    ));
                    build_failure(ctx, e)
                })?;
        let name = built.file_name().expect("app has a name").to_owned();
        std::fs::rename(&built, output.join(name)).map_err(|e| {
            build_failure(
                ctx,
                format!("cannot move the built app into the output: {e}"),
            )
        })?;
    }
    let app = ios::built_app(&output).map_err(|e| build_failure(ctx, e))?;
    let artifact = ios::verify_app(
        ctx.runner,
        &app,
        &ctx.record.candidate.app_id,
        ctx.record
            .scenario
            .candidate
            .dev_client_scheme
            .as_deref()
            .expect("scheme validated"),
    )
    .map_err(|e| build_failure(ctx, e))?;
    ensure_build_budget(ctx)?;
    ctx.record.build.as_mut().expect("build planned").artifact = Some(artifact);
    ctx.save()
}

const BUILD_CEILING_S: u64 = 7200;

// The limit of compilation; the lock wait, the slot wait and prebuild read build_seconds directly.
pub(crate) fn build_limit_seconds(ctx: &Ctx) -> u64 {
    ctx.build_limit
        .as_ref()
        .map_or(ctx.record.scenario.deadlines.build_seconds, |limit| {
            limit.limit_s
        })
}

pub(crate) fn build_ceiling_seconds(limit: u64) -> u64 {
    limit.saturating_mul(3).min(BUILD_CEILING_S).max(limit)
}

// A healthy clean build was measured silent for 93 s, so the floor is 300 s.
pub(crate) fn build_idle_seconds(limit: u64) -> u64 {
    (limit / 4).clamp(300, 600)
}

// A compile's timeout: what is left of the iOS window, or the ceiling where there is none.
fn build_work_seconds_left(ctx: &Ctx) -> u64 {
    ctx.build_deadline_ms.map_or_else(
        || build_ceiling_seconds(build_limit_seconds(ctx)),
        |deadline| {
            deadline
                .saturating_sub(ctx.runner.monotonic_ms())
                .div_ceil(1000)
        },
    )
}

// Seconds left in the build window, never more than the scenario's own build deadline.
fn build_seconds_left(ctx: &Ctx) -> u64 {
    let full = ctx.record.scenario.deadlines.build_seconds;
    ctx.build_deadline_ms.map_or(full, |deadline| {
        deadline
            .saturating_sub(ctx.runner.monotonic_ms())
            .div_ceil(1000)
            .min(full)
    })
}

fn ensure_build_budget(ctx: &mut Ctx) -> Result<(), Failure> {
    ensure_running(ctx.runner, "build")?;
    if ctx
        .build_deadline_ms
        .is_some_and(|deadline| ctx.runner.monotonic_ms() >= deadline)
    {
        return Err(Failure::new(
            "build",
            FailureCode::BuildFailed,
            "the build budget was exhausted before the build was published",
            format!(
                "Inspect the build result; when this run's owned build group is retired, run qaren cleanup {} --json, then prepare again.",
                ctx.record.run_id
            ),
        )
        .with_recovery(RecoveryReason::BuildBudgetExhausted));
    }
    Ok(())
}

// Stored before the first device command, so no failed install, port mapping, Metro start or launch costs a second build.
fn store_built_apk(ctx: &mut Ctx, plan: &BuildPlan) -> Result<(), Failure> {
    match recheck_fingerprint(ctx, plan, "store") {
        Ok(fp) => {
            record_build_result(ctx, &fp)?;
            ctx.save()
        }
        // The config may be readable again after the launch, when the run checks once more and stores then.
        Err(f) if f.subreason.as_deref() == Some(EXPO_CONFIG_UNAVAILABLE) => {
            ctx.notes.push((
                "artifact_cache".into(),
                format!("not stored before the install: {}", f.detail),
            ));
            Ok(())
        }
        Err(f) => Err(f),
    }
}

pub(crate) fn build_and_ready(ctx: &mut Ctx) -> Result<(), Failure> {
    ensure_running(ctx.runner, "build")?;
    if let Some(plan) = revalidate_generated_dir_plan(ctx)? {
        crate::events::stage("build_decision", StageState::Passed, Some("clean"), None);
        crate::events::stage("prebuild", StageState::Running, None, None);
        run_clean_preparation(ctx, &plan)?;
        crate::events::stage("prebuild", StageState::Passed, None, None);
        crate::events::stage("native_build", StageState::Running, None, None);
    }
    let port = qaren_metro_port(&ctx.record.scenario);
    let deadline = ctx.record.scenario.deadlines.build_seconds;
    let project_root = ctx.record.candidate.project_root.clone();
    let spec = match ctx.record.scenario.platform {
        Platform::Ios => unreachable!("iOS builds run under build_ios_locked"),
        Platform::Android => {
            // Both routes generate an absent android/ (prebuild below, or expo run:android itself).
            if !project_root.join("android").is_dir() {
                withdraw_generated_dir(ctx, "android")?;
            }
            if let Some(emulator) = ctx.record.resources.borrowed_android() {
                if !project_root.join("android").is_dir() {
                    // Keep the slash so dir-only ignore patterns protect against mid-run candidate drift.
                    let ignored = ctx.runner.run(&CmdSpec::new(
                        "git-check-ignore",
                        "git",
                        &[
                            "-C",
                            &project_root.to_string_lossy(),
                            "check-ignore",
                            "-q",
                            "android/",
                        ],
                        20,
                    ));
                    match ignored.exit_code {
                        Some(0) if !ignored.timed_out => {}
                        Some(1) if !ignored.timed_out => {
                            return Err(Failure::new(
                                "build",
                                FailureCode::BuildFailed,
                                "android/ is absent and not git-ignored; generating it would change the candidate's native inputs during the run",
                                "add android/ to .gitignore, or generate and commit it, then re-run",
                            ));
                        }
                        _ => {
                            return Err(build_failure(
                                ctx,
                                format!(
                                    "cannot tell whether git ignores android/: {}",
                                    ignored.summary()
                                ),
                            ))
                        }
                    }
                    // Like expo run:ios, the borrowed-emulator build generates an absent native dir itself.
                    let spec = crate::package_manager::app_cli_spec(
                        native_prebuild_spec(
                            &project_root,
                            "android",
                            deadline,
                            &ctx.record.scenario.deps.registry_auth_env,
                        ),
                        ctx.record.candidate.manager(),
                        &project_root,
                    )?;
                    note_build_policy(ctx, &spec.label, "none");
                    run_finite_build(ctx, &spec, BuildWork::Prebuild)?;
                }
                if !project_root.join("android").join("gradlew").is_file() {
                    return Err(build_failure(
                        ctx,
                        format!(
                            "no Gradle wrapper at {}",
                            project_root.join("android/gradlew").display()
                        ),
                    ));
                }
                learn_build_limit(ctx);
                let (gradle_opts, applied, jobs) = gradle_build_opts(ctx, false);
                run_capped_gradle(
                    ctx,
                    &project_root,
                    &emulator.abi,
                    gradle_opts.as_deref(),
                    &applied,
                    jobs,
                )?;
                let (path, kind) =
                    locate_built_apk(&project_root).map_err(|e| build_failure(ctx, e))?;
                let sha256 = buildplan::hash_artifact(&path).map_err(|e| build_failure(ctx, e))?;
                let mut plan = ctx.record.build.clone().expect("build planned");
                plan.artifact = Some(CachedArtifact { path, sha256, kind });
                ctx.record.build = Some(plan.clone());
                ctx.save()?;
                crate::events::stage("native_build", StageState::Passed, None, None);
                store_built_apk(ctx, &plan)?;
                let plan = ctx.record.build.clone().expect("build planned");
                crate::events::stage("install_launch_ready", StageState::Running, None, None);
                run_reuse_path(ctx, &plan, ctx.runner.now_epoch_ms())?;
                return Ok(());
            }
            if ctx.mock_launch.is_some() {
                return Err(crate::mock_scenario::failure(
                    "build",
                    crate::mock_scenario::UNSUPPORTED,
                ));
            }
            let (_, serial, server_port) = ctx
                .record
                .resources
                .adb_endpoint()
                .expect("android allocated");
            let (gradle_opts, applied, _) = gradle_build_opts(ctx, true);
            let spec = crate::package_manager::app_cli_spec(
                android::build_spec(
                    &project_root,
                    &serial,
                    server_port,
                    port,
                    deadline,
                    ctx.record.scenario.build.niced(),
                    gradle_opts.as_deref(),
                ),
                ctx.record.candidate.manager(),
                &project_root,
            )?;
            note_build_policy(
                ctx,
                &spec.label,
                &format!(
                    "{applied}; native compile uncapped (expo run:android takes no init script)"
                ),
            );
            spec
        }
    };
    let build_log = RunRecord::run_dir(&ctx.runs_root, &ctx.record.run_id)
        .join("logs")
        .join("build.log");
    ensure_running(ctx.runner, "build")?;
    claim_build_slot(ctx)?;
    // No save before this spawn: a held command runs only once the record below names its group, so a qaren killed earlier
    // leaves a slot that never had a build, and the saved `Finite` lets cleanup free it.
    let spec = spec.held();
    let spawned = match ctx.runner.spawn_group(&spec, &build_log) {
        Ok(spawned) => spawned,
        Err(error) => {
            if let Err(failure) = release_build_slot(ctx) {
                ctx.notes
                    .push(("build_slot_release".into(), failure.detail.to_string()));
            }
            return Err(build_failure(
                ctx,
                format!("cannot spawn {}: {error}", spec.rendered()),
            ));
        }
    };
    ctx.record
        .resources
        .build_slot
        .as_mut()
        .expect("slot claimed")
        .work = BuildSlotWork::Metro { pgid: spawned.pgid };
    let pid = spawned.pid;
    let identity = capture_pid_identity(ctx.runner, pid);
    ctx.record.resources.metro = Some(MetroResource {
        port,
        endpoint: format!("http://127.0.0.1:{port}"),
        spawned,
        identity: identity.clone(),
        log: build_log.clone(),
    });
    ctx.record.phase = Phase::Building;
    ctx.save()?;
    let slot = ctx
        .record
        .resources
        .build_slot
        .as_ref()
        .expect("slot claimed");
    buildplan::record_holder_group(
        &slot.lock.lock_dir,
        &slot.lock.holder,
        &ctx.record.run_id,
        ctx.record
            .resources
            .metro
            .as_ref()
            .expect("metro recorded")
            .spawned
            .pgid,
    )
    .map_err(|detail| {
        build_failure(
            ctx,
            format!("cannot record the native-build-slot group: {detail}"),
        )
    })?;
    if identity.is_none() || ctx.runner.start_held(pid).is_err() {
        return Err(Failure::new(
            "build",
            FailureCode::BuildFailed,
            format!(
                "build process exited immediately; see {}",
                build_log.display()
            ),
            format!(
                "inspect the log, then qaren cleanup {} --json",
                ctx.record.run_id
            ),
        )
        .with_log(&build_log));
    }
    wait_ready(ctx)
}

// expo run:android builds, installs and starts the app: past its limit the wait goes on while the output count grows.
pub(crate) fn wait_ready(ctx: &mut Ctx) -> Result<(), Failure> {
    let log = ctx.record.resources.metro.as_ref().expect("metro spawned").log.clone();
    let baseline = ctx.runner.log_lines(&log);
    let start_ms = ctx.runner.monotonic_ms();
    let limit_s = ctx.record.scenario.deadlines.build_seconds;
    let progress = ReadyProgress::new(start_ms, limit_s, baseline);
    let window_s = progress.window_ms / 1000;
    wait_ready_until(ctx, progress.hard_ms(), None, Some(progress))?;
    let waited_ms = ctx.runner.monotonic_ms().saturating_sub(start_ms);
    ctx.timings.push(("expo_run_android".into(), waited_ms));
    if waited_ms > limit_s.saturating_mul(1000) {
        ctx.notes.push((
            "build_limit".into(),
            format!(
                "limit {limit_s} s; readiness was confirmed after {} s; window {window_s} s",
                waited_ms / 1000
            ),
        ));
    }
    Ok(())
}

const READY_TICK: Duration = Duration::from_secs(5);
const APP_DOWN_CONFIRMATIONS: u32 = 2;
// shortcut: on Android a PID still missing this long after am start counts as the exit; switch to am start -W if slow emulators need longer.
const ANDROID_FIRST_PID_GRACE_MS: u64 = 60_000;
// simctl launch returns before dyld finishes loading, so a first live PID must outlast it.
const IOS_LAUNCH_SETTLE: Duration = Duration::from_millis(1_250);

// Watches the launch qaren itself issued; a build-owned launch is not watched.
struct AppWatch {
    launched_ms: u64,
    launched_epoch_ms: u64,
    first_pid_grace_ms: u64,
    downs: u32,
}

// The time rule of the expo run:android wait; every time is monotonic ms.
struct ReadyProgress {
    start_ms: u64,
    limit_ms: u64,
    idle_ms: u64,
    window_ms: u64,
    last_count: u64,
    last_growth_ms: u64,
}

// One turn's observations. probed false: the turn's clock sample, at_ms, was after the window
// and it issued no probe. probed true: the probes returned pending at at_ms. count is what the
// count read returned, read_ms the clock after it.
struct Turn {
    probed: bool,
    at_ms: u64,
    count: Option<u64>,
    read_ms: u64,
}

#[derive(Debug, PartialEq, Eq)]
enum Step {
    Sleep(u64),
    Cut {
        ended_by: LimitEnd,
        elapsed_ms: u64,
        age_ms: u64,
    },
}

impl ReadyProgress {
    fn new(start_ms: u64, limit_s: u64, baseline: Option<u64>) -> Self {
        ReadyProgress {
            start_ms,
            limit_ms: limit_s.saturating_mul(1000),
            idle_ms: build_idle_seconds(limit_s).saturating_mul(1000),
            window_ms: build_ceiling_seconds(limit_s).saturating_mul(1000),
            last_count: baseline.unwrap_or(0),
            last_growth_ms: start_ms,
        }
    }

    fn hard_ms(&self) -> u64 {
        self.start_ms.saturating_add(self.window_ms)
    }

    // A turn issues probes only when its clock sample is within the window.
    fn admits(&self, turn_start_ms: u64) -> bool {
        turn_start_ms <= self.hard_ms()
    }

    fn decide(&mut self, turn: Turn) -> Step {
        // Growth is dated at the read's return, the earliest clock reading not before it; a
        // smaller number is a new baseline, as in the finite build's loop.
        let count = turn.count.unwrap_or(self.last_count);
        let grew = count > self.last_count;
        if grew {
            self.last_growth_ms = turn.read_ms;
        }
        self.last_count = count;
        let at = turn.at_ms;
        let limit_at = self.start_ms.saturating_add(self.limit_ms);
        // The reason is chosen on at; the facts are reported at the read's return.
        let cut = |ended_by| Step::Cut {
            ended_by,
            elapsed_ms: turn.read_ms.saturating_sub(self.start_ms),
            age_ms: turn.read_ms.saturating_sub(self.last_growth_ms),
        };
        if !turn.probed || at >= self.hard_ms() {
            return cut(LimitEnd::Window);
        }
        let idle_due = limit_at.max(self.last_growth_ms.saturating_add(self.idle_ms));
        if !grew && at >= idle_due {
            return cut(LimitEnd::NoProgress);
        }
        let due = self.hard_ms().min(idle_due);
        Step::Sleep((READY_TICK.as_millis() as u64).min(due.saturating_sub(turn.read_ms)))
    }
}

// Reads the count after a turn's last observation and returns the sleep, or the cut as a failure.
fn progress_turn(
    ctx: &mut Ctx,
    progress: &mut ReadyProgress,
    probed: bool,
    at_ms: u64,
    log: &Path,
) -> Result<Duration, Failure> {
    let count = ctx.runner.log_lines(log);
    let read_ms = ctx.runner.monotonic_ms();
    match progress.decide(Turn {
        probed,
        at_ms,
        count,
        read_ms,
    }) {
        Step::Sleep(ms) => Ok(Duration::from_millis(ms)),
        Step::Cut {
            ended_by,
            elapsed_ms,
            age_ms,
        } => Err(ready_cut(
            progress,
            ended_by,
            elapsed_ms,
            age_ms,
            log,
            ctx.record.candidate.package_manager,
        )),
    }
}

fn ready_cut(
    progress: &ReadyProgress,
    ended_by: LimitEnd,
    elapsed_ms: u64,
    age_ms: u64,
    log: &Path,
    manager: Option<Manager>,
) -> Failure {
    let (limit_s, window_s) = (progress.limit_ms / 1000, progress.window_ms / 1000);
    let (elapsed, age) = (elapsed_ms / 1000, age_ms / 1000);
    let facts = LimitFacts {
        phase: "expo_run_android".into(),
        setting: "deadlines.build_seconds".into(),
        limit_s,
        window_s,
        idle_s: Some(progress.idle_ms / 1000),
        elapsed_s: elapsed,
        ended_by,
        last_progress_age_s: Some(age),
        next_limit_s: match ended_by {
            LimitEnd::Window => (window_s < BUILD_CEILING_S).then_some(window_s),
            LimitEnd::NoProgress | LimitEnd::CommandLimit => Some(limit_s),
        },
        learned: false,
        manager,
    };
    let detail = match ended_by {
        LimitEnd::NoProgress => format!(
            "QaReN stopped waiting for expo run:android after {elapsed} s. The {limit_s} s limit was reached and the wait observed no increase in the output count for {age} s. QaReN sent no signal to the process; run this run's cleanup to retire its recorded group; see {}",
            log.display()
        ),
        LimitEnd::Window | LimitEnd::CommandLimit => format!(
            "QaReN stopped waiting for expo run:android after {elapsed} s: the wait reached the end of its window of {window_s} s; the age since the last observed count increase, or since wait entry if none was observed, was {age} s; QaReN sent no signal to the process; run this run's cleanup to retire its recorded group; see {}",
            log.display()
        ),
    };
    let remedy = facts.remedy();
    Failure::new("build", FailureCode::ReadyDeadlineExceeded, detail, remedy)
        .with_log(log)
        .with_limit(facts)
}

enum Readiness {
    Ready(Option<u32>),
    // The watched app is alive but Metro is not ready yet.
    AppAlive,
    Pending,
    AppDown,
}

fn wait_ready_until(
    ctx: &mut Ctx,
    deadline: u64,
    mut watch: Option<AppWatch>,
    mut progress: Option<ReadyProgress>,
) -> Result<(), Failure> {
    let metro_resource = ctx.record.resources.metro.clone().expect("metro spawned");
    let identity = metro_resource.identity.clone().expect("identity captured");
    let mut build_completion = crate::native_build_slot::GradleCompletion::for_run(&ctx.record);
    let mut slot_release_error = None;
    loop {
        if let Some(completion) = build_completion.as_mut() {
            match completion.poll() {
                Ok(true) => {
                    ctx.record.resources.build_slot = None;
                    ctx.save()?;
                    build_completion = None;
                }
                Ok(false) => {}
                Err(detail) => {
                    if slot_release_error.as_ref() != Some(&detail) {
                        ctx.notes.push((
                            "build_slot".into(),
                            format!("native-build-slot retained: {detail}"),
                        ));
                        slot_release_error = Some(detail);
                    }
                }
            }
        }
        ensure_running(ctx.runner, "build")?;
        if let Some(progress) = progress.as_mut() {
            let turn_ms = ctx.runner.monotonic_ms();
            if !progress.admits(turn_ms) {
                progress_turn(ctx, progress, false, turn_ms, &metro_resource.log)?;
            }
        }
        if probe_pid_identity(ctx.runner, &identity) == PidLiveness::Dead {
            refuse_stopped_start(ctx, &metro_resource)?;
            return Err(Failure::new(
                "build",
                FailureCode::BuildFailed,
                format!(
                    "build/metro process exited; see {}",
                    metro_resource.log.display()
                ),
                format!(
                    "inspect the log, then qaren cleanup {} --json",
                    ctx.record.run_id
                ),
            )
            .with_log(&metro_resource.log));
        }
        match ready_probes(ctx, &metro_resource, watch.is_some()) {
            Readiness::Ready(pid) => {
                let mut settled = true;
                if let (Some(mut launch), Some(pid)) = (watch.take(), pid) {
                    ctx.runner.sleep(IOS_LAUNCH_SETTLE);
                    let udid = ctx
                        .record
                        .resources
                        .ios_simulator
                        .clone()
                        .expect("ios allocated")
                        .udid;
                    let app_id = ctx.record.candidate.app_id.clone();
                    let launchctl = ctx.runner.run(&ios::launchctl_list_spec(&udid));
                    match launchctl
                        .ok()
                        .then(|| ios::app_pid_in_launchctl(&launchctl.stdout, &app_id))
                    {
                        Some(None) => {
                            launch.downs = 1;
                            watch = Some(launch);
                            settled = false;
                        }
                        Some(Some(now)) if now != pid => {
                            let since =
                                ctx.runner.monotonic_ms().saturating_sub(launch.launched_ms);
                            return Err(app_exited_failure(ctx, &launch, since));
                        }
                        Some(Some(_)) => {}
                        // An unreadable settle probe proves nothing; keep watching and settle again.
                        None => {
                            watch = Some(launch);
                            settled = false;
                        }
                    }
                }
                if settled {
                    ensure_running(ctx.runner, "build")?;
                    return Ok(());
                }
            }
            Readiness::AppDown => {
                if let Some(watch) = watch.as_mut() {
                    watch.downs += 1;
                    let since = ctx.runner.monotonic_ms().saturating_sub(watch.launched_ms);
                    if watch.downs >= APP_DOWN_CONFIRMATIONS && since >= watch.first_pid_grace_ms {
                        return Err(app_exited_failure(ctx, watch, since));
                    }
                }
            }
            Readiness::AppAlive => {
                if let Some(watch) = watch.as_mut() {
                    watch.downs = 0;
                }
            }
            Readiness::Pending => {}
        }
        if let Some(progress) = progress.as_mut() {
            let at_ms = ctx.runner.monotonic_ms();
            let sleep = progress_turn(ctx, progress, true, at_ms, &metro_resource.log)?;
            if !sleep.is_zero() {
                ctx.runner.sleep(sleep);
            }
            continue;
        }
        if ctx.runner.monotonic_ms() >= deadline {
            return Err(Failure::new(
                "build",
                FailureCode::ReadyDeadlineExceeded,
                format!(
                    "readiness probes did not all pass within {}s; see {}",
                    ctx.record.scenario.deadlines.build_seconds,
                    metro_resource.log.display()
                ),
                format!(
                    "inspect the log, then qaren cleanup {} --json",
                    ctx.record.run_id
                ),
            )
            .with_log(&metro_resource.log));
        }
        ctx.runner.sleep(READY_TICK);
    }
}

// A watched launch probes the app even while Metro is not ready, so a stalled Metro cannot hide its exit.
fn ready_probes(ctx: &mut Ctx, metro_resource: &MetroResource, watched: bool) -> Readiness {
    let port_output = ctx.runner.run(&metro::port_owner_spec(metro_resource.port));
    let port_ours = match metro::parse_port_owner(&port_output) {
        metro::PortOwners::Owned(pid) => {
            metro::pgid_of(ctx.runner, pid) == Some(metro_resource.spawned.pgid)
        }
        _ => false,
    };
    let metro_ready = port_ours && metro::metro_responding(ctx.runner, metro_resource.port);
    if !metro_ready && !watched {
        return Readiness::Pending;
    }
    let app_id = ctx.record.candidate.app_id.clone();
    let app = match ctx.record.scenario.platform {
        Platform::Ios => {
            let sim = ctx
                .record
                .resources
                .ios_simulator
                .clone()
                .expect("ios allocated");
            let container = ctx.runner.run(&ios::app_container_spec(&sim.udid, &app_id));
            if !container.ok() {
                return Readiness::Pending;
            }
            let launchctl = ctx.runner.run(&ios::launchctl_list_spec(&sim.udid));
            if !launchctl.ok() {
                Readiness::Pending
            } else if let Some(pid) = ios::app_pid_in_launchctl(&launchctl.stdout, &app_id) {
                Readiness::Ready(Some(pid))
            } else {
                Readiness::AppDown
            }
        }
        Platform::Android => {
            let Some((adb, serial, server_port)) = ctx.record.resources.adb_endpoint() else {
                return Readiness::Pending;
            };
            let installed = ctx.runner.run(&android::pm_path_spec(
                &adb,
                server_port,
                &serial,
                &app_id,
                30,
            ));
            if !installed.ok() || !installed.stdout.contains("package:") {
                return Readiness::Pending;
            }
            let running = ctx
                .runner
                .run(&android::pidof_spec(&adb, server_port, &serial, &app_id));
            let pid = running
                .stdout
                .split_whitespace()
                .any(|t| t.parse::<u32>().is_ok());
            // pidof exits 1 with no output when no process matches; anything else is an adb fault.
            let no_process = !running.timed_out
                && (running.ok() || running.exit_code == Some(1))
                && running.stdout.trim().is_empty()
                && running.stderr.trim().is_empty();
            if running.ok() && pid {
                Readiness::Ready(None)
            } else if no_process {
                Readiness::AppDown
            } else {
                Readiness::Pending
            }
        }
    };
    match app {
        Readiness::Ready(_) if !metro_ready => Readiness::AppAlive,
        app => app,
    }
}

fn app_exited_failure(ctx: &mut Ctx, watch: &AppWatch, since_ms: u64) -> Failure {
    let app_id = ctx.record.candidate.app_id.clone();
    let mut detail = format!(
        "{app_id} was not running {}s after qaren launched it; the app exited instead of starting",
        since_ms / 1000
    );
    let retry = "then re-run";
    let next_action = match ctx.record.resources.ios_simulator.clone() {
        Some(sim) => {
            let reports = ctx
                .runner
                .env_var("HOME")
                .map(|home| Path::new(&home).join("Library/Logs/DiagnosticReports"));
            let since = std::time::UNIX_EPOCH
                + Duration::from_millis(watch.launched_epoch_ms.saturating_sub(5_000));
            let facts = reports
                .as_deref()
                .and_then(|dir| ios::recent_crash_facts(dir, &app_id, &sim.udid, since));
            match &facts {
                Some(facts) => detail.push_str(&format!("; crash report: {}", facts.words())),
                None => detail.push_str("; no crash report for this simulator was found"),
            }
            match facts
                .filter(|f| f.missing_library_embedded)
                .and_then(|f| f.missing_library)
                .filter(|l| l.ends_with(".framework"))
            {
                Some(library) => format!(
                    "the installed build cannot load {library}, which usually means an inconsistent CocoaPods install (for example prebuilt React Native pods mixed with source pods); delete ios/Pods and reinstall the pods, or run expo prebuild --clean for a generated ios dir, {retry}"
                ),
                None => format!(
                    "read the newest {app_id} crash report in ~/Library/Logs/DiagnosticReports, fix the crash, {retry}"
                ),
            }
        }
        None => format!("read adb logcat for the {app_id} crash, fix it, {retry}"),
    };
    // Failing with owned resources replaces next_action with cleanup, so the remedy rides in detail too.
    detail.push_str(&format!("; {next_action}"));
    Failure::new("build", FailureCode::AppExitedAtLaunch, detail, next_action)
}

fn ios_app_running(ctx: &mut Ctx, udid: &str, app_id: &str) -> bool {
    let launchctl = ctx.runner.run(&ios::launchctl_list_spec(udid));
    launchctl.ok() && ios::app_running_in_launchctl(&launchctl.stdout, app_id)
}

fn dry_run_receipt(
    runner: &mut dyn Runner,
    scenario: &Scenario,
    cand: &crate::candidate::Candidate,
    scenario_path: &Path,
    scenario_sha256: &str,
    run_id: &str,
    started_ms: u64,
    native_cache_root: &Path,
    borrowed: Option<&ios::Simulator>,
    boot_device: bool,
    sim_name: &str,
    pool_mode: bool,
) -> Result<Receipt, Failure> {
    let now = runner.now_epoch_ms();
    let mut receipt = Receipt::new(
        "prepare",
        run_id,
        ReceiptResult::Planned,
        "planned",
        timefmt::iso8601_utc(now),
    );
    receipt.scenario = Some(crate::receipt::ScenarioIdentity {
        name: scenario.name.clone(),
        platform: match scenario.platform {
            Platform::Ios => "ios".to_string(),
            Platform::Android => "android".to_string(),
        },
        path: scenario_path.to_path_buf(),
        sha256: scenario_sha256.to_string(),
    });
    receipt.candidate = Some(cand.clone());
    if let (Manager::Pnpm, NodePin::Unusable(why)) = (cand.manager(), crate::node_pin::read(&cand.project_root)) {
        receipt.outcomes.insert(
            "node_pin".to_string(),
            format!("{why}. This dry run asked the app on the computer's Node; a run stops when its own install does not bring the Node that the app asks for"),
        );
    }
    let platform = platform_dir(scenario.platform);
    // Handoff mode plans no build decision and no Metro/adb/build commands:
    // qaren stops at allocation and the qaren session owns the rest.
    if scenario.build.owner == BuildOwner::Qaren {
        let mut deps_args = vec!["install", "--frozen-lockfile"];
        if scenario.deps.policy == DepsPolicy::RequirePrewarm {
            deps_args.push("--offline");
        }
        let mut planned: Vec<CmdSpec> = vec![CmdSpec::new(
            "pnpm-install",
            "pnpm",
            &deps_args,
            scenario.deadlines.install_deps_seconds,
        )
        .registry_auth_env(&scenario.deps.registry_auth_env)];
        if scenario.platform == Platform::Ios {
            let ios_spec = scenario.ios.as_ref().expect("validated");
            planned.push(ios::create_spec(
                &ios::sim_name(run_id),
                &ios_spec.device_type,
                &ios_spec.runtime,
            ));
            planned.push(ios::bootstatus_spec(
                "<udid>",
                scenario.deadlines.device_boot_seconds,
            ));
        }
        let planned = app_planned(planned, cand);
        receipt.planned_commands = planned.iter().map(|s| s.rendered()).collect();
        receipt
            .outcomes
            .insert("build_owner".to_string(), "qaren".to_string());
        receipt.outcomes.insert(
            "handoff".to_string(),
            "would be issued after allocation".to_string(),
        );
        receipt.commands_executed = runner.commands_executed();
        receipt
            .timings_ms
            .insert("total".to_string(), now.saturating_sub(started_ms));
        receipt.next_action =
            "re-run without --dry-run to allocate and issue the handoff".to_string();
        return Ok(receipt);
    }
    // The plan is read-only: the same fingerprint + cache-state decision the
    // real prepare would take, made visible without allocating anything.
    match fingerprint::compute_planned(
        runner,
        &cand.repo_root,
        &cand.project_root,
        platform,
        cand.package_manager,
    ) {
        Ok(fp) => {
            let fp = fp.with_ios_workspace(scenario.build.ios_workspace.as_ref());
            let mut notes = Vec::new();
            let (state, state_evidence) = load_cache_state(
                &cand.repo_root,
                platform,
                &cand.app_id,
                &fp.value,
                &mut notes,
            );
            let store = cached_artifact(
                native_cache_root,
                platform,
                &cand.app_id,
                &fp,
                &state,
                &mut notes,
            )?;
            receipt.outcomes.extend(notes);
            let inputs = buildplan::DecisionInputs {
                platform,
                app_id: &cand.app_id,
                worktree_root: &cand.repo_root,
                candidate_sha: &cand.git_sha,
                fingerprint: &fp.value,
                fingerprint_parts: &fp.parts,
                fingerprint_complete: fp.complete,
                incompleteness: &fp.incompleteness,
                expo_unavailable: fp.expo_unavailable.as_deref(),
                scheme: scenario.candidate.dev_client_scheme.as_deref(),
                force_clean: scenario.build.strategy == BuildStrategy::Clean,
                native_dir_exists: cand.project_root.join(platform).is_dir(),
                native_dir_in_candidate: fp.native_dir_in_candidate,
            };
            let mut plan = buildplan::decide(&inputs, &state, store);
            if let Some(evidence) = state_evidence {
                plan.evidence.insert(0, OutputText::from_output(&evidence));
            }
            receipt.build = Some(plan);
            receipt.outcomes.extend(fingerprint_notes(&fp));
        }
        Err(failure) => {
            receipt.outcomes.insert(
                "build_plan".to_string(),
                format!("unavailable: {}", failure.detail),
            );
        }
    }
    let port = qaren_metro_port(scenario);
    let deadlines = &scenario.deadlines;
    let mut deps_args = vec!["install", "--frozen-lockfile"];
    if scenario.deps.policy == DepsPolicy::RequirePrewarm {
        deps_args.push("--offline");
    }
    let mut planned: Vec<CmdSpec> = vec![CmdSpec::new(
        "pnpm-install",
        "pnpm",
        &deps_args,
        deadlines.install_deps_seconds,
    )
    .registry_auth_env(&scenario.deps.registry_auth_env)];
    let reuse = receipt
        .build
        .as_ref()
        .is_some_and(|p| p.decision == BuildDecision::Reuse);
    match scenario.platform {
        Platform::Ios => {
            let ios_spec = scenario.ios.as_ref().expect("validated");
            let udid = borrowed.map_or("<udid>", |sim| sim.udid.as_str());
            match borrowed {
                None => {
                    planned.push(ios::create_spec(
                        sim_name,
                        &ios_spec.device_type,
                        &ios_spec.runtime,
                    ));
                    planned.push(ios::bootstatus_spec(udid, deadlines.device_boot_seconds));
                }
                Some(sim) if boot_device && sim.state == ios::SimState::Shutdown => {
                    planned.push(ios::bootstatus_spec(udid, deadlines.device_boot_seconds));
                }
                Some(_) => {}
            }
            if pool_mode {
                receipt.outcomes.insert(
                    "device_pool".to_string(),
                    match borrowed {
                        // The dry run removes nothing; the claim skips the member if its store stays.
                        Some(sim) => {
                            format!("would reuse {} if its log store can be cleared", sim.udid)
                        }
                        None => format!("would create {sim_name}"),
                    },
                );
                if borrowed.is_some() {
                    planned.push(ios::uninstall_app_spec(udid, &cand.app_id));
                    planned.push(ios::keychain_reset_spec(udid));
                }
            }
            if let Some(sim) = borrowed {
                receipt.device = Some(crate::receipt::DeviceIdentity {
                    ios_udid: Some(sim.udid.clone()),
                    ios_name: Some(sim.name.clone()),
                    ios_device_type: Some(sim.device_type.clone()),
                    ios_runtime: Some(sim.runtime.clone()),
                    ..Default::default()
                });
            }
            planned.push(metro::start_spec(
                &cand.project_root,
                port,
                metro::Listen::Loopback,
                metro::expo_online(runner),
                &[],
                None,
            ));
            planned.push(ios::build_spec(
                &cand.project_root,
                Path::new("<run_dir>/ios-build"),
                deadlines.build_seconds,
                scenario.build.ios_workspace.as_ref(),
                None,
                false,
            ));
            planned.push(ios::install_app_spec(
                udid,
                Path::new("<run_dir>/ios-build/<verified-app>.app"),
            ));
            planned.push(metro::request_probe_spec(port));
            planned.push(metro::manifest_spec(port, "ios"));
            planned.extend(ios::lane_read_specs(udid));
            planned.extend(ios::devmenu_defaults_specs(udid, &cand.app_id));
            planned.push(ios::launch_spec(udid, &cand.app_id, port));
            planned.push(ios::app_container_spec(udid, &cand.app_id));
            planned.push(ios::launchctl_list_spec(udid));
        }
        Platform::Android if scenario.android_usb.is_some() => {
            let usb = scenario.android_usb.as_ref().expect("checked");
            let usb_adb_server_port = usb
                .adb_server_port
                .expect("validated qaren-owned usb scenario");
            planned.push(android::usb_adb_server_spec(
                Path::new("<android_home>/platform-tools/adb"),
                usb_adb_server_port,
                &usb.serial,
                Path::new("<home>/.android/adbkey"),
            ));
            planned.push(android::adb_get_state_spec(
                Path::new("<android_home>/platform-tools/adb"),
                usb_adb_server_port,
                &usb.serial,
            ));
            planned.push(android::build_spec(
                &cand.project_root,
                &usb.serial,
                usb_adb_server_port,
                port,
                deadlines.build_seconds,
                false,
                None,
            ));
        }
        Platform::Android => {
            let android_spec = scenario.android.as_ref().expect("validated");
            let holder = android::holder(run_id);
            planned.push(android::farm_status_spec(
                &android_spec.ssh_host,
                &android_spec.farm_path,
            ));
            planned.push(android::farm_start_spec(
                &android_spec.ssh_host,
                &android_spec.farm_path,
                android_spec.slot,
                &holder,
                deadlines.device_boot_seconds,
            ));
            planned.push(android::tunnel_spec(&android_spec.ssh_host, 0));
            planned.push(android::fetch_adbkey_spec(&android_spec.ssh_host));
            planned.push(android::adb_server_spec(
                Path::new("<android_home>/platform-tools/adb"),
                android_spec.adb_server_port,
                "127.0.0.1:<adb_port>",
                Path::new("<run_dir>/nuc-adbkey"),
            ));
            planned.push(android::adb_connect_spec(
                Path::new("<android_home>/platform-tools/adb"),
                android_spec.adb_server_port,
                "127.0.0.1:<adb_port>",
            ));
            planned.push(android::adb_get_state_spec(
                Path::new("<android_home>/platform-tools/adb"),
                android_spec.adb_server_port,
                "127.0.0.1:<adb_port>",
            ));
            planned.push(android::build_spec(
                &cand.project_root,
                "127.0.0.1:<adb_port>",
                android_spec.adb_server_port,
                port,
                deadlines.build_seconds,
                false,
                None,
            ));
        }
    }
    if receipt
        .build
        .as_ref()
        .is_some_and(|plan| plan.decision == BuildDecision::Clean && plan.regenerate_native_dir)
    {
        let compile = planned
            .iter()
            .position(|spec| {
                matches!(
                    spec.label.as_str(),
                    "expo-run-ios" | "xcodebuild-ios" | "expo-run-android"
                )
            })
            .expect("every platform build plan contains a compilation command");
        let preparation = if scenario.platform == Platform::Ios {
            planned
                .iter()
                .position(|spec| spec.label == "expo-start")
                .expect("iOS starts Metro before compilation")
        } else {
            compile
        };
        planned.insert(
            preparation,
            native_prebuild_spec(
                &cand.project_root,
                platform,
                deadlines.build_seconds,
                &scenario.deps.registry_auth_env,
            ),
        );
    }
    // Reuse installs the cached binary instead of compiling.
    if reuse {
        let artifact_path = receipt
            .build
            .as_ref()
            .and_then(|p| p.artifact.as_ref())
            .map(|a| a.path.clone())
            .unwrap_or_else(|| PathBuf::from("<cached-artifact>"));
        let scheme = scenario
            .candidate
            .dev_client_scheme
            .as_deref()
            .unwrap_or("<scheme>");
        let url = devclient::launch_url(scheme, port);
        planned.retain(|c| {
            !matches!(
                c.label.as_str(),
                "expo-run-ios"
                    | "xcodebuild-ios"
                    | "expo-run-android"
                    | "simctl-install"
                    | "simctl-launch"
                    | "expo-start"
                    | "metro-request-probe"
                    | "metro-manifest"
                    | "simctl-lane-read"
                    | "simctl-devmenu-defaults"
                    | "simctl-app-container"
                    | "simctl-launchctl"
            )
        });
        match scenario.platform {
            Platform::Ios => {
                let udid = borrowed.map_or("<udid>", |sim| sim.udid.as_str());
                planned.push(metro::start_spec(
                    &cand.project_root,
                    port,
                    metro::Listen::Loopback,
                    metro::expo_online(runner),
                    &[],
                    None,
                ));
                planned.push(ios::install_app_spec(udid, &artifact_path));
                planned.push(metro::request_probe_spec(port));
                planned.push(metro::manifest_spec(port, "ios"));
                planned.extend(ios::lane_read_specs(udid));
                planned.extend(ios::devmenu_defaults_specs(udid, &cand.app_id));
                planned.push(ios::launch_spec(udid, &cand.app_id, port));
                planned.push(ios::app_container_spec(udid, &cand.app_id));
                planned.push(ios::launchctl_list_spec(udid));
            }
            Platform::Android => {
                let adb = Path::new("<android_home>/platform-tools/adb");
                let (serial, server_port) = match (&scenario.android_usb, &scenario.android) {
                    (Some(usb), _) => (
                        usb.serial.clone(),
                        usb.adb_server_port
                            .expect("validated qaren-owned usb scenario"),
                    ),
                    (None, Some(farm)) => {
                        ("127.0.0.1:<adb_port>".to_string(), farm.adb_server_port)
                    }
                    (None, None) => unreachable!("validated android scenario"),
                };
                planned.push(android::adb_install_spec(
                    adb,
                    server_port,
                    &serial,
                    &artifact_path,
                ));
                planned.push(android::adb_reverse_spec(adb, server_port, &serial, port));
                planned.push(metro::start_spec(
                    &cand.project_root,
                    port,
                    metro::Listen::Default,
                    metro::expo_online(runner),
                    &[],
                    None,
                ));
                planned.push(android_request_probe_spec(port));
                planned.push(metro::manifest_spec(port, "android"));
                planned.push(android::devmenu_current_user_spec(adb, server_port, &serial));
                planned.push(android::devmenu_pidof_spec(
                    adb,
                    server_port,
                    &serial,
                    &cand.app_id,
                ));
                planned.push(android::devmenu_prefs_read_spec(
                    adb,
                    server_port,
                    &serial,
                    &cand.app_id,
                ));
                planned.push(android::devmenu_pidof_spec(
                    adb,
                    server_port,
                    &serial,
                    &cand.app_id,
                ));
                planned.push(android::devmenu_prefs_write_spec(
                    adb,
                    server_port,
                    &serial,
                    &cand.app_id,
                    115,
                ));
                planned.push(android::devmenu_prefs_read_spec(
                    adb,
                    server_port,
                    &serial,
                    &cand.app_id,
                ));
                planned.push(android::devmenu_pidof_spec(
                    adb,
                    server_port,
                    &serial,
                    &cand.app_id,
                ));
                planned.push(android::am_start_deeplink_spec(
                    adb,
                    server_port,
                    &serial,
                    &url,
                    &cand.app_id,
                ));
            }
        }
    }
    let planned = app_planned(planned, &cand);
    // The tunnel port comes from farm status at allocate time; render the
    // placeholder instead of the literal 0 used to build the spec.
    receipt.planned_commands = planned
        .iter()
        .map(|s| {
            s.rendered().replace(
                "127.0.0.1:0:127.0.0.1:0",
                "127.0.0.1:<adb_port>:127.0.0.1:<adb_port>",
            )
        })
        .collect();
    receipt.commands_executed = runner.commands_executed();
    receipt.timings_ms.insert(
        "total".to_string(),
        runner.now_epoch_ms().saturating_sub(started_ms),
    );
    receipt.next_action = "re-run without --dry-run to allocate resources".to_string();
    Ok(receipt)
}

// Android arms Metro's request count before launch only with this much warm-up left, with a short limit.
const ANDROID_REQUEST_PROBE_MIN_LEFT_MS: u64 = 15_000;
const ANDROID_REQUEST_PROBE_SECONDS: u64 = 5;
// 70 s for at most seven 10 s preference commands, leaving 80 s for the start itself.
const ANDROID_DEVMENU_HIDE_MIN_LEFT_MS: u64 = 150_000;

fn hide_android_dev_button(
    ctx: &mut Ctx,
    adb: &Path,
    server_port: u16,
    serial: &str,
    deadline: u64,
) -> Result<(), Failure> {
    let record_unconfirmed = |ctx: &mut Ctx, step: &str| {
        ctx.notes.push((
            "dev_menu_defaults".to_string(),
            format!("unconfirmed ({step})"),
        ));
    };
    let app_id = ctx.record.candidate.app_id.clone();
    if app_id.is_empty()
        || !app_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'_')
    {
        record_unconfirmed(ctx, "app id");
        return Ok(());
    }
    if deadline.saturating_sub(ctx.runner.monotonic_ms()) < ANDROID_DEVMENU_HIDE_MIN_LEFT_MS {
        record_unconfirmed(ctx, "budget");
        return Ok(());
    }
    ensure_running(ctx.runner, "build")?;
    let user = ctx
        .runner
        .run(&android::devmenu_current_user_spec(adb, server_port, serial));
    if !user.ok() || user.stdout.trim() != "0" {
        record_unconfirmed(ctx, "user");
        return Ok(());
    }
    let pidof_spec = android::devmenu_pidof_spec(adb, server_port, serial, &app_id);
    ensure_running(ctx.runner, "build")?;
    match android::devmenu_process_read(&ctx.runner.run(&pidof_spec)) {
        android::ProcessRead::Absent => {}
        android::ProcessRead::Running => {
            record_unconfirmed(ctx, "app running");
            return Ok(());
        }
        android::ProcessRead::Unreadable => {
            record_unconfirmed(ctx, "process unreadable");
            return Ok(());
        }
    }
    let read_spec = android::devmenu_prefs_read_spec(adb, server_port, serial, &app_id);
    ensure_running(ctx.runner, "build")?;
    let read = ctx.runner.run_private(&read_spec, &[]);
    let existing = match (read.timed_out(), read.exit_code()) {
        (false, Some(3)) if read.stdout().is_empty() => None,
        (false, Some(0)) => Some(read.stdout()),
        (false, Some(5)) => {
            record_unconfirmed(ctx, "backup");
            return Ok(());
        }
        _ => {
            record_unconfirmed(ctx, "read");
            return Ok(());
        }
    };
    let content = match android::devmenu_prefs_hide_fab(existing) {
        android::DevMenuPrefs::Hidden => return Ok(()),
        android::DevMenuPrefs::Unrecognised => {
            record_unconfirmed(ctx, "file");
            return Ok(());
        }
        android::DevMenuPrefs::Write(content) => content,
    };
    ensure_running(ctx.runner, "build")?;
    match android::devmenu_process_read(&ctx.runner.run(&pidof_spec)) {
        android::ProcessRead::Absent => {}
        android::ProcessRead::Running => {
            record_unconfirmed(ctx, "app running");
            return Ok(());
        }
        android::ProcessRead::Unreadable => {
            record_unconfirmed(ctx, "process unreadable");
            return Ok(());
        }
    }
    let write_spec =
        android::devmenu_prefs_write_spec(adb, server_port, serial, &app_id, content.len());
    ensure_running(ctx.runner, "build")?;
    let write = ctx.runner.run_private(&write_spec, content.as_bytes());
    ensure_running(ctx.runner, "build")?;
    let readback = ctx.runner.run_private(&read_spec, &[]);
    if readback.timed_out()
        || readback.exit_code() != Some(0)
        || !android::devmenu_prefs_fab_hidden(readback.stdout())
    {
        record_unconfirmed(ctx, if write.timed_out() { "write" } else { "readback" });
        return Ok(());
    }
    ensure_running(ctx.runner, "build")?;
    match android::devmenu_process_read(&ctx.runner.run(&pidof_spec)) {
        android::ProcessRead::Absent => {}
        android::ProcessRead::Running => record_unconfirmed(ctx, "app running"),
        android::ProcessRead::Unreadable => record_unconfirmed(ctx, "process unreadable"),
    }
    Ok(())
}

fn android_request_probe_spec(port: u16) -> CmdSpec {
    let mut probe = metro::request_probe_spec(port);
    probe.timeout_seconds = ANDROID_REQUEST_PROBE_SECONDS;
    probe
}

// Both counts or none; the core refuses a count above the largest exact JSON integer.
pub fn android_launch_counts(
    requests: Option<u64>,
    outcomes: Option<(u64, u64)>,
) -> Option<(u64, (u64, u64))> {
    const MAX_EXACT: u64 = 9_007_199_254_740_991;
    let (requests, (completed, failed)) = (requests?, outcomes?);
    [requests, completed, failed]
        .iter()
        .all(|&count| count <= MAX_EXACT)
        .then_some((requests, (completed, failed)))
}

fn run_launch_command(
    ctx: &mut Ctx,
    spec: &CmdSpec,
    deadline: u64,
    attempts: &mut usize,
    receipt: &mut dyn FnMut(&mut Ctx) -> bool,
) -> Result<crate::exec::CmdOutput, Failure> {
    let mut last = None;
    while let Some(output) = run_budgeted_attempt(ctx, spec, deadline, attempts)? {
        // A launcher that outlives its bound may have started the app; never terminate it without this receipt.
        if !output.timed_out || receipt(ctx) {
            if output.timed_out {
                ctx.notes
                    .push(("launch_proof".into(), "launchctl-job".into()));
            }
            return Ok(output);
        }
        // The launcher may have started the app before it timed out: a second named launch could start it twice.
        if ctx.names_mock(spec) {
            return Ok(output);
        }
        last = Some(output);
    }
    last.ok_or_else(|| launch_deadline_spent(&ctx.record.run_id))
}

fn launch_deadline_spent(run_id: &str) -> Failure {
    Failure::new(
        "build",
        FailureCode::ReadyDeadlineExceeded,
        "preparation deadline spent before dev-client launch",
        format!("run qaren cleanup {run_id} --json, then retry prepare"),
    )
}

// Command limits are whole seconds: under one second left, wait it out and record the budget spent.
fn remaining_budget(ctx: &mut Ctx, deadline: u64) -> Result<Option<u64>, Failure> {
    let remaining_ms = deadline.saturating_sub(ctx.runner.monotonic_ms());
    if remaining_ms >= 1000 {
        return Ok(Some(remaining_ms));
    }
    ctx.runner.sleep(Duration::from_millis(remaining_ms));
    ensure_running(ctx.runner, "build")?;
    ctx.notes
        .push(("launch_ready_budget".into(), "spent".into()));
    Ok(None)
}

// None once the shared preparation budget is spent; each attempt is recorded in the receipt.
fn run_budgeted_attempt(
    ctx: &mut Ctx,
    spec: &CmdSpec,
    deadline: u64,
    attempts: &mut usize,
) -> Result<Option<crate::exec::CmdOutput>, Failure> {
    Ok(run_budgeted_attempt_limited(ctx, spec, deadline, attempts)?.map(|(output, _)| output))
}

// The same attempt, with the whole-second limit it was dispatched with.
fn run_budgeted_attempt_limited(
    ctx: &mut Ctx,
    spec: &CmdSpec,
    deadline: u64,
    attempts: &mut usize,
) -> Result<Option<(crate::exec::CmdOutput, u64)>, Failure> {
    ensure_running(ctx.runner, "build")?;
    let Some(remaining_ms) = remaining_budget(ctx, deadline)? else {
        return Ok(None);
    };
    let mut bounded = spec.clone();
    bounded.timeout_seconds = bounded.timeout_seconds.min(remaining_ms / 1000);
    let mut output = ctx.runner.run(&bounded);
    if ctx.names_mock(spec) {
        output.stdout.clear();
        output.stderr = "[private output withheld]".into();
    }
    *attempts += 1;
    let label = format!("{}_attempt_{}", spec.label, attempts);
    ctx.timings.push((label.clone(), output.duration_ms));
    ctx.notes.push((
        label,
        format!(
            "{}; timeout_seconds={}",
            if matches!(
                spec.label.as_str(),
                "metro-manifest" | "metro-request-probe" | "watchman-volume-probe"
            ) {
                format!("ok={}; timed out={}", output.ok(), output.timed_out)
            } else {
                output.summary()
            },
            bounded.timeout_seconds
        ),
    ));
    ensure_running(ctx.runner, "build")?;
    Ok(Some((output, bounded.timeout_seconds)))
}

fn run_budgeted_private(
    ctx: &mut Ctx,
    spec: &CmdSpec,
    input: &[u8],
    deadline: u64,
    attempts: &mut usize,
) -> Result<Option<crate::exec::PrivateOutput>, Failure> {
    ensure_running(ctx.runner, "build")?;
    let remaining_ms = deadline.saturating_sub(ctx.runner.monotonic_ms());
    if remaining_ms < 1000 {
        ctx.runner.sleep(Duration::from_millis(remaining_ms));
        ensure_running(ctx.runner, "build")?;
        ctx.notes
            .push(("launch_ready_budget".into(), "spent".into()));
        return Ok(None);
    }
    let mut bounded = spec.clone();
    bounded.timeout_seconds = bounded.timeout_seconds.min(remaining_ms / 1000);
    let output = ctx.runner.run_private(&bounded, input);
    *attempts += 1;
    let label = format!("{}_attempt_{}", spec.label, attempts);
    ctx.timings.push((label.clone(), output.duration_ms()));
    ctx.notes.push((
        label,
        format!(
            "ok={}; timed out={}; timeout_seconds={}",
            output.exit_code() == Some(0) && !output.timed_out(),
            output.timed_out(),
            bounded.timeout_seconds
        ),
    ));
    ensure_running(ctx.runner, "build")?;
    Ok(Some(output))
}

fn warm_dev_client_manifest(ctx: &mut Ctx, port: u16, deadline: u64) -> Result<(), Failure> {
    ensure_running(ctx.runner, "build")?;
    if deadline.saturating_sub(ctx.runner.monotonic_ms()) < 1000 {
        return Err(launch_deadline_spent(&ctx.record.run_id));
    }
    let mut warm = crate::manifest::Warmup::new(
        ctx.runner.monotonic_ms(),
        ctx.record.scenario.deadlines.manifest_warmup_seconds,
        deadline,
        ctx.record.scenario.platform == Platform::Ios,
    );
    let mut volume_checked = false;
    let run_dir = RunRecord::run_dir(&ctx.runs_root, &ctx.record.run_id);
    warm.expo_online = metro::expo_online(ctx.runner);
    let result = (|| {
        if ctx.record.scenario.platform == Platform::Ios {
            warm.request_probe_limit_ms = 15_000
                .min(warm.deadline_ms.saturating_sub(ctx.runner.monotonic_ms()) / 1000 * 1000);
            if let Some(probe) = run_budgeted_attempt(
                ctx,
                &metro::request_probe_spec(port),
                warm.deadline_ms,
                &mut 0,
            )? {
                warm.request_probe_timed_out = probe.timed_out;
            }
            if warm.request_probe_timed_out {
                let volume = crate::volume::assess(
                    ctx.runner,
                    &ctx.record.candidate.project_root,
                    warm.deadline_ms,
                );
                warm.slow_volume = volume.slow;
                ctx.notes
                    .push(("candidate_volume_speed".into(), volume.summary));
                volume_checked = true;
            }
            if warm.request_probe_timed_out
                && warm.deadline_ms.saturating_sub(ctx.runner.monotonic_ms()) >= 5_000
            {
                let spec = crate::adapters::watchman::watch_project_spec(
                    &ctx.record.candidate.project_root,
                );
                if let Some(output) = run_budgeted_attempt(ctx, &spec, warm.deadline_ms, &mut 0)? {
                    use crate::adapters::watchman::{self, VolumeProbe};
                    let mut probe = VolumeProbe::from_output(&output);
                    if probe == VolumeProbe::Ready
                        && warm.deadline_ms.saturating_sub(ctx.runner.monotonic_ms())
                            >= watchman::SYNC_MS + 1000
                    {
                        let root =
                            watchman::watch_root(&output).expect("ready watch-project has a root");
                        if let Some(sync) = run_budgeted_private(
                            ctx,
                            &watchman::clock_sync_spec(watchman::SYNC_MS),
                            &watchman::clock_sync_input(&root, watchman::SYNC_MS),
                            warm.deadline_ms,
                            &mut 0,
                        )? {
                            probe = VolumeProbe::from_sync_output(&sync);
                        }
                    }
                    ctx.notes
                        .push(("watchman_volume_probe".into(), probe.as_str().into()));
                    warm.watchman_volume_probe = Some(probe);
                    if matches!(
                        probe,
                        VolumeProbe::TimedOut
                            | VolumeProbe::Rejected
                            | VolumeProbe::SyncRejected
                            | VolumeProbe::Stalled
                    ) {
                        return Err(warm.refusal());
                    }
                }
            }
        } else if ctx.record.scenario.platform == Platform::Android
            && warm.deadline_ms.saturating_sub(ctx.runner.monotonic_ms())
                >= ANDROID_REQUEST_PROBE_MIN_LEFT_MS
        {
            if let Some((probe, limit)) = run_budgeted_attempt_limited(
                ctx,
                &android_request_probe_spec(port),
                warm.deadline_ms,
                &mut 0,
            )? {
                warm.request_probe_limit_ms = limit * 1000;
                warm.request_probe_timed_out = probe.timed_out;
            }
        }
        let manifest = metro::manifest_spec(port, platform_dir(ctx.record.scenario.platform));
        while warm.can_probe(ctx.runner.monotonic_ms()) {
            let mut attempt = warm.attempts;
            let Some(output) =
                run_budgeted_attempt(ctx, &manifest, warm.deadline_ms, &mut attempt)?
            else {
                break;
            };
            warm.observe(&output);
            if !volume_checked
                && output.duration_ms >= 10_000
                && ctx.runner.cancellation().is_none()
            {
                let volume = crate::volume::assess(
                    ctx.runner,
                    &ctx.record.candidate.project_root,
                    warm.deadline_ms,
                );
                warm.slow_volume = volume.slow;
                ctx.notes
                    .push(("candidate_volume_speed".into(), volume.summary));
                volume_checked = true;
            }
            if warm.ready(ctx.runner.monotonic_ms()) {
                ctx.manifest_warm = Some(crate::core::ManifestWarm {
                    ms: output.duration_ms,
                    attempts: warm.attempts,
                });
                return Ok(());
            }
            if !output.ok() && !output.timed_out {
                let safe = crate::exec::CmdOutput {
                    stdout: String::new(),
                    stderr: String::new(),
                    ..output
                };
                return Err(launch_failure(
                    "dev client manifest",
                    &safe,
                    None,
                    warm.attempts,
                    &ctx.record.run_id,
                ));
            }
        }
        warm.fingerprint_pin = ctx
            .record
            .runtime_version
            .as_ref()
            .filter(|rv| {
                warm.attempts > 0
                    && rv.embedded_policy == crate::expo_updates::EmbeddedPolicy::Fingerprint
                    && !crate::expo_updates::resolved(&run_dir)
            })
            .map(|rv| rv.pin.as_str());
        Err(warm.refusal())
    })();
    // The marker proves the dev server's resolver returned the pin, not that a manifest was served.
    if let Some(rv) = ctx.record.runtime_version.as_mut() {
        if rv.pin == crate::expo_updates::PinState::Written
            && crate::expo_updates::resolved(&run_dir)
        {
            rv.pin = crate::expo_updates::PinState::Resolved;
        }
    }
    ctx.timings.push((
        "manifest_warmup_elapsed".into(),
        warm.elapsed_ms(ctx.runner.monotonic_ms()),
    ));
    ctx.notes.push(("manifest_warmup".into(), warm.summary()));
    result
}

// A launch timeout or a too-slow answer is the CDP leg's environmental refusal; any other launch error stays a build failure.
fn launch_failure(
    what: &str,
    launched: &crate::exec::CmdOutput,
    load: Option<f64>,
    attempts: usize,
    run_id: &str,
) -> Failure {
    if !launched.ok() && !launched.timed_out {
        return Failure::new(
            "build",
            FailureCode::BuildFailed,
            format!("{what} failed: {}", launched.summary()),
            format!("run qaren cleanup {run_id} --json, then retry prepare"),
        );
    }
    let measured = match load {
        Some(load) => format!("host 1-minute load {load:.1}"),
        None => "host load unavailable".to_string(),
    };
    if launched.ok() {
        return Failure::new(
            "build",
            FailureCode::CoreRefused,
            format!(
                "{what} did not become ready within the preparation budget: last {}ms after {attempts} attempts ({measured}); an environment refusal",
                launched.duration_ms
            ),
            format!("run qaren cleanup {run_id} --json, then retry prepare"),
        );
    }
    let environment = format!("; an environment refusal after {attempts} attempts");
    Failure::new(
        "build",
        FailureCode::CoreRefused,
        format!(
            "{what} timed out: {} ({measured}{environment})",
            launched.summary()
        ),
        format!("run qaren cleanup {run_id} --json, then retry prepare"),
    )
}

#[cfg(test)]
mod install_proof_tests;

#[cfg(test)]
mod build_slot_tests;

#[cfg(test)]
mod launch_tests {
    use super::*;
    use crate::exec::CmdOutput;

    #[test]
    fn borrowed_inventory_spending_the_callers_budget_reports_that_budget() {
        let scenario: Scenario = serde_json::from_value(serde_json::json!({
            "schema": "qaren/1", "name": "inventory-budget", "platform": "ios",
            "candidate": { "project_root": "/app", "app_id": "com.example.app", "revision": "HEAD" },
            "ios": { "device_type": "com.apple.CoreSimulator.SimDeviceType.iPhone-17", "runtime": "com.apple.CoreSimulator.SimRuntime.iOS-26-5" }
        })).unwrap();
        for (budget, read_ms, attempts, unspent_ms, timeout_s) in [
            (3000, 1000, 1, 2000, 3),
            (31_000, 9000, 3, 0, 9),
            (34_000, 10_000, 3, 0, 10),
        ] {
            let mut runner = crate::exec::MockRunner::new();
            runner.advance_on = Some(("simctl list".into(), read_ms));
            for _ in 0..attempts {
                runner.expect_run(
                    "simctl list",
                    CmdOutput {
                        timed_out: true,
                        ..Default::default()
                    },
                );
            }
            let deadline = runner.monotonic_ms() + budget;
            let failure = observe_borrowed_ios(
                &mut runner,
                &scenario,
                "1DC408C4-51DA-4C4F-ACA1-39881C916FDD",
                Some(deadline),
            )
            .unwrap_err();
            assert_eq!(failure.code, FailureCode::ReadyDeadlineExceeded);
            assert!(!failure.code.is_refusal());
            assert!(failure.detail.contains("last: deadline spent"));
            assert_eq!(runner.monotonic_ms(), deadline - unspent_ms);
            assert_eq!(runner.calls.len(), attempts);
            assert_eq!(runner.calls.last().unwrap().timeout_seconds, timeout_s);
            assert_eq!(runner.remaining(), 0);
        }
    }

    #[test]
    fn a_step_failure_with_a_suggestion_or_a_repeat_leads_the_receipt_next_action() {
        let report = || "read the report under /runs/check-1".to_string();
        let mut failure =
            Failure::new("walk", FailureCode::PlanStepFailed, "line 2", "edit line 2");
        assert_eq!(report_next_action(report(), Some(&failure)), report());
        failure.repeat = Some(crate::failure::Repeat {
            previous_run_id: "check-0".into(),
            count: 1,
            same_recorded_revision: true,
            passed_since: None,
        });
        assert_eq!(
            report_next_action(report(), Some(&failure)),
            "edit line 2; read the report under /runs/check-1"
        );
        failure.repeat = None;
        failure.suggestion = Some(crate::redact::OutputText::from_output("edit line 2"));
        assert!(report_next_action(report(), Some(&failure)).starts_with("edit line 2; "));
        assert_eq!(report_next_action(report(), None), report());
    }

    #[test]
    fn recording_a_build_releases_lock_before_retirement() {
        use std::os::unix::fs::DirBuilderExt;

        for workspace in [false, true] {
            let root = std::env::temp_dir().join(format!(
                "qaren-retirement-{}-{workspace}",
                std::process::id()
            ));
            std::fs::DirBuilder::new()
                .mode(0o700)
                .create(&root)
                .unwrap();
            let root = root.canonicalize().unwrap();
            let mut scenario: Scenario =
                serde_yaml::from_str(include_str!("../../scenarios/ios-simulator.yaml")).unwrap();
            if workspace {
                scenario.build.ios_workspace = Some(crate::scenario::IosWorkspaceBuild {
                    workspace: "ios/App.xcworkspace".into(),
                    scheme: "App".into(),
                });
            }
            let mut record = RunRecord {
                schema: RUN_SCHEMA.into(),
                run_id: "retirement".into(),
                created_at: "2026-10-30T00:00:00Z".into(),
                machine: None,
                scenario,
                scenario_path: root.join("scenario.yaml"),
                scenario_sha256: "0".repeat(64),
                plan_sha256: None,
                plan_marker_lines: None,
                candidate: candidate::Candidate {
                    repo_root: root.clone(),
                    project_root: root.join("test-app"),
                    app_root: None,
                    app_id: "com.rndevagent.testapp".into(),
                    git_sha: "b".repeat(40),
                    git_dirty: false,
                    lockfile_sha256: None,
                    worktree_fingerprint: None,
                    package_manager: None,
                },
                phase: Phase::Building,
                substage: None,
                prepare: None,
                build: Some(BuildPlan {
                    decision: BuildDecision::Clean,
                    fingerprint: "rnfp1:test".into(),
                    reason: crate::redact::OutputText::from_output("test build"),
                    evidence: Vec::new(),
                    artifact: None,
                    regenerate_native_dir: false,
                    source: None,
                    supplied_path: None,
                    native_source_proof: None,
                }),
                handoff: None,
                resources: Default::default(),
                failure: None,
                history: Vec::new(),
                terminal: None,
                held: None,
                build_lock: None,
                build_lock_waits: Vec::new(),
                runtime_version: None,
                metro_bind: None,
                play_protect: None,
                app_process: None,
                mock: None,
                continuation: None,
                pace_ms: None,
            };
            let run_dir = RunRecord::run_dir(&root, &record.run_id);
            let output = run_dir.join("ios-build");
            let app = output.join("testapp.app");
            let derived = run_dir.join("ios-derived-data");
            std::fs::create_dir_all(&app).unwrap();
            std::fs::write(app.join("binary"), b"native bits").unwrap();
            if workspace {
                std::fs::create_dir(&derived).unwrap();
                std::fs::write(derived.join("build-data"), b"derived bits").unwrap();
            }
            record.build.as_mut().unwrap().artifact = Some(CachedArtifact {
                sha256: buildplan::hash_artifact(&app).unwrap(),
                path: app.clone(),
                kind: ArtifactKind::AppBundle,
            });
            let mut runner = crate::exec::MockRunner::new();
            let lock_root = root.join("locks");
            let holder = LockHolder {
                holder: "retirement-holder".into(),
                run_id: record.run_id.clone(),
                identity: None,
                at: record.created_at.clone(),
                home: None,
                qaren_home: None,
                group: None,
            };
            assert!(matches!(
                buildplan::claim_lock(
                    &mut runner,
                    &lock_root,
                    "ios-build",
                    &holder,
                    LockPolicy::Strict
                ),
                LockOutcome::Claimed { .. }
            ));
            let lock_dir = buildplan::lock_dir(&lock_root, "ios-build");
            record.resources.build_lock = Some(BuildLockResource {
                lock_dir: lock_dir.clone(),
                holder: holder.holder,
            });
            let mut ctx = Ctx {
                runner: &mut runner,
                runs_root: root.clone(),
                native_cache_root: root.join("native-store"),
                native_store_entry: None,
                plan_fingerprint: None,
                ios_observation: None,
                linkage_before_build: None,
                ios_generated_native: false,
                record,
                started_ms: 0,
                timings: Vec::new(),
                notes: Vec::new(),
                verb: "prepare",
                bundle_requests_at_launch: None,
                app_launched_ms: None,
                android_launch_url: None,
                manifest_warm: None,
                lane_owned: false,
                build_deadline_ms: None,
                build_limit: None,
                host_wait_ms: 0,
                continuation: None,
                mock_launch: None,
                check_video: None,
            };
            ctx.save().unwrap();
            let fp = NativeFingerprint {
                value: "rnfp1:test".into(),
                file_count: 1,
                native_dir_in_candidate: false,
                complete: true,
                incompleteness: Vec::new(),
                parts: Default::default(),
                timings: Default::default(),
                expo_unavailable: None,
                ios_compiler: None,
            };
            let retirement = record_build_result(&mut ctx, &fp).unwrap();
            assert!(retirement.is_some(), "{:?}", ctx.notes);
            assert!(lock_dir.is_dir());
            assert!(app.is_dir());
            finish_ios_build(&mut ctx, Ok(retirement), |ctx, source| {
                assert!(!lock_dir.exists());
                assert!(ctx.record.resources.build_lock.is_none());
                let saved = RunRecord::load(&root, "retirement").unwrap();
                assert!(saved.resources.build_lock.is_none());
                let cached = saved.build.unwrap().artifact.unwrap();
                assert_ne!(cached.path, app);
                assert!(cached.path.is_dir());
                assert!(output.is_dir());
                retire_ios_build_output(ctx, source)
            })
            .unwrap();
            assert!(!output.exists());
            assert!(!derived.exists());
            std::fs::remove_dir_all(&root).unwrap();
        }
    }

    #[test]
    fn artifact_install_failure_distinguishes_invalid_artifact_timeout_and_install_error() {
        let app_bundle = CachedArtifact {
            path: PathBuf::from("/store/ios/fp/build/testapp.app"),
            sha256: "a".repeat(64),
            kind: ArtifactKind::AppBundle,
        };
        let apk = CachedArtifact {
            path: PathBuf::from(
                "/repo/.qaren/native-cache/artifacts/android/app-fp/run/app-debug.apk",
            ),
            sha256: "b".repeat(64),
            kind: ArtifactKind::Apk,
        };

        let invalid_ios = artifact_install_failure(
            "check-1",
            &app_bundle,
            "artifact changed before install".into(),
            ArtifactInstallFailure::ArtifactInvalid,
        );
        assert_eq!(invalid_ios.code, FailureCode::ArtifactInstallFailed);
        assert!(invalid_ios
            .detail
            .contains("(artifact-invalid): artifact changed before install"));
        assert_eq!(
            invalid_ios.next_action.as_str(),
            "delete the machine store entry /store/ios/fp to force a rebuild, then qaren cleanup check-1 --json and re-run prepare"
        );

        let invalid_apk = artifact_install_failure(
            "check-1",
            &apk,
            "artifact changed before install".into(),
            ArtifactInstallFailure::ArtifactInvalid,
        );
        assert_eq!(invalid_apk.code, FailureCode::ArtifactInstallFailed);
        assert!(invalid_apk
            .detail
            .contains("(artifact-invalid): artifact changed before install"));
        assert_eq!(
            invalid_apk.next_action.as_str(),
            "delete the cached artifact to force a rebuild, then qaren cleanup check-1 --json and re-run prepare"
        );

        for artifact in [&app_bundle, &apk] {
            for (cause, label, summary) in [
                (
                    ArtifactInstallFailure::InstallTimeout,
                    "install-timeout",
                    "[private output withheld]",
                ),
                (
                    ArtifactInstallFailure::InstallFailed,
                    "install-failed",
                    "[private output withheld]",
                ),
            ] {
                let failure = artifact_install_failure("check-1", artifact, summary.into(), cause);
                assert_eq!(failure.code, FailureCode::ArtifactInstallFailed);
                assert!(
                    failure
                        .detail
                        .contains(&format!("({label}): [private output withheld]")),
                    "{}",
                    failure.detail
                );
                assert!(
                    failure.next_action.contains("keep the cached artifact"),
                    "{}",
                    failure.next_action
                );
                assert!(
                    failure
                        .next_action
                        .contains("run qaren cleanup check-1 --json"),
                    "{}",
                    failure.next_action
                );
                assert!(
                    failure.next_action.contains(
                        "inspect the target device, package service, and transport state"
                    ),
                    "{}",
                    failure.next_action
                );
                for forbidden in ["delete", "rebuild", "re-run"] {
                    assert!(
                        !failure.next_action.contains(forbidden),
                        "{forbidden} in {}",
                        failure.next_action
                    );
                }
            }
        }
    }

    fn timed_out() -> CmdOutput {
        CmdOutput {
            timed_out: true,
            duration_ms: 60_058,
            ..Default::default()
        }
    }

    #[test]
    fn a_launch_timeout_refuses_with_diagnostic_load_only() {
        for (load, measured) in [
            (Some(256.0), "host 1-minute load 256.0"),
            (Some(2.0), "host 1-minute load 2.0"),
            (None, "host load unavailable"),
        ] {
            let failure = launch_failure("dev client launch", &timed_out(), load, 2, "check-1");
            assert_eq!(failure.code, FailureCode::CoreRefused);
            assert!(failure.code.is_refusal());
            let detail = failure.detail.to_string();
            assert!(detail.contains(measured), "{detail}");
            assert!(
                detail.contains("an environment refusal after 2 attempts"),
                "{detail}"
            );
            assert!(!detail.contains("envelope"), "{detail}");
            assert_eq!(
                failure.next_action.to_string(),
                "run qaren cleanup check-1 --json, then retry prepare"
            );
        }
    }

    #[test]
    fn an_unanswered_manifest_is_refused_like_a_launch() {
        let slow = launch_failure("dev client manifest", &timed_out(), Some(40.0), 1, "c");
        assert_eq!(slow.code, FailureCode::CoreRefused);
        let detail = slow.detail.to_string();
        assert!(
            detail.starts_with("dev client manifest timed out"),
            "{detail}"
        );
        assert!(detail.contains("an environment refusal"), "{detail}");
        let broken = launch_failure(
            "dev client manifest",
            &CmdOutput::failed(22, "HTTP 500"),
            None,
            1,
            "c",
        );
        assert_eq!(broken.code, FailureCode::BuildFailed);
        assert!(broken
            .detail
            .to_string()
            .starts_with("dev client manifest failed"));
        let late = CmdOutput {
            duration_ms: 11_573,
            ..CmdOutput::success("")
        };
        let late = launch_failure("dev client manifest", &late, Some(40.0), 3, "c");
        assert_eq!(late.code, FailureCode::CoreRefused);
        let detail = late.detail.to_string();
        assert!(
            detail.starts_with(
                "dev client manifest did not become ready within the preparation budget"
            ),
            "{detail}"
        );
        assert!(detail.contains("last 11573ms after 3 attempts"), "{detail}");
        assert!(detail.contains("host 1-minute load 40.0"), "{detail}");
        assert!(detail.contains("an environment refusal"), "{detail}");
    }

    #[test]
    fn a_real_launch_error_stays_a_build_failure() {
        let failure = launch_failure(
            "dev client launch",
            &CmdOutput::failed(1, "no such app"),
            Some(65.0),
            1,
            "check-1",
        );
        assert_eq!(failure.code, FailureCode::BuildFailed);
        assert!(failure
            .detail
            .to_string()
            .contains("dev client launch failed"));
    }
}
