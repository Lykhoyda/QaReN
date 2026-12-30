use crate::candidate::Candidate;
use crate::exec::{CmdSpec, Runner, Spawned};
use crate::failure::{Failure, FailureCode};
use crate::redact::OutputText;
use crate::scenario::{Platform, Scenario};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

pub const RUN_SCHEMA: &str = "qaren-run/1";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Phase {
    Created,
    DepsInstalled,
    ResourcesAllocated,
    Building,
    Ready,
    Walking,
    HandedOff,
    Failed,
    Cleaned,
}

impl Phase {
    pub fn as_str(&self) -> &'static str {
        match self {
            Phase::Created => "created",
            Phase::DepsInstalled => "deps_installed",
            Phase::ResourcesAllocated => "resources_allocated",
            Phase::Building => "building",
            Phase::Ready => "ready",
            Phase::Walking => "walking",
            Phase::HandedOff => "handed_off",
            Phase::Failed => "failed",
            Phase::Cleaned => "cleaned",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PidIdentity {
    pub pid: i32,
    // As ps prints it in the recording QaReN's own time zone and language; every version writes and reads it.
    pub started_at: String,
    // The same moment in UTC and the C locale. Absent in a record of 2.6.0 or older.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_utc: Option<String>,
    pub command: OutputText,
}

// Recorded only when the leased simulator had no runner host as the core started: any later one is this run's.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RunnerHostResource {
    pub udid: String,
    pub bundle_ids: Vec<String>,
}

// The core's xcodebuild runner driver leads its own process group; cleanup signals it only by this identity.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RunnerDriverResource {
    pub pgid: i32,
    pub identity: PidIdentity,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(from = "StoredCoreResource")]
pub struct CoreResource {
    pub pgid: i32,
    pub identity: Option<PidIdentity>,
}

#[derive(Deserialize)]
#[serde(untagged, deny_unknown_fields)]
enum StoredCoreResource {
    Explicit {
        pgid: i32,
        identity: Option<PidIdentity>,
    },
    Original {
        pid: i32,
        started_at: String,
        command: OutputText,
    },
}

