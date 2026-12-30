use crate::candidate::Candidate;
use crate::failure::Failure;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::PathBuf;

pub const RECEIPT_SCHEMA: &str = "qaren/1";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReceiptResult {
    Ready,
    Working,
    Failed,
    Cleaned,
    Refused,
    Unknown,
    Planned,
    Prewarmed,
    Pass,
    Fail,
    Published,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScenarioIdentity {
    pub name: String,
    pub platform: String,
    pub path: PathBuf,
    pub sha256: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct DeviceIdentity {
    // A physical iPhone is named by these three alone: its identifiers and name stay private.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ios: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ios_udid: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ios_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ios_device_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ios_runtime: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub farm_ssh_host: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub farm_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub farm_slot: Option<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub farm_lease_holder: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avd: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_serial: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_adb_port: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tunnel_local_port: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tunnel_identity: Option<crate::runrecord::PidIdentity>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_adb_serial: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usb_serial: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usb_lock_dir: Option<PathBuf>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usb_lock_holder: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MetroIdentity {
    pub port: u16,
    pub endpoint: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pid: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pgid: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub identity: Option<crate::runrecord::PidIdentity>,
}

// A passed block the core did not save, with the core's value-free reason.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BlockNotSaved {
    pub block: String,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Hint {
    pub code: String,
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Receipt {
    pub schema: String,
    pub verb: String,
    pub run_id: String,
    pub result: ReceiptResult,
    pub phase: String,
    pub emitted_at: String,
    // The owner's name for the machine that ran the check, from QAREN_MACHINE_NAME.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host: Option<crate::host_capacity::RunSamples>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub device_helpers: Vec<crate::device_helpers::Note>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scenario: Option<ScenarioIdentity>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub candidate: Option<Candidate>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device: Option<DeviceIdentity>,
    // The installed app a physical-iPhone check tested.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app: Option<crate::ios_target::AppProjection>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metro: Option<MetroIdentity>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub build: Option<crate::buildplan::BuildPlan>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub outcomes: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub timings_ms: BTreeMap<String, u64>,
    pub commands_executed: u64,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub artifacts: BTreeMap<String, PathBuf>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failure: Option<Failure>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recovery: Option<crate::failure::Recovery>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub build_lock: Option<crate::runrecord::BuildLockObservation>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub build_lock_waits: Vec<crate::runrecord::BuildLockObservation>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runtime_version: Option<crate::expo_updates::RuntimeVersion>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metro_bind: Option<crate::runrecord::MetroBind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub play_protect: Option<crate::runrecord::PlayProtectSummary>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pace_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub cleanup: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cleanup_details: Option<CleanupDetails>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub core_cleanup: Option<crate::runrecord::CoreCleanupEvidence>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fresh_install: Option<crate::runrecord::FreshInstallEvidence>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lane: Option<crate::runrecord::LaneEvidence>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub planned_commands: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ledger: Option<crate::report::LedgerSummary>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preflight_jev: Option<crate::core::JevRollup>,
    // The PR head moved during a `qaren pr` run; this names the commit that was tested.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tested_older_commit: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub blocks_written: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub hints: Vec<Hint>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub blocks_not_saved: Vec<BlockNotSaved>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub worktree_drift: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recipe: Option<crate::recipes::RecipeOutcome>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub held: Option<crate::runrecord::Held>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub continuation: Option<crate::continuation::Continuation>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mock: Option<crate::mock_scenario::MockSummary>,
    pub next_action: String,
    // Set for `check --dry-run` alone: value-by-value key masking and the exempt words that keep its answer readable.
    #[serde(skip)]
    pub(crate) dry_run: bool,
}

impl Receipt {
    pub fn new(
        verb: &str,
        run_id: &str,
        result: ReceiptResult,
        phase: &str,
        emitted_at: String,
    ) -> Self {
        Receipt {
            schema: RECEIPT_SCHEMA.to_string(),
            verb: verb.to_string(),
            run_id: run_id.to_string(),
            result,
            phase: phase.to_string(),
            emitted_at,
            machine: None,
            host: None,
            device_helpers: Vec::new(),
            scenario: None,
            candidate: None,
            device: None,
            app: None,
            metro: None,
            build: None,
            outcomes: if verb == "pr" {
                ["restore", "install", "stage", "publish"]
                    .into_iter()
                    .map(|name| (format!("deps_cache_{name}"), "skipped:not-reached".into()))
                    .collect()
            } else {
                BTreeMap::new()
            },
            timings_ms: BTreeMap::new(),
            commands_executed: 0,
            artifacts: BTreeMap::new(),
            failure: None,
            recovery: None,
            build_lock: None,
            build_lock_waits: Vec::new(),
            runtime_version: None,
            metro_bind: None,
            play_protect: None,
            pace_ms: None,
            cleanup: BTreeMap::new(),
            cleanup_details: None,
            core_cleanup: None,
            fresh_install: None,
            lane: None,
            planned_commands: Vec::new(),
            ledger: None,
            preflight_jev: None,
            tested_older_commit: None,
            blocks_written: Vec::new(),
            hints: Vec::new(),
            blocks_not_saved: Vec::new(),
            worktree_drift: Vec::new(),
            recipe: None,
            held: None,
            continuation: None,
            mock: None,
            next_action: String::new(),
            dry_run: false,
        }
    }

    pub fn with_mock(mut self, mock: Option<crate::mock_scenario::MockSummary>) -> Self {
        self.mock = mock;
        self
    }

    pub fn with_dry_run(mut self, dry_run: bool) -> Self {
        self.dry_run = dry_run;
        self
    }

    pub fn to_json(&self) -> String {
        let json = crate::redact::durable_receipt_json(self, self.dry_run).unwrap_or_else(|e| {
            let mut fallback = serde_json::json!({
                "schema": RECEIPT_SCHEMA,
                "verb": self.verb,
                "run_id": self.run_id,
                "result": "unknown",
                "phase": "emit",
                "emitted_at": self.emitted_at,
                "commands_executed": self.commands_executed,
                "failure": {
                    "phase": "emit",
                    "code": "RUN_RECORD_UPDATE_FAILED",
                    "detail": format!("receipt serialization failed: {e}"),
                    "next_action": "inspect the run directory manually"
                },
                "next_action": "inspect the run directory manually"
            });
            if let Some(mock) = &self.mock {
                fallback["mock"] = serde_json::json!(mock);
            }
            crate::redact::durable_receipt_json(&fallback, self.dry_run)
                .expect("fallback receipt is plain strings")
        });
        if self.dry_run {
            crate::redact::redact_receipt_api_key(json)
        } else {
            crate::redact::redact_api_key(&json)
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CleanupDetails {
    pub runner_driver: crate::runrecord::RunnerDriverDetails,
}