impl From<StoredCoreResource> for CoreResource {
    fn from(stored: StoredCoreResource) -> Self {
        match stored {
            StoredCoreResource::Explicit { pgid, identity } => Self { pgid, identity },
            StoredCoreResource::Original {
                pid,
                started_at,
                command,
            } => Self {
                // The original qaren-run/1 core spawn also made the child PID its PGID.
                pgid: pid,
                identity: Some(PidIdentity {
                    pid,
                    started_at,
                    started_utc: None,
                    command,
                }),
            },
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GroupCleanupResult {
    Removed,
    Absent,
    Refused,
    Unresolved,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CoreCleanupEvidence {
    pub run_id: String,
    pub pgid: i32,
    pub at: String,
    pub outcome: GroupCleanupResult,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FreshInstallStatus {
    ProvenAbsent,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FreshInstallEvidence {
    pub run_id: String,
    pub app_id: String,
    pub device_id: String,
    pub proven_absent_at: String,
    pub status: FreshInstallStatus,
}

// The warm-lane record: one per run on an owned iOS simulator, written before row 1.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LaneEvidence {
    pub device_id: String,
    pub build: String,
    pub layout: String,
    pub locale: String,
    pub normalized: Vec<String>,
    pub hardware_keyboard: Option<bool>,
    pub pinned_at: String,
    // Set by check: true once the core observed the first screen, false on LANE_NOT_WARM; prepare leaves it unset.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub first_screen: Option<bool>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct IosSimResource {
    pub udid: String,
    pub name: String,
    pub device_type: String,
    pub runtime: String,
    // This run may boot the simulator: a created or pool simulator, or --boot-device/--restart-device.
    #[serde(default)]
    pub boot_authorized: bool,
    // The run created this simulator, so it is in custody without a device lease.
    #[serde(default)]
    pub owned_by_run: bool,
    // When this run last observed the simulator Booted.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub booted_proven_at: Option<String>,
}

// A physical iPhone borrowed for an installed-app check. Digests stand in for install URLs, which
// name the owner's app container; the record never holds the device name.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct IosPhysicalResource {
    pub hardware_udid: String,
    pub coredevice_id: String,
    pub team: String,
    pub runner_bundle_ids: [String; 2],
    pub model: String,
    pub os_version: String,
    // Each runner product as the phone held it before this run could install anything; only one
    // absent here may be uninstalled.
    pub pre_deploy: Vec<RunnerProductObservation>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_pid: Option<u32>,
    pub app_identity_sha256: String,
    pub app_version: String,
    pub app_build: String,
    pub app_developer_install: crate::ios_target::DeveloperInstall,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_identity: Option<crate::ios_target::IdentityReread>,
    // Set once no runner process remains and every product this run installed is proven gone.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub retired: bool,
    // The core runtime this run used. XCTest's log lies in that runtime's runner folder, which a
    // cleanup by another QaReN version would not find through its own.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runner_runtime: Option<PathBuf>,
    // The overrides that chose that runner folder, absolute; the cleaning process may have others, or
    // none. Absent here while `runner_runtime` is present means the run had no override.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub native_runner_root: Option<PathBuf>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub qaren_root: Option<PathBuf>,
    // XCTest's log on this Mac could not be proven gone, which outlives the phone's retirement.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub runner_log_owed: bool,
}

impl IosPhysicalResource {
    pub fn cleanup_owed(&self) -> bool {
        !self.retired || self.runner_log_owed
    }

    pub fn device_projection(&self) -> crate::ios_target::DeviceProjection {
        crate::ios_target::DeviceProjection::physical_iphone(&self.model, &self.os_version)
    }

    // The identity was digested at admission; only a completed re-read compares it.
    pub fn app_projection(&self) -> crate::ios_target::AppProjection {
        use crate::ios_target::{IdentityComparison, IdentityReread};
        crate::ios_target::AppProjection {
            version: self.app_version.clone(),
            build: self.app_build.clone(),
            developer_install: self.app_developer_install,
            identity_comparison: match self.app_identity {
                Some(IdentityReread::Unchanged | IdentityReread::Changed) => {
                    IdentityComparison::InstallIdentity
                }
                Some(IdentityReread::Unreadable) | None => IdentityComparison::Unavailable,
            },
            identity: self.app_identity,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RunnerProductObservation {
    pub bundle_id: String,
    pub present: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url_sha256: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MetroResource {
    pub port: u16,
    pub endpoint: String,
    pub spawned: Spawned,
    pub identity: Option<PidIdentity>,
    pub log: PathBuf,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FarmResource {
    pub ssh_host: String,
    pub farm_path: String,
    pub slot: u8,
    pub holder: String,
    pub avd: String,
    pub remote_serial: String,
    pub adb_port: u16,
}

impl FarmResource {
    // A restarted slot can retain its holder while serving a different emulator.
    pub fn matches_live(&self, slot: &crate::adapters::android::SlotStatus) -> bool {
        crate::adapters::android::lease_holder_token(&slot.lease) == self.holder
            && slot.avd == self.avd
            && slot.serial == self.remote_serial
            && slot.adb_port == self.adb_port
            && slot.state == "device"
    }
}

// Durable install evidence is required for cleanup to claim ownership of the package.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AppInstallResource {
    pub app_id: String,
    pub serial: String,
    pub server_port: u16,
    pub artifact: crate::buildplan::CachedArtifact,
    pub via: String,
    pub installed_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub removal: Option<AppRemoval>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AppRemoval {
    pub at: String,
    pub outcome: OutputText,
    pub installed_sha256: String,
    pub uninstall: OutputText,
    pub pm_path_after: OutputText,
    pub package_list_after: OutputText,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TunnelResource {
    pub spawned: Spawned,
    pub identity: Option<PidIdentity>,
    pub local_port: u16,
    pub log: PathBuf,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AdbServerResource {
    pub spawned: Spawned,
    pub identity: Option<PidIdentity>,
    pub server_port: u16,
    pub log: PathBuf,
}

// Borrowing records no adb-server process ownership; cleanup keeps the host server.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BorrowedEmulatorResource {
    pub serial: String,
    pub avd: String,
    pub server_port: u16,
    pub api_level: u32,
    pub abi: String,
}

// A physical USB device borrowed the same way: the host's server, the app and the phone are kept.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BorrowedDeviceResource {
    pub serial: String,
    pub model: String,
    pub server_port: u16,
    pub api_level: u32,
    pub abi: String,
}

// Whichever borrowed Android target the run recorded, emulator or phone.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BorrowedAndroid {
    pub serial: String,
    pub server_port: u16,
    pub api_level: u32,
    pub abi: String,
    pub physical: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UsbDeviceResource {
    pub serial: String,
    pub lock_dir: PathBuf,
    pub holder: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RecorderKind {
    IosSimulator,
    AndroidEmulator,
}

// Saved before the recorder runs. Only an older qaren saved a None pid, before its spawn: the outcome is unproven.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RecorderResource {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pid: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub birth: Option<PidIdentity>,
    // Set only after adb pull succeeds; binds recovery to the complete local bytes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pulled_sha256: Option<String>,
    pub kind: RecorderKind,
    pub device: String,
    pub output: PathBuf,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PrWorktreeResource {
    pub repo_root: PathBuf,
    pub path: PathBuf,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BuildLockResource {
    pub lock_dir: PathBuf,
    pub holder: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BuildSlotResource {
    #[serde(flatten)]
    pub lock: BuildLockResource,
    pub work: BuildSlotWork,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BuildSlotWork {
    Finite,
    // Only read, never written: qaren 2.6.0 and older saved it and then let `expo run:android` run at once, so a build
    // may still run in a group that no record names.
    MetroSpawnPending,
    Metro { pgid: i32 },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum BuildProcess {
    SpawnPending,
    Running {
        pgid: i32,
        identity: Option<PidIdentity>,
    },
}

#[derive(Debug, Clone, Copy)]
pub enum BuildCompletionEvidence {
    NotSpawned,
    Group {
        pgid: i32,
        outcome: GroupCleanupResult,
    },
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum BorrowedIosStop {
    #[default]
    NotArmed,
    Pending,
    Completed,
}

impl BorrowedIosStop {
    pub fn is_not_armed(&self) -> bool {
        *self == Self::NotArmed
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Resources {
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub android_cleanup_complete: bool,
    // A passing run left its complete, stopped runner pair installed on the borrowed phone.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub android_runner_packages_kept: bool,
    // `qaren cleanup --remove-runner` holds the phone's claim to stop and uninstall the runner pair.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub android_runner_removal: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    build_process: Option<BuildProcess>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ios_simulator: Option<IosSimResource>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ios_physical: Option<IosPhysicalResource>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metro: Option<MetroResource>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub farm: Option<FarmResource>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tunnel: Option<TunnelResource>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub adb_server: Option<AdbServerResource>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub adb_vendor_key: Option<PathBuf>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub adb_local_serial: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub adb_path: Option<PathBuf>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usb_device: Option<UsbDeviceResource>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub android_emulator: Option<BorrowedEmulatorResource>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub android_device: Option<BorrowedDeviceResource>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub build_lock: Option<BuildLockResource>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub build_slot: Option<BuildSlotResource>,
    // The per-home pool creation lock, persisted before the claim like build_lock.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pool_create_lock: Option<BuildLockResource>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub adb_reverse_port: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_install: Option<AppInstallResource>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lease: Option<crate::lease::Lease>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub core: Option<CoreResource>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub core_cleanup: Option<CoreCleanupEvidence>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fresh_install: Option<FreshInstallEvidence>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lane: Option<LaneEvidence>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recorder: Option<RecorderResource>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runner_host: Option<RunnerHostResource>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub runner_host_absent: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub runner_drivers: Vec<RunnerDriverResource>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runner_driver_cleanup: Option<RunnerDriverCleanup>,
    // The core announced a runner driver this run could not prove as its own, or the wire may have lost such an
    // announcement (a contract violation or a missing result), so a driver may still be driving XCTest.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub runner_driver_unproven: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runner_cleanup_cause: Option<crate::failure::RecoveryReason>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pr_worktree: Option<PrWorktreeResource>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deps_cache: Option<crate::deps_cache::CacheResource>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deps_installer: Option<crate::deps_cache::Installer>,
    // A borrowed device is never deleted; iOS simulator stop requires an explicit bounded intent.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub device_borrowed: bool,
    // Set only by the pool paths: QaReN owns this simulator, so its log store goes at each stop.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub pool_member: bool,
    // Set only where --shutdown-device-on-exit arms the stop: the user asked for the store's removal.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub clear_log_on_stop: bool,
    // Set with the stop's completion once a requested removal left the store removed or absent.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub simulator_log_cleared: bool,
    #[serde(default, skip_serializing_if = "BorrowedIosStop::is_not_armed")]
    borrowed_ios_stop: BorrowedIosStop,
}

impl Resources {
    // The adb path, device serial and server port every device command of this run goes through.
    pub fn adb_endpoint(&self) -> Option<(PathBuf, String, u16)> {
        let port = self
            .adb_server
            .as_ref()
            .map(|s| s.server_port)
            .or_else(|| self.borrowed_android().map(|b| b.server_port))?;
        Some((self.adb_path.clone()?, self.adb_local_serial.clone()?, port))
    }

    pub fn borrowed_android(&self) -> Option<BorrowedAndroid> {
        if let Some(e) = &self.android_emulator {
            return Some(BorrowedAndroid {
                serial: e.serial.clone(),
                server_port: e.server_port,
                api_level: e.api_level,
                abi: e.abi.clone(),
                physical: false,
            });
        }
        self.android_device.as_ref().map(|d| BorrowedAndroid {
            serial: d.serial.clone(),
            server_port: d.server_port,
            api_level: d.api_level,
            abi: d.abi.clone(),
            physical: true,
        })
    }

    pub fn build_process(&self) -> Option<&BuildProcess> {
        self.build_process.as_ref()
    }

    pub fn can_release_build_ownership(&self) -> bool {
        self.build_process.is_none()
    }

    pub(crate) fn can_release_build_slot(&self, retired_metro: Option<i32>) -> bool {
        self.build_slot.as_ref().is_none_or(|slot| match slot.work {
            BuildSlotWork::Finite => self.can_release_build_ownership(),
            BuildSlotWork::MetroSpawnPending => false,
            BuildSlotWork::Metro { pgid } => pgid >= 2 && retired_metro == Some(pgid),
        })
    }

    pub fn begin_build(&mut self) -> Result<(), Failure> {
        if self.build_process.is_some() {
            return Err(Self::invalid_build_transition());
        }
        self.build_process = Some(BuildProcess::SpawnPending);
        Ok(())
    }

    pub fn record_build_spawned(
        &mut self,
        pgid: i32,
        identity: Option<PidIdentity>,
    ) -> Result<(), Failure> {
        if !matches!(self.build_process, Some(BuildProcess::SpawnPending))
            || pgid < 2
            || identity
                .as_ref()
                .is_some_and(|i| i.pid != pgid || i.started_at.trim().is_empty())
        {
            return Err(Self::invalid_build_transition());
        }
        self.build_process = Some(BuildProcess::Running { pgid, identity });
        Ok(())
    }

    pub fn finish_build(&mut self, evidence: BuildCompletionEvidence) -> Result<(), Failure> {
        let proven = match (&self.build_process, evidence) {
            (Some(BuildProcess::SpawnPending), BuildCompletionEvidence::NotSpawned) => true,
            (
                Some(BuildProcess::Running { pgid, .. }),
                BuildCompletionEvidence::Group {
                    pgid: observed,
                    outcome: GroupCleanupResult::Absent | GroupCleanupResult::Removed,
                },
            ) => *pgid >= 2 && *pgid == observed,
            _ => false,
        };
        if !proven {
            return Err(Self::invalid_build_transition());
        }
        self.build_process = None;
        Ok(())
    }

    fn invalid_build_transition() -> Failure {
        Failure::new(
            "build",
            FailureCode::RunRecordInvalid,
            "build process transition lacks matching state or proof",
            "retain build ownership and resolve the recorded process before retrying",
        )
    }

    pub fn borrowed_ios_stop(&self) -> BorrowedIosStop {
        self.borrowed_ios_stop
    }

    pub fn can_release_borrowed_ios_stop(&self) -> bool {
        self.borrowed_ios_stop != BorrowedIosStop::Pending
    }

    // A stop's state alone never owes a removal: the store must be QaReN's or the user asked.
    pub fn log_removal_owed(&self) -> bool {
        self.pool_member || self.clear_log_on_stop
    }

    pub(crate) fn ios_simulator_canonical(sim: &IosSimResource) -> bool {
        crate::adapters::ios::canonical_udid(&sim.udid).as_deref() == Some(sim.udid.as_str())
            && !sim.name.trim().is_empty()
            && !sim.device_type.trim().is_empty()
            && sim
                .runtime
                .strip_prefix("com.apple.CoreSimulator.SimRuntime.iOS-")
                .is_some_and(|s| !s.is_empty())
    }

    pub fn arm_borrowed_ios_stop(&mut self) -> Result<(), Failure> {
        if self.borrowed_ios_stop != BorrowedIosStop::NotArmed
            || !self.device_borrowed
            || self.lease.is_none()
            || !self
                .ios_simulator
                .as_ref()
                .is_some_and(Self::ios_simulator_canonical)
        {
            return Err(Self::invalid_borrowed_ios_stop_transition());
        }
        self.borrowed_ios_stop = BorrowedIosStop::Pending;
        Ok(())
    }

    pub fn complete_borrowed_ios_stop(&mut self, udid: &str) -> Result<(), Failure> {
        if self.borrowed_ios_stop != BorrowedIosStop::Pending
            || !self.device_borrowed
            || !self
                .ios_simulator
                .as_ref()
                .is_some_and(|sim| Self::ios_simulator_canonical(sim) && sim.udid == udid)
        {
            return Err(Self::invalid_borrowed_ios_stop_transition());
        }
        self.borrowed_ios_stop = BorrowedIosStop::Completed;
        Ok(())
    }

    pub fn revert_borrowed_ios_stop(&mut self, prev: BorrowedIosStop) {
        self.borrowed_ios_stop = prev;
    }

    fn invalid_borrowed_ios_stop_transition() -> Failure {
        Failure::new(
            "device",
            FailureCode::RunRecordInvalid,
            "borrowed iOS simulator stop transition lacks matching state or canonical simulator identity",
            "retain the device lease and resolve simulator stop state before retrying",
        )
    }

    pub fn any_owned(&self) -> bool {
        self.build_process.is_some()
            || self.ios_simulator.is_some()
            || self.ios_physical.as_ref().is_some_and(IosPhysicalResource::cleanup_owed)
            || self.metro.is_some()
            || self.farm.is_some()
            || self.tunnel.is_some()
            || self.adb_server.is_some()
            || self.adb_vendor_key.is_some()
            || self.usb_device.is_some()
            || self.build_lock.is_some()
            || self.build_slot.is_some()
            || self.pool_create_lock.is_some()
            || self.lease.is_some()
            || self.core.is_some()
            || !self.runner_drivers.is_empty()
            || self.recorder.is_some()
            || self.pr_worktree.is_some()
            || self
                .deps_cache
                .as_ref()
                .is_some_and(|cache| cache.reader || cache.staging)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HistoryEntry {
    pub at: String,
    pub phase: String,
    pub note: OutputText,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PlayProtectPhase {
    Install,
    Open,
    MidWalk,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PlayProtectOutcomeKind {
    Declined,
    LeftToOperator,
    Cleared,
    Unresolved,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PlayProtectReason {
    AutoDeclineDisabled,
    ClearedDuringInstall,
    Unproven,
    PressRefused,
    NotClosed,
    Repeated,
    RunnerStale,
    BudgetExhausted,
    AppNotRestored,
    Moved,
    NotRecovered,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PlayProtectStatus {
    NotReached,
    None,
    Declined,
    LeftToOperator,
    Cleared,
    Unresolved,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PlayProtectSummaryReason {
    CoreInterrupted,
    CoreResultMissing,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PlayProtectOutcome {
    pub phase: PlayProtectPhase,
    pub pressed: bool,
    pub declined: bool,
    pub outcome: PlayProtectOutcomeKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<PlayProtectReason>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PlayProtectSummary {
    pub auto_decline: bool,
    pub status: PlayProtectStatus,
    pub prompt_shown: bool,
    pub shown: u32,
    pub pressed: u32,
    pub declined: u32,
    pub left_to_operator: u32,
    pub unresolved: u32,
    pub outcomes: Vec<PlayProtectOutcome>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<PlayProtectSummaryReason>,
}

impl PlayProtectSummary {
    pub fn not_reached(auto_decline: bool) -> Self {
        Self {
            auto_decline,
            status: PlayProtectStatus::NotReached,
            prompt_shown: false,
            shown: 0,
            pressed: 0,
            declined: 0,
            left_to_operator: 0,
            unresolved: 0,
            outcomes: Vec::new(),
            reason: None,
        }
    }

    pub fn unresolved_interrupted(auto_decline: bool) -> Self {
        Self::unresolved_core(auto_decline, PlayProtectSummaryReason::CoreInterrupted)
    }

    pub fn unresolved_missing_core(auto_decline: bool) -> Self {
        Self::unresolved_core(auto_decline, PlayProtectSummaryReason::CoreResultMissing)
    }

    fn unresolved_core(auto_decline: bool, reason: PlayProtectSummaryReason) -> Self {
        Self {
            status: PlayProtectStatus::Unresolved,
            reason: Some(reason),
            ..Self::not_reached(auto_decline)
        }
    }

    pub fn validate(&self) -> Result<(), &'static str> {
        use PlayProtectOutcomeKind as Kind;
        use PlayProtectStatus as Status;
        if self.outcomes.len() > 8
            || u32::try_from(self.outcomes.len()) != Ok(self.shown)
            || self.prompt_shown != (self.shown > 0)
        {
            return Err("inconsistent Play Protect prompt count");
        }
        let (mut pressed, mut declined, mut left, mut unresolved) = (0, 0, 0, 0);
        for entry in &self.outcomes {
            pressed += u32::from(entry.pressed);
            let valid = match entry.outcome {
                Kind::Declined => {
                    declined += 1;
                    self.auto_decline && entry.pressed && entry.declined && entry.reason.is_none()
                }
                Kind::LeftToOperator => {
                    left += 1;
                    !self.auto_decline
                        && !entry.pressed
                        && !entry.declined
                        && matches!(
                            entry.reason,
                            Some(
                                PlayProtectReason::AutoDeclineDisabled
                                    | PlayProtectReason::ClearedDuringInstall
                            )
                        )
                }
                Kind::Cleared => {
                    self.auto_decline
                        && !entry.pressed
                        && !entry.declined
                        && entry.reason == Some(PlayProtectReason::Moved)
                }
                Kind::Unresolved => {
                    unresolved += 1;
                    !entry.declined
                        && (!entry.pressed || self.auto_decline)
                        && entry.reason.is_some()
                }
            };
            if !valid {
                return Err("inconsistent Play Protect outcome");
            }
        }
        if (
            self.pressed,
            self.declined,
            self.left_to_operator,
            self.unresolved,
        ) != (pressed, declined, left, unresolved)
        {
            return Err("inconsistent Play Protect outcome counts");
        }
        if self.reason.is_some() && self.shown != 0 {
            return Err("Core interruption cannot accompany Play Protect outcomes");
        }
        let expected = if self.reason.is_some() || unresolved > 0 {
            Status::Unresolved
        } else if left > 0 {
            Status::LeftToOperator
        } else if declined > 0 {
            Status::Declined
        } else if self.shown > 0 {
            Status::Cleared
        } else if self.status == Status::NotReached {
            Status::NotReached
        } else {
            Status::None
        };
        if self.status != expected {
            return Err("inconsistent Play Protect status");
        }
        Ok(())
    }

    pub fn summary_line(&self) -> String {
        use PlayProtectStatus as Status;
        let opt_out = if self.auto_decline {
            ""
        } else {
            " (auto-decline disabled)"
        };
        let Self {
            status,
            shown,
            pressed,
            declined,
            left_to_operator,
            unresolved,
            ..
        } = self;
        let phases = self.phase_summary();
        match status {
            Status::NotReached => format!("not reached{opt_out}"),
            Status::None => format!("0 shown{opt_out}"),
            Status::Declined if shown == declined => format!("{shown} shown, {declined} declined ({phases})"),
            Status::Declined | Status::Cleared => {
                let cleared = shown.saturating_sub(*declined);
                format!("{shown} shown, {declined} declined, {cleared} cleared without press ({phases})")
            }
            Status::LeftToOperator => format!("{shown} shown, 0 declined, {left_to_operator} left to operator ({phases}; auto-decline disabled)"),
            Status::Unresolved => match self.reason {
                Some(PlayProtectSummaryReason::CoreInterrupted) => "unresolved (core_interrupted)".into(),
                Some(PlayProtectSummaryReason::CoreResultMissing) => "unresolved (core_result_missing)".into(),
                None => format!("{shown} shown, {pressed} pressed, {declined} declined, {unresolved} unresolved ({phases})"),
            },
        }
    }

    fn phase_summary(&self) -> String {
        use PlayProtectOutcomeKind as Kind;
        use PlayProtectPhase as Phase;
        [
            (Phase::Install, "install"),
            (Phase::Open, "open"),
            (Phase::MidWalk, "mid_walk"),
        ]
        .into_iter()
        .filter_map(|(phase, label)| {
            let counts: Vec<_> = [
                (Kind::Declined, "declined"),
                (Kind::LeftToOperator, "left to operator"),
                (Kind::Cleared, "cleared without press"),
                (Kind::Unresolved, "unresolved"),
            ]
            .into_iter()
            .filter_map(|(kind, name)| {
                let count = self
                    .outcomes
                    .iter()
                    .filter(|entry| entry.phase == phase && entry.outcome == kind)
                    .count();
                (count > 0).then(|| format!("{count} {name}"))
            })
            .collect();
            (!counts.is_empty()).then(|| format!("{label}: {}", counts.join(", ")))
        })
        .collect::<Vec<_>>()
        .join("; ")
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RunRecord {
    pub schema: String,
    pub run_id: String,
    pub created_at: String,
    // The owner's name for this machine, from QAREN_MACHINE_NAME; absent when the run was given none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine: Option<String>,
    pub scenario: Scenario,
    pub scenario_path: PathBuf,
    pub scenario_sha256: String,
    // The walked plan's hash; absent on prepare records and on records from before it was kept.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan_sha256: Option<String>,
    // QaReN's own broken-plan marker lines in the walked plan; repeat matching subtracts them from step lines.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan_marker_lines: Option<u64>,
    pub candidate: Candidate,
    pub phase: Phase,
    // The install/launch substage in flight, kept after a failure so receipts and status name it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub substage: Option<String>,
    pub prepare: Option<PidIdentity>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub build: Option<crate::buildplan::BuildPlan>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub handoff: Option<crate::handoff::HandoffState>,
    #[serde(default)]
    pub resources: Resources,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failure: Option<Failure>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub history: Vec<HistoryEntry>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminal: Option<TerminalResult>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub held: Option<Held>,
    // The last contended native-build wait; ownership stays in the recorded resources.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub build_lock: Option<BuildLockObservation>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub build_lock_waits: Vec<BuildLockObservation>,
    // The runtime version the installed artifact embeds and whether the resolver returned the pin.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runtime_version: Option<crate::expo_updates::RuntimeVersion>,
    // Where QaReN's Metro answered and listened; kept when resources.metro is cleared.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metro_bind: Option<MetroBind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub play_protect: Option<PlayProtectSummary>,
    // The app process a development walk ended on, on iOS or Android, for a later check --continue-from.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_process: Option<crate::continuation::AppProcessRecord>,
    // Parent-owned named mock scenario marker, omitted on ordinary runs.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mock: Option<crate::mock_scenario::MockSummary>,
    // Set when this run was given --continue-from.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub continuation: Option<crate::continuation::Continuation>,
    // The pace this run was asked for with --pace, in milliseconds.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pace_ms: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum MetroBind {
    #[serde(rename = "127.0.0.1")]
    V4,
    #[serde(rename = "[::1]-only")]
    V6Only,
    #[serde(rename = "inconclusive")]
    Inconclusive,
    #[serde(rename = "127.0.0.1 after restart on all interfaces")]
    V4AfterRestart,
    #[serde(rename = "127.0.0.1 on all interfaces")]
    V4Wide,
    #[serde(rename = "127.0.0.1, listeners unread")]
    V4Unread,
}

// A failed walk's resources kept in the reached state until qaren cleanup or a reclaim by the next run on the device.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Held {
    pub since: String,
    pub reason: String,
    pub retained: Vec<String>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LockObservation {
    #[default]
    None,
    Observed,
    Unreadable,
}

// Safe holder facts only: no home, lock path, token, PID or command.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct BuildLockObservation {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lock: Option<String>,
    // The last contending run, absent when the claim was never contended.
    pub holder: Option<String>,
    pub waited_s: u64,
    pub holder_alive: Option<bool>,
    pub holder_build_process: Option<bool>,
    pub hold_s: Option<u64>,
    pub no_build_observed_s: u64,
    pub observation: LockObservation,
}

// Written once, after video finalization and teardown; publication trusts nothing else.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalResult {
    pub verdict: String,
    pub cancelled: bool,
    pub final_verification: FinalVerification,
    pub ownership_proven: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FinalVerification {
    pub tested: String,
    #[serde(rename = "match")]
    pub matched: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    // Absent on records written before verification was classified.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub classification: Option<crate::candidate::VerificationClass>,
}

impl TerminalResult {
    pub fn publication_refusal(&self) -> Option<Failure> {
        let refuse = |code, detail: &str, next: &str| {
            Some(Failure::new(
                "publish",
                code,
                detail.to_string(),
                next.to_string(),
            ))
        };
        if self.cancelled {
            return refuse(
                FailureCode::RunCancelled,
                "the run was cancelled before its result was final",
                "re-run qaren pr; a cancelled run is never published",
            );
        }
        if !self.final_verification.matched
            && self.final_verification.classification
                == Some(crate::candidate::VerificationClass::Unreadable)
        {
            return Some(Failure::candidate_unavailable("publish"));
        }
        if !self.final_verification.matched {
            return refuse(
                FailureCode::CandidateDrifted,
                &format!(
                    "the tested candidate {} did not verify unchanged at the end of the run",
                    self.final_verification.tested
                ),
                "re-run qaren pr against an unchanged candidate",
            );
        }
        if !self.ownership_proven {
            return refuse(
                FailureCode::OwnershipUnproven,
                "the run's build, core or Metro processes were not proven gone at teardown",
                "run qaren cleanup for this run, then re-run qaren pr",
            );
        }
        None
    }
}

// The run's state, derived from phase, terminal and held. Read-only: writers still assign the fields.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RunState<'a> {
    // Created, DepsInstalled, ResourcesAllocated or Building.
    Preparing,
    Ready,
    HandedOff,
    // The walk is running.
    Walking,
    Ended {
        walked: Option<&'a TerminalResult>,
        cleanup: Cleanup<'a>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Cleanup<'a> {
    Clean,
    Owed,
    Held(&'a Held),
}

pub fn validate_run_id(run_id: &str) -> Result<(), Failure> {
    let ok = !run_id.is_empty()
        && !run_id.starts_with('-')
        && run_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-');
    if ok {
        Ok(())
    } else {
        Err(Failure::new(
            "load",
            FailureCode::RunRecordInvalid,
            format!("run id {run_id:?} must match [A-Za-z0-9-]+ and not start with -"),
            "pass a run id exactly as emitted by qaren prepare",
        ))
    }
}

impl RunRecord {
    // First match wins. A walk that ends with unclean teardown goes back to walking with terminal set,
    // and a hold is saved before terminal, so walking + held is ended whether terminal is there or not.
    pub fn state(&self) -> RunState<'_> {
        let walked = self.terminal.as_ref();
        let ended = |cleanup| RunState::Ended { walked, cleanup };
        match (self.phase, walked, self.held.as_ref()) {
            (Phase::Cleaned, _, _) => ended(Cleanup::Clean),
            (Phase::Failed, _, _) => ended(Cleanup::Owed),
            (Phase::Walking, _, Some(held)) => ended(Cleanup::Held(held)),
            (_, Some(_), _) => ended(Cleanup::Owed),
            (Phase::Walking, None, None) => RunState::Walking,
            (Phase::Ready, None, _) => RunState::Ready,
            (Phase::HandedOff, None, _) => RunState::HandedOff,
            (
                Phase::Created | Phase::DepsInstalled | Phase::ResourcesAllocated | Phase::Building,
                None,
                _,
            ) => RunState::Preparing,
        }
    }

    // The lease must be of the simulator that the record names now, not of another one.
    pub(crate) fn holds_device_lease(&self) -> bool {
        self.resources.lease.as_ref().is_some_and(|lease| {
            let of_simulator = self.resources.ios_simulator.as_ref().is_none_or(|sim| {
                let name = crate::lease::lock_name(Platform::Ios, &sim.udid);
                lease.lock_dir.file_name() == Some(name.as_ref())
            });
            of_simulator
                && lease.run_id == self.run_id
                && crate::buildplan::read_holder(&lease.lock_dir)
                    .is_some_and(|h| h.holder == lease.holder && h.run_id == self.run_id)
        })
    }

    pub(crate) fn borrowed_android_cleanup_complete(&self) -> bool {
        (self.resources.lease.is_none() && self.phase == Phase::Cleaned)
            || (self.resources.android_device.is_some() && self.resources.android_cleanup_complete)
    }

    pub(crate) fn require_android_cleanup_ownership(&self) -> Result<(), &'static str> {
        if !self.holds_device_lease() {
            return Err("the device lease is not held by this run");
        }
        if let Some(phone) = &self.resources.android_device {
            let held = self.resources.usb_device.as_ref().is_some_and(|usb| {
                usb.serial == phone.serial
                    && crate::buildplan::read_holder(&usb.lock_dir)
                        .is_some_and(|h| h.holder == usb.holder && h.run_id == self.run_id)
            });
            if !held {
                return Err("the USB device claim is not held by this run");
            }
        }
        Ok(())
    }

    pub fn run_dir(runs_root: &Path, run_id: &str) -> PathBuf {
        runs_root.join(run_id)
    }

    pub fn path(runs_root: &Path, run_id: &str) -> PathBuf {
        Self::run_dir(runs_root, run_id).join("run.json")
    }

    pub fn save(&self, runs_root: &Path) -> Result<(), Failure> {
        validate_run_id(&self.run_id)?;
        let dir = Self::run_dir(runs_root, &self.run_id);
        let target = dir.join("run.json");
        let tmp = dir.join(format!(".run.json.tmp.{}", std::process::id()));
        let write = || -> std::io::Result<()> {
            std::fs::create_dir_all(&dir)?;
            let body = serde_json::to_string_pretty(self)
                .map_err(|e| std::io::Error::other(format!("serialize run record: {e}")))?;
            std::fs::write(&tmp, body)?;
            std::fs::rename(&tmp, &target)?;
            Ok(())
        };
        write().map_err(|e| {
            Failure::new(
                self.phase.as_str(),
                FailureCode::RunRecordUpdateFailed,
                format!("cannot persist {}: {e}", target.display()),
                "check .qaren directory permissions",
            )
        })
    }

    pub fn load(runs_root: &Path, run_id: &str) -> Result<RunRecord, Failure> {
        validate_run_id(run_id)?;
        let path = Self::path(runs_root, run_id);
        let raw = std::fs::read_to_string(&path).map_err(|e| {
            Failure::new(
                "load",
                FailureCode::RunRecordUnavailable,
                format!("cannot read {}: {e}", path.display()),
                "pass a run id that exists under .qaren/runs/",
            )
        })?;
        let mut record: RunRecord = serde_json::from_str(&raw).map_err(|e| {
            Failure::new(
                "load",
                FailureCode::RunRecordInvalid,
                format!("{} is not a valid {RUN_SCHEMA} record: {e}", path.display()),
                "the record is corrupt; resolve ownership manually before touching resources",
            )
        })?;
        if record.schema != RUN_SCHEMA {
            return Err(Failure::new(
                "load",
                FailureCode::RunRecordInvalid,
                format!(
                    "{} carries schema {:?}, expected {RUN_SCHEMA}",
                    path.display(),
                    record.schema
                ),
                "this qaren build cannot interpret the record; do not guess ownership",
            ));
        }
        if record.run_id != run_id {
            return Err(Failure::new(
                "load",
                FailureCode::RunRecordInvalid,
                format!(
                    "{} embeds run_id {:?}, expected {run_id:?}",
                    path.display(),
                    record.run_id
                ),
                "the record is inconsistent; resolve ownership manually before touching resources",
            ));
        }
        if let Some(summary) = &record.play_protect {
            if let Err(detail) = summary.validate() {
                return Err(Failure::new(
                    "load", FailureCode::RunRecordInvalid, detail,
                    "the record is inconsistent; resolve ownership manually before touching resources",
                ));
            }
        }
        if !record.resources.borrowed_ios_stop.is_not_armed()
            && (record.scenario.platform != Platform::Ios
                || !record.resources.device_borrowed
                || !record
                    .resources
                    .ios_simulator
                    .as_ref()
                    .is_some_and(Resources::ios_simulator_canonical))
        {
            return Err(Failure::new(
                "load",
                FailureCode::RunRecordInvalid,
                format!(
                    "{} carries borrowed_ios_stop without a borrowed canonical iOS simulator resource",
                    path.display()
                ),
                "the record is inconsistent; resolve ownership manually before touching resources",
            ));
        }
        // Only a fresh-install admission note is evidence; an older record's stored log tail is never shown again.
        if let Some(failure) = record
            .failure
            .as_mut()
            .filter(|failure| failure.phase != "fresh_install")
        {
            failure.evidence.clear();
        }
        Ok(record)
    }

    // Only the recorded farm port's tunnel endpoint can address this run's emulator.
    pub fn farm_serial_consistent(&self) -> bool {
        let (Some(farm), Some(serial)) = (&self.resources.farm, &self.resources.adb_local_serial)
        else {
            return false;
        };
        let tunnel_port = self.resources.tunnel.as_ref().map(|t| t.local_port);
        crate::adapters::android::is_tunneled_serial(serial)
            && tunnel_port == Some(farm.adb_port)
            && *serial == crate::adapters::android::local_serial(farm.adb_port)
    }

    pub fn push_history(&mut self, at: String, note: &str) {
        self.history.push(HistoryEntry {
            at,
            phase: self.phase.as_str().to_string(),
            note: crate::redact::OutputText::from_output(note),
        });
    }
}

// Every process whose recorded start time cleanup compares before it frees a lock or sends a signal.
pub(crate) fn recorded_processes(record: &RunRecord) -> Vec<PidIdentity> {
    let resources = &record.resources;
    let build = match resources.build_process() {
        Some(BuildProcess::Running { identity, .. }) => identity.as_ref(),
        _ => None,
    };
    let core = resources.core.as_ref().and_then(|c| c.identity.as_ref());
    let metro = resources.metro.as_ref().and_then(|m| m.identity.as_ref());
    let tunnel = resources.tunnel.as_ref().and_then(|t| t.identity.as_ref());
    let adb = resources.adb_server.as_ref().and_then(|s| s.identity.as_ref());
    let recorder = resources.recorder.as_ref().and_then(|r| r.birth.as_ref());
    let drivers = resources.runner_drivers.iter().map(|d| &d.identity);
    [record.prepare.as_ref(), build, core, metro, tunnel, adb, recorder]
        .into_iter()
        .flatten()
        .chain(drivers)
        .cloned()
        .collect()
}

pub(crate) const UTC_START: &str = "ps-lstart-utc";

fn local_start(pid: i32, timeout_seconds: u64) -> CmdSpec {
    CmdSpec::new(
        "ps-lstart",
        "ps",
        &["-p", &pid.to_string(), "-o", "lstart="],
        timeout_seconds,
    )
}

fn utc_start(pid: i32, timeout_seconds: u64) -> CmdSpec {
    let mut spec = local_start(pid, timeout_seconds)
        .env("TZ", "UTC0")
        .env("LC_ALL", "C");
    spec.label = UTC_START.into();
    spec
}

pub(crate) fn recorded_start(recorded: &PidIdentity, timeout_seconds: u64) -> CmdSpec {
    if recorded.started_utc.is_some() {
        utc_start(recorded.pid, timeout_seconds)
    } else {
        local_start(recorded.pid, timeout_seconds)
    }
}

// Whether `printed`, the answer to `recorded_start`, is the recorded process's start. None when it cannot tell.
pub(crate) fn same_start(recorded: &PidIdentity, printed: &str) -> Option<bool> {
    let printed = printed.trim();
    if let Some(utc) = &recorded.started_utc {
        return Some(printed == utc);
    }
    if printed == recorded.started_at {
        return Some(true);
    }
    // An older record names neither its zone nor its language. Zones differ by whole quarter hours, so only this part
    // of the clock tells another process apart; the same process shows it in every zone and language.
    let (now, then) = quarter_clock(printed).zip(quarter_clock(&recorded.started_at))?;
    (now != then).then_some(false)
}

// The minute within its quarter hour and the second of the clock in `printed`, wherever its language puts it.
fn quarter_clock(printed: &str) -> Option<(u32, u32)> {
    printed.split_whitespace().find_map(|word| {
        let mut clock = word.split(':').map(|part| part.parse::<u32>().ok());
        let (_, minute, second) = (clock.next()??, clock.next()??, clock.next()??);
        clock.next().is_none().then_some((minute % 15, second))
    })
}

pub(crate) const START_RECHECK: &str = "ps-lstart-recheck";

// Whether a process now has the recorded number that can be the recorded one as well as another program.
pub(crate) fn start_is_unclear(runner: &mut dyn Runner, recorded: &PidIdentity) -> bool {
    if recorded.started_utc.is_some() {
        return false;
    }
    let mut spec = recorded_start(recorded, 10);
    spec.label = START_RECHECK.into();
    let printed = runner.run(&spec);
    printed.ok()
        && !printed.stdout.trim().is_empty()
        && same_start(recorded, &printed.stdout).is_none()
}

pub fn capture_pid_identity(runner: &mut dyn Runner, pid: i32) -> Option<PidIdentity> {
    let mut cleanup_runner = crate::exec::CleanupRunner(runner);
    let runner: &mut dyn Runner = &mut cleanup_runner;
    let started = runner.run(&local_start(pid, 10));
    let started_utc = runner.run(&utc_start(pid, 10));
    let command = runner.run(&CmdSpec::new(
        "ps-command",
        "ps",
        &["-p", &pid.to_string(), "-o", "command="],
        10,
    ));
    if !started.ok()
        || started.stdout.trim().is_empty()
        || !command.ok()
        || command.stdout.trim().is_empty()
    {
        return None;
    }
    Some(PidIdentity {
        pid,
        started_at: started.stdout.trim().to_string(),
        started_utc: (started_utc.ok() && !started_utc.stdout.trim().is_empty())
            .then(|| started_utc.stdout.trim().to_string()),
        command: crate::redact::OutputText::from_output(command.stdout.trim()),
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PidLiveness {
    AliveMatching,
    AliveForeign,
    Dead,
    Unknown,
}

pub fn probe_pid_identity(runner: &mut dyn Runner, recorded: &PidIdentity) -> PidLiveness {
    probe_pid_birth(runner, recorded).0
}

pub(crate) fn probe_pid_identity_until(
    runner: &mut dyn Runner,
    recorded: &PidIdentity,
    deadline_ms: Option<u64>,
) -> PidLiveness {
    probe_pid_birth_until(runner, recorded, deadline_ms).0
}

pub(crate) fn probe_seconds_left(runner: &dyn Runner, deadline_ms: Option<u64>) -> Option<u64> {
    let seconds = deadline_ms
        .map_or(10, |deadline| {
            deadline.saturating_sub(runner.monotonic_ms()) / 1000
        })
        .min(10);
    (seconds > 0).then_some(seconds)
}

// Also reports whether the recorded birth still holds the pid, alive or as an unreaped zombie, so it cannot be reused.
pub fn probe_pid_birth(runner: &mut dyn Runner, recorded: &PidIdentity) -> (PidLiveness, bool) {
    probe_pid_birth_until(runner, recorded, None)
}

fn probe_pid_birth_until(
    runner: &mut dyn Runner,
    recorded: &PidIdentity,
    deadline_ms: Option<u64>,
) -> (PidLiveness, bool) {
    let Some(seconds) = probe_seconds_left(runner, deadline_ms) else {
        return (PidLiveness::Unknown, false);
    };
    let started = runner.run(&recorded_start(recorded, seconds));
    if started.timed_out || started.exit_code.is_none() || !started.stderr.trim().is_empty() {
        return (PidLiveness::Unknown, false);
    }
    if !started.ok() || started.stdout.trim().is_empty() {
        return (PidLiveness::Dead, false);
    }
    // lstart is the birth identity; the command line is advisory only, because
    // pnpm shims exec-transition (sh -> node) after our capture.
    match same_start(recorded, &started.stdout) {
        Some(true) => {}
        Some(false) => return (PidLiveness::AliveForeign, false),
        None => return (PidLiveness::Unknown, false),
    }
    // A zombie keeps its lstart but is dead: unreaped child of a live
    // parent (e.g. a build that exited while prepare still polls it).
    let Some(seconds) = probe_seconds_left(runner, deadline_ms) else {
        return (PidLiveness::Unknown, false);
    };
    let stat = runner.run(&CmdSpec::new(
        "ps-stat",
        "ps",
        &["-p", &recorded.pid.to_string(), "-o", "stat="],
        seconds,
    ));
    if !stat.ok() {
        return (PidLiveness::Unknown, false);
    }
    if stat.stdout.trim_start().starts_with('Z') {
        return (PidLiveness::Dead, true);
    }
    (PidLiveness::AliveMatching, true)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RunnerDriverCleanup {
    pub details: RunnerDriverDetails,
    pub retired: Vec<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RunnerDriverDetails {
    pub result: RunnerDriverResult,
    pub signals: Vec<RunnerSignal>,
    pub identity_matched: bool,
    pub drivers: Vec<RunnerDriverDetail>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RunnerDriverDetail {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub liveness: Option<RunnerDriverLiveness>,
    pub result: RunnerDriverResult,
    pub signals: Vec<RunnerSignal>,
    pub identity_matched: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<crate::failure::RecoveryReason>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RunnerDriverResult {
    Reaped,
    Removed,
    Absent,
    Refused,
    Unresolved,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "UPPERCASE")]
pub enum RunnerSignal {
    Int,
    Term,
    Kill,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RunnerDriverLiveness {
    pub driver: RunnerPresence,
    pub group: RunnerPresence,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RunnerPresence {
    Present,
    Absent,
    Foreign,
    Unknown,
}

#[cfg(test)]
mod tests {
    use super::*;

    // A live run is never taken for a dead one in another time zone, and a reused pid still proves its run gone.
    #[test]
    fn a_start_time_tells_the_recorded_process_from_a_later_one() {
        let recorded = |utc: Option<&str>| PidIdentity {
            pid: 7,
            started_at: "Fri Dec  4 23:30:05 2026".into(),
            started_utc: utc.map(String::from),
            command: OutputText::from_output("qaren"),
        };
        let current = recorded(Some("Fri Dec  4 22:30:05 2026"));
        let older = recorded(None);
        for (identity, printed, same) in [
            (&current, "Fri Dec  4 22:30:05 2026\n", Some(true)),
            (&current, "Fri Dec  4 23:30:05 2026\n", Some(false)),
            (&older, "Fri Dec  4 23:30:05 2026\n", Some(true)),
            // Kathmandu is 4 h 45 min ahead; Kiritimati is 26 h ahead of Baker Island.
            (&older, "Sat Dec  5 04:15:05 2026\n", None),
            (&older, "Thu Dec  3 21:30:05 2026\n", None),
            // A Mac prints British English and German with the day first; Japanese has no clock with colons.
            (&older, "Fri  4 Dec 23:30:05 2026\n", None),
            (&older, "Sa  5 Dez 04:15:05 2026\n", None),
            (&older, "金 12月 4日 23時30分05秒 2026\n", None),
            (&older, "Fri Dec  4 23:31:05 2026\n", Some(false)),
            (&older, "Sat Dec  5 04:15:06 2026\n", Some(false)),
            (&older, "Sa  5 Dez 04:15:06 2026\n", Some(false)),
        ] {
            assert_eq!(same_start(identity, printed), same, "{identity:?} {printed}");
        }
    }

    #[test]
    fn pool_member_defaults_false_and_round_trips() {
        let old: Resources = serde_json::from_value(serde_json::json!({})).unwrap();
        assert_eq!(serde_json::to_value(&old).unwrap().get("pool_member"), None);
        let pooled: Resources =
            serde_json::from_value(serde_json::json!({"pool_member": true})).unwrap();
        assert_eq!(
            serde_json::to_value(&pooled).unwrap()["pool_member"],
            serde_json::json!(true)
        );
    }

    #[test]
    fn log_removal_fields_default_false_and_round_trip() {
        let old: Resources = serde_json::from_value(serde_json::json!({})).unwrap();
        assert!(!old.clear_log_on_stop && !old.simulator_log_cleared);
        let written = serde_json::to_value(&old).unwrap();
        assert_eq!(written.get("clear_log_on_stop"), None);
        assert_eq!(written.get("simulator_log_cleared"), None);
        let set: Resources = serde_json::from_value(
            serde_json::json!({"clear_log_on_stop": true, "simulator_log_cleared": true}),
        )
        .unwrap();
        let written = serde_json::to_value(&set).unwrap();
        assert_eq!(written["clear_log_on_stop"], serde_json::json!(true));
        assert_eq!(written["simulator_log_cleared"], serde_json::json!(true));
    }
}
