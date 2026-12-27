use crate::exec::{CmdOutput, CmdSpec, Runner};
use crate::failure::{AdmissionCause, AdmissionFacts, Failure, FailureCode};
use crate::redact::redact_secrets;
use crate::runrecord::{PlayProtectOutcome, PlayProtectStatus, PlayProtectSummary};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::time::Duration;

mod app_end;
mod diagnostics;
mod metro_exit;
mod recovery;
pub use app_end::{AttachRestart, CrashWindow, CrashedProcess, StartedBy};
pub use metro_exit::{name_metro_exit, MetroLook, RecordedMetro};

pub const WIRE_VERSION: u64 = 1;
const MAX_ROWS: usize = 10_000;
const MAX_LINE_BYTES: usize = 4 * 1024 * 1024;
const INBOX_DEPTH: usize = 1_024;
const POST_KILL_GRACE_MS: u64 = 5_000;
// Time for a cancelled core to close its device session before the group is killed.
const CANCEL_GRACE_MS: u64 = 10_000;

// The request payload the core child reads as its first stdin line.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CoreRequest {
    pub run_id: String,
    pub t0: u64,
    pub walk_budget_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub step_budget_ms: Option<u64>,
    pub attach_budget_ms: u64,
    pub plan: String,
    pub prepared: Value,
    pub preflight_calls: Vec<JevCall>,
    pub platform: String,
    pub app_id: String,
    pub app_root: PathBuf,
    // A pull request run: the core reads and saves blocks only in this worktree's own folder, never through a link.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub own_blocks_only: bool,
    pub run_dir: PathBuf,
    pub lease: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub login_block: Option<String>,
    pub video_policy: crate::record::VideoPolicy,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub login_marker: Option<crate::config::LoginMarker>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub app_source: Option<&'static str>,
    // The named scenario the app was launched into; only with app_source "mock".
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mock_scenario: Option<CoreMockScenario>,
    // What an installed app's run keeps of its screen; the core hides the text when this is missing.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub screen_content: Option<crate::config::ScreenContent>,
    // Absent for full interaction; only an installed-app walk may carry it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub interaction: Option<CoreInteraction>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub play_protect_auto_decline: Option<bool>,
    // check --continue-from: the kept app process the walk must start and stay on; on Android also where this run's
    // Metro counts the bundles the app asks for.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub continued: Option<ContinuedApp>,
    // The source run saw private text the core cannot mask: no screen leaves for Jev, media or reports.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub private_history: bool,
    // check --pace; the core must echo it, or the run is refused.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pace_ms: Option<u64>,
    pub target: CoreTarget,
}

#[derive(Clone, Serialize)]
pub struct CoreMockScenario {
    pub v: u8,
    pub name: String,
    pub nonce: String,
    // The kinds of the saved login's steps, which the CLI checks the walk against and never sends.
    #[serde(skip)]
    pub login_steps: Vec<crate::mock_scenario::LoginStep>,
}

// The nonce never reaches a log, so a request printed for debugging leaves it out.
impl std::fmt::Debug for CoreMockScenario {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "CoreMockScenario({})", self.name)
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct CoreInteraction {
    pub policy: &'static str,
    pub targets: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContinuedApp {
    pub pid: i32,
    // Android: this run's Metro bundle-request count, which must stay 0 while the walk runs on the kept app.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bundle_requests: Option<PathBuf>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CoreTarget {
    pub device_id: String,
    pub device_name: String,
    pub metro_port: u16,
    pub metro_url_for_device: String,
    pub worktree: PathBuf,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metro_bundle_requests: Option<MetroBundleRequests>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub manifest_warm: Option<ManifestWarm>,
    // The CLI pinned this lane; the core must observe the app's first screen before row 1.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub warm_lane: bool,
    // Android: the dev-client deep link of this run's own launch, for the core's one restart.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub android_launch_url: Option<String>,
    // A physical iPhone: device_id stays its hardware UDID, which xcodebuild names it by.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ios_physical: Option<CorePhysical>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CorePhysical {
    pub hardware_udid: String,
    pub coredevice_id: String,
    pub tunnel_address: String,
    pub team_id: String,
    pub runner_bundle_id: String,
    pub app_pid: u32,
}

#[derive(Debug, Clone, Serialize)]
pub struct ManifestWarm {
    pub ms: u64,
    pub attempts: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MetroBundleRequests {
    pub path: PathBuf,
    pub at_launch: u64,
    pub outcomes_path: PathBuf,
    pub completed_at_launch: u64,
    pub failed_at_launch: u64,
    #[serde(flatten, skip_serializing_if = "Option::is_none")]
    pub registered: Option<BundleRegistrations>,
}

// Apps on this Metro whose bundle has run: where they are counted, and the count when the app launched.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BundleRegistrations {
    pub registered_path: PathBuf,
    pub registered_at_launch: u64,
}

// The borrowed emulator the core's adb calls are pinned to.
pub struct AndroidEnv {
    pub serial: String,
    pub server_port: u16,
    pub platform_tools: PathBuf,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum WithholdCause {
    RuntimeInput,
    ConcealedFill,
    SecureField,
    InputValue,
    GenericValue,
    CodeRow,
    Echo,
    ContinuedPrivate,
    UnreadSecure,
    RunPolicy,
    PhysicalDevice,
    RequestFixture,
}

impl WithholdCause {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::RuntimeInput => "runtime-input",
            Self::ConcealedFill => "concealed-fill",
            Self::SecureField => "secure-field",
            Self::InputValue => "input-value",
            Self::GenericValue => "generic-value",
            Self::CodeRow => "code-row",
            Self::Echo => "echo",
            Self::ContinuedPrivate => "continued-private",
            Self::UnreadSecure => "unread-secure",
            Self::RunPolicy => "run-policy",
            Self::PhysicalDevice => "physical-device",
            Self::RequestFixture => "request-fixture",
        }
    }

    pub fn sentence(self) -> &'static str {
        match self {
            Self::RuntimeInput => "the run holds runtime inputs",
            Self::ConcealedFill => "a filled field could not be read back",
            Self::SecureField => "a secure field was on screen",
            Self::InputValue => "an editable field showed text",
            Self::GenericValue => "a non-input element exposes an accessibility value",
            Self::CodeRow => "one-character boxes showed a typed value",
            Self::Echo => "a value already treated as private reappeared as text",
            Self::ContinuedPrivate => "the check this run continues saw private text",
            Self::UnreadSecure => "a secure field held a value this run did not type",
            Self::RunPolicy => "this run's setting keeps no pictures of the app",
            Self::PhysicalDevice => "this build takes no screenshots on a physical iPhone",
            Self::RequestFixture => "the run answers app requests from fixture files",
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum MediaKind {
    Input,
    Other,
    Text,
    Button,
    Cell,
    Image,
    Switch,
    Link,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum MediaSource {
    Typed,
    Observed,
    Concealed,
    Secret,
    Code,
    Input,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct MediaLatch {
    pub reason: WithholdCause,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<MediaKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<MediaSource>,
    pub line: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub count: Option<u64>,
}

impl MediaLatch {
    pub(crate) fn from_receipt_note(note: &str) -> Option<Self> {
        let (cause, line) = note.split_once("@line ")?;
        let (reason, qualifier) = cause
            .split_once('/')
            .map_or((cause, None), |(r, q)| (r, Some(q)));
        let reason: WithholdCause = serde_json::from_value(Value::String(reason.into())).ok()?;
        let mut entry = Self {
            reason,
            kind: None,
            source: None,
            line: line.parse().ok()?,
            count: None,
        };
        if let Some(qualifier) = qualifier {
            let value = Value::String(qualifier.into());
            match reason {
                WithholdCause::GenericValue => {
                    entry.kind = Some(serde_json::from_value(value).ok()?)
                }
                WithholdCause::Echo => entry.source = Some(serde_json::from_value(value).ok()?),
                _ => return None,
            }
        }
        (entry.receipt_note() == note).then_some(entry)
    }

    pub fn receipt_note(&self) -> String {
        let qualifier = self
            .kind
            .and_then(|kind| serde_json::to_value(kind).ok())
            .or_else(|| {
                self.source
                    .and_then(|source| serde_json::to_value(source).ok())
            });
        let qualifier = qualifier
            .as_ref()
            .and_then(Value::as_str)
            .map(|word| format!("/{word}"))
            .unwrap_or_default();
        format!("{}{qualifier}@line {}", self.reason.as_str(), self.line)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct MediaWithheld {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub screenshots: Option<MediaLatch>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub video: Option<MediaLatch>,
}

// The ledger the child returns as its result line; the wire is a contract, so it is read strictly.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Ledger {
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "AdmissionFacts::deserialize_optional"
    )]
    pub admission: Option<AdmissionFacts>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "passive"
    )]
    pub attach_restart: Option<AttachRestart>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub press_evidence: Option<PressEvidence>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "passive"
    )]
    pub refused_plan_line: Option<u64>,
    // Set by the CLI, never by the child: the app-owned mock scenario this run was launched in.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mock: Option<crate::mock_scenario::MockSummary>,
    // A refusal whose plan line had already sent an action to the app: its state may have changed.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub refused_line_sent: bool,
    // CONTINUATION_UNPROVEN only: why the walk was not on the kept app, read apart from the message, which strict
    // inputs mask.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "passive"
    )]
    pub continuation: Option<crate::continuation::Reason>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        serialize_with = "WirePlayProtect::serialize_optional",
        deserialize_with = "WirePlayProtect::deserialize_optional"
    )]
    pub play_protect: Option<PlayProtectSummary>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "passive"
    )]
    pub request_faults: Option<RequestFaultSummary>,
    pub verdict: String,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "passive"
    )]
    pub video_publication: Option<crate::record::VideoPublication>,
    #[serde(default)]
    pub video_policy: crate::record::VideoPolicy,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub video_policy_source: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "passive"
    )]
    pub non_strict_publication: Option<crate::record::NonStrictPublication>,
    // The core ended the walk holding a secret input, including one a private fill target promoted at runtime.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub strict_inputs: bool,
    // The walk saw or typed private text other than runtime inputs, or continued a run that did.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub private_history: bool,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "passive"
    )]
    pub media_withheld: Option<MediaWithheld>,
    // Epoch ms at which the walk proved the app's bundle and cleared its dev overlays; the published copy starts no earlier, and shows an earlier frame only when record::hold_last_frame holds the last one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub admitted_at_ms: Option<u64>,
    // Epoch ms after a pre-plan login replay; the uploaded copy shows only frames recorded from here on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub publish_from_ms: Option<u64>,
    #[serde(default)]
    pub publication_interrupted: bool,
    #[serde(
        default,
        skip_serializing_if = "Vec::is_empty",
        deserialize_with = "passive_continuity"
    )]
    pub continuity_events: Vec<ContinuityEvent>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "passive"
    )]
    pub continuity_events_dropped: Option<u32>,
    // The core's echo of the pace as read from its result line; run.rs compares it, then stores the pace the run
    // was asked for, so a saved ledger does not prove the walk kept it.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "passive"
    )]
    pub pace_ms: Option<u64>,
    pub path: String,
    pub blocks: Vec<BlockResult>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub blocks_written: Option<Vec<String>>,
    pub steps: Vec<Row>,
    pub jev: JevRollup,
    pub llm_turns: u64,
    pub escapes: u64,
    pub recoveries: u64,
    #[serde(
        rename = "declinedOptIns",
        default,
        skip_serializing_if = "Vec::is_empty"
    )]
    pub declined_opt_ins: Vec<DeclinedOptIn>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "passive"
    )]
    pub speed: Option<LedgerSpeed>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "passive"
    )]
    pub drawn_text: Option<DrawnTextSummary>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failure: Option<LedgerFailure>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "passive"
    )]
    pub recipe: Option<crate::recipes::RecipeCandidate>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PressEvidence {
    pub subreason: PressSubreason,
    pub held_press: HeldPress,
    pub outside_target_change: bool,
    pub captures: u8,
}

// The walk's request fault rules, each named by its plan line instead of its URL text.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RequestFaultSummary {
    pub rules: Vec<RequestFaultRule>,
    pub cleanup: RequestFaultCleanup,
    // Times the rules were set again after the app's JavaScript restarted during the walk.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rearmed: Option<u32>,
    // The app's lease ran out with a rule unspent or a late failure held, so a total of 0 does not show that the
    // rule's URL text matched nothing: a matching request may have gone out unshaped.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub lease_expired: bool,
    // Absent when the run never touched the bar, as in an app that keeps it off itself.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub log_box: Option<LogBoxBar>,
}

// What became of React Native's LogBox bar while the rules were set: numbers, never message text. The empty
// braces keep serde refusing unknown fields, which it ignores on a unit variant of a tagged enum.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(
    tag = "bar",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum LogBoxBar {
    // unhandled_rejections is the part of hidden_logs that are unhandled promise rejections.
    Hidden {
        hidden_logs: u32,
        unhandled_rejections: u32,
    },
    Unavailable {},
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RequestFaultRule {
    pub line: u64,
    pub action: RequestFaultAction,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delay_ms: Option<u32>,
    // How long the app's request was held before it failed; absent when it failed at once.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub after_ms: Option<u32>,
    // The file in .qaren/fixtures whose text answered the request, by name only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fixture_file: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub method: Option<RequestFaultMethod>,
    pub scope: RequestFaultScope,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub count: Option<u8>,
    // Requests the rule shaped; absent when the walk ended without reading the app's count, or when the
    // app lost its count of a next rule, so a missing value never reads as zero.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub matched: Option<u32>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum RequestFaultAction {
    Status,
    NetworkError,
    Delay,
    Fixture,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "UPPERCASE")]
pub enum RequestFaultMethod {
    Get,
    Post,
    Put,
    Patch,
    Delete,
    Head,
    Options,
}

impl RequestFaultMethod {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Get => "GET",
            Self::Post => "POST",
            Self::Put => "PUT",
            Self::Patch => "PATCH",
            Self::Delete => "DELETE",
            Self::Head => "HEAD",
            Self::Options => "OPTIONS",
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum RequestFaultScope {
    Next,
    Every,
}

// cleared: the app acknowledged the end of shaping. lapsed: the end got no answer it could trust (a read that ran
// may have lost its answer), so any rules still in the app stop when the in-app lease (8 s) runs out. reloaded:
// the app's JavaScript had restarted and held none.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum RequestFaultCleanup {
    Cleared,
    Lapsed,
    Reloaded,
}

const REQUEST_FAULT_MAX_COUNT: u8 = 20;
const REQUEST_FAULT_MAX_DELAY_MS: u32 = 60_000;

impl RequestFaultRule {
    fn valid(&self) -> bool {
        let action = match self.action {
            RequestFaultAction::Status => {
                self.status
                    .is_some_and(|status| (400..=599).contains(&status))
                    && self.delay_ms.is_none()
            }
            RequestFaultAction::Delay => {
                self.delay_ms
                    .is_some_and(|ms| (1..=REQUEST_FAULT_MAX_DELAY_MS).contains(&ms))
                    && self.status.is_none()
                    && self.after_ms.is_none()
            }
            RequestFaultAction::NetworkError => self.status.is_none() && self.delay_ms.is_none(),
            RequestFaultAction::Fixture => {
                self.status.is_some_and(|status| {
                    (200..=599).contains(&status) && ![204, 205, 304].contains(&status)
                }) && self.delay_ms.is_none()
                    && self.after_ms.is_none()
                    && self.method != Some(RequestFaultMethod::Head)
            }
        } && match &self.fixture_file {
            Some(name) => {
                self.action == RequestFaultAction::Fixture
                    && crate::request_fixtures::valid_name(name)
            }
            None => self.action != RequestFaultAction::Fixture,
        } && self
            .after_ms
            .is_none_or(|ms| (1..=REQUEST_FAULT_MAX_DELAY_MS).contains(&ms));
        let scope = match self.scope {
            RequestFaultScope::Next => self
                .count
                .is_some_and(|count| (1..=REQUEST_FAULT_MAX_COUNT).contains(&count)),
            RequestFaultScope::Every => self.count.is_none(),
        };
        self.line >= 1 && action && scope
    }

    fn uncounted(&self) -> Self {
        Self {
            matched: None,
            ..self.clone()
        }
    }

    // Whether this is the rule the plan arms at its line. Only a late failure or a fixture must be planned there.
    fn agrees(&self, planned: &BTreeMap<u64, Self>) -> bool {
        planned
            .get(&self.line)
            .map_or(!self.must_be_planned(), |rule| self.uncounted() == *rule)
    }

    fn must_be_planned(&self) -> bool {
        self.after_ms.is_some() || self.fixture_file.is_some()
    }
}

impl RequestFaultSummary {
    // The rules a walk armed, read from its rows when no settled count came back.
    fn from_rows(rows: &[Row]) -> Option<Self> {
        let mut rules: Vec<RequestFaultRule> = Vec::new();
        for row in rows {
            let Some(rule) = row.request_fault.as_ref().filter(|rule| rule.valid()) else {
                continue;
            };
            if !rules.iter().any(|known| known.line == rule.line) {
                rules.push(rule.uncounted());
            }
        }
        rules.sort_by_key(|rule| rule.line);
        (!rules.is_empty()).then_some(Self {
            rules,
            cleanup: RequestFaultCleanup::Lapsed,
            rearmed: None,
            lease_expired: false,
            log_box: None,
        })
    }
}

impl RequestFaultSummary {
    // One value-free line: each rule by its plan line, what it did, how often, and how shaping ended.
    pub fn summary_line(&self) -> String {
        let rules: Vec<String> = self.rules.iter().map(RequestFaultRule::summary).collect();
        let cleanup = match self.cleanup {
            RequestFaultCleanup::Cleared => "rules cleared in the app",
            RequestFaultCleanup::Lapsed => {
                "the end got no answer it could trust; any rules still in the app stop on their own within 8 s"
            }
            RequestFaultCleanup::Reloaded => "the app's JavaScript had restarted and held no rules",
        };
        let rearmed = match self.rearmed {
            Some(times) if times > 0 => format!(
                "; set again {times} time{} after the app's JavaScript restarted",
                if times == 1 { "" } else { "s" }
            ),
            _ => String::new(),
        };
        let expired = if self.lease_expired {
            "; the app stopped applying the rules after 8 s without renewal"
        } else {
            ""
        };
        format!(
            "{}; {cleanup}{rearmed}{expired}{}",
            rules.join("; "),
            self.log_box_words()
        )
    }

    fn log_box_words(&self) -> String {
        let (logs, rejections) = match self.log_box {
            None => return String::new(),
            Some(LogBoxBar::Unavailable {}) => {
                return "; React Native's LogBox bar could not be turned off and may cover part of a screen"
                    .to_string()
            }
            Some(LogBoxBar::Hidden {
                hidden_logs,
                unhandled_rejections,
            }) => (hidden_logs, unhandled_rejections),
        };
        let behind = match logs {
            0 => String::new(),
            1 => ", with 1 development log message behind it".to_string(),
            _ => format!(", with {logs} development log messages behind it"),
        };
        let unhandled = match rejections {
            0 => String::new(),
            1 => ", 1 of them an unhandled promise rejection".to_string(),
            _ => format!(", {rejections} of them unhandled promise rejections"),
        };
        let until = if self.cleanup == RequestFaultCleanup::Reloaded {
            ", until the app's JavaScript restarted"
        } else {
            ""
        };
        format!("; React Native's LogBox bar was kept off the screen{behind}{unhandled}{until}")
    }

    pub fn unmatched_lines(&self) -> Vec<u64> {
        self.rules
            .iter()
            .filter(|rule| rule.matched == Some(0))
            .map(|rule| rule.line)
            .collect()
    }
}

impl RequestFaultRule {
    fn summary(&self) -> String {
        let method = self
            .method
            .map_or(String::new(), |method| format!("{} ", method.as_str()));
        let mut effect = match self.action {
            RequestFaultAction::Status => format!("failed with {}", self.status.unwrap_or(0)),
            RequestFaultAction::NetworkError => "failed with a network error".to_string(),
            RequestFaultAction::Delay => format!("delayed by {} ms", self.delay_ms.unwrap_or(0)),
            RequestFaultAction::Fixture => format!(
                "matched fixture {} ({})",
                self.fixture_file.as_deref().unwrap_or_default(),
                self.status.unwrap_or(0)
            ),
        };
        // Counted when the hold starts, so the line does not say the app got the failure.
        if let Some(ms) = self.after_ms {
            effect = format!("{} after {ms} ms", effect.replacen("failed", "held to fail", 1));
        }
        let (counted, plural) = match (self.matched, self.scope) {
            (Some(matched), RequestFaultScope::Next) => {
                let count = self.count.unwrap_or(1);
                (format!("{matched} of {count}"), count != 1)
            }
            (Some(matched), RequestFaultScope::Every) => (matched.to_string(), matched != 1),
            (None, _) => ("an unknown number of".to_string(), true),
        };
        format!(
            "line {}: {counted} {method}request{} {effect}",
            self.line,
            if plural { "s" } else { "" }
        )
    }
}

pub(crate) fn parse_request_faults(value: &Value) -> Option<RequestFaultSummary> {
    let summary = RequestFaultSummary::deserialize(value).ok()?;
    (!summary.rules.is_empty()
        && summary.rules.len() <= MAX_ROWS
        && summary.rules.iter().all(RequestFaultRule::valid)
        && !matches!(
            summary.log_box,
            Some(LogBoxBar::Hidden { hidden_logs, unhandled_rejections }) if unhandled_rejections > hidden_logs
        ))
    .then_some(summary)
}

// The rule each request fault line of the prepared plan arms.
fn planned_faults(prepared: &Value) -> BTreeMap<u64, RequestFaultRule> {
    prepared["blocks"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|block| block["items"].as_array())
        .flatten()
        .filter_map(|item| {
            let (fault, action) = (&item["fault"], &item["fault"]["action"]);
            let rule = serde_json::json!({
                "line": item["line"], "action": action["kind"], "status": action["status"],
                "delayMs": action["ms"], "afterMs": action["afterMs"], "fixtureFile": action["fixtureFile"],
                "method": fault["method"], "scope": fault["scope"], "count": fault["count"],
            });
            serde_json::from_value::<RequestFaultRule>(rule).ok()
        })
        .map(|rule| (rule.line, rule))
        .collect()
}

// Whether each rule the result's steps and totals name is the one its plan line arms, and a pass counts exactly
// the late failures and fixtures it armed, so none is passed over in silence. The plan is the reference: a streamed row may
// leave its rule out until the walk's privacy policy is settled.
fn request_faults_agree(result: &Value, planned: &BTreeMap<u64, RequestFaultRule>) -> bool {
    let total = match result.get("requestFaults").map(parse_request_faults) {
        Some(Some(summary)) => summary.rules,
        Some(None) => return false,
        None => Vec::new(),
    };
    let steps = result["steps"].as_array().into_iter().flatten();
    let armed: Result<Vec<_>, _> = steps
        .filter_map(|step| step.get("requestFault"))
        .map(RequestFaultRule::deserialize)
        .collect();
    let Ok(armed) = armed else { return false };
    let planned_lines = |rules: &[RequestFaultRule]| -> BTreeSet<u64> {
        let kept = rules.iter().filter(|rule| rule.must_be_planned());
        kept.map(|rule| rule.line).collect()
    };
    armed.iter().all(|rule| rule.matched.is_none())
        && armed.iter().chain(&total).all(|rule| rule.agrees(planned))
        && (result["verdict"] != "PASS" || planned_lines(&armed) == planned_lines(&total))
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum PressSubreason {
    SelectionUnverified,
    TargetIdentityUnavailable,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum HeldPress {
    NotTriedUnsafe,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct BlockResult {
    pub key: String,
    pub outcome: String,
    pub source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub saved: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unsavable: Option<String>,
}

// The identity a passed step used, stored in the block's action file.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Selector {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
}

pub fn valid_ledger_path(path: &str) -> bool {
    path == "walk"
        || path == "replay"
        || path.strip_prefix("replay→walk@").is_some_and(|line| {
            !line.is_empty() && line.bytes().all(|b| b.is_ascii_digit()) && !line.starts_with('0')
        })
}

fn valid_blocks(blocks: &[BlockResult]) -> bool {
    blocks.iter().all(|block| {
        matches!(block.outcome.as_str(), "pass" | "fail")
            && matches!(block.source.as_str(), "discovered" | "replayed" | "patched")
            && block.saved != Some(true)
    })
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct JevRollup {
    pub calls: u64,
    pub median_ms: u64,
    #[serde(default)]
    pub input_tokens: u64,
    #[serde(default)]
    pub call_details: Vec<JevCall>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct JevCall {
    pub question_ids: Vec<String>,
    pub scope: String,
    pub input_tokens: Option<u64>,
    pub ms: u64,
    pub outcome: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub diagnostic: Option<JevDiagnostic>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "kebab-case", try_from = "String")]
pub enum JevDiagnostic {
    RetryAfterOutsideWindow,
}

impl TryFrom<String> for JevDiagnostic {
    type Error = &'static str;

    fn try_from(value: String) -> Result<Self, Self::Error> {
        match value.as_str() {
            "retry-after-outside-window" => Ok(Self::RetryAfterOutsideWindow),
            _ => Err("invalid Jev diagnostic"),
        }
    }
}

// The value-free announcement that a plan line begins; its row later carries the same operation id.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StepStart {
    pub operation_id: u64,
    pub line: u64,
    pub kind: String,
    pub t: u64,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum RowOrigin {
    Plan,
    Support,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Row {
    pub block: String,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "passive"
    )]
    pub origin: Option<RowOrigin>,
    #[serde(default, skip_serializing_if = "is_zero")]
    pub operation_id: u64,
    pub line: u64,
    pub attempt: u64,
    pub kind: String,
    pub resolved_by: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub r#ref: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub screenshot: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "passive"
    )]
    pub screenshot_withheld: Option<WithholdCause>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "passive"
    )]
    pub drawn_text: Option<DrawnText>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "passive"
    )]
    pub drawn_cause: Option<DrawnCause>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "passive"
    )]
    pub cover_unproven: Option<CoverUnproven>,
    pub t: u64,
    pub outcome: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub unverified_press: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub unverified_draw: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub react_coverage: Option<ReactCoverage>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub react_connections: Vec<ReactConnectionEvent>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "passive"
    )]
    pub timing: Option<RowTiming>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub selector: Option<Selector>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kept: Option<KeptCounts>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub case_normalized: Option<CaseNormalized>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "passive"
    )]
    pub entry_mismatch: Option<EntryMismatch>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dialog: Option<DialogTap>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "passive"
    )]
    pub method: Option<FillMethod>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "passive"
    )]
    pub keyboard_cleared: Option<KeyboardCleared>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "passive"
    )]
    pub retry_cause: Option<RetryCause>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "passive"
    )]
    pub request_fault: Option<RequestFaultRule>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "passive"
    )]
    pub scroll_detail: Option<ScrollDetail>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "passive"
    )]
    pub dev_error: Option<DevErrorDismissal>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "overlay_checks"
    )]
    pub overlay_checks: Option<Vec<OverlayHitReceipt>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "passive"
    )]
    pub scroll_band: Option<ScrollBandReceipt>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "passive"
    )]
    pub ground_proof: Option<GroundProof>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "passive"
    )]
    pub implicit_wait_ms: Option<u64>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "passive"
    )]
    pub interruption: Option<InterruptionReceipt>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "passive"
    )]
    pub collapsed: Option<Vec<CollapsedCandidate>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "passive"
    )]
    pub candidate_exclusions: Option<Vec<CandidateExclusion>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "passive"
    )]
    pub covered_by: Option<CoveredBy>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "inconclusive_presses"
    )]
    pub inconclusive_presses: Option<BTreeMap<LiveCheckReason, u32>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "press_outcome_unknown"
    )]
    pub press_outcome_unknown: Option<u32>,
    // A Double tap row: the runner's read-back of the taps it sent back to back; only 2 is kept.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "double_tap_count"
    )]
    pub taps: Option<u8>,
    // QaReN closed the keyboard before this Tap, because the scroll view would have used the first touch to close it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub first_touch_taken: bool,
}

// Why an iOS tap was sent although its live check gave no answer; `unreported` when the runner named no listed word.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "kebab-case")]
pub enum LiveCheckReason {
    Expired,
    NoIdentity,
    Absent,
    Ambiguous,
    Exception,
    Deadline,
    ReadFailed,
    Unreported,
}

impl LiveCheckReason {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Expired => "expired",
            Self::NoIdentity => "no-identity",
            Self::Absent => "absent",
            Self::Ambiguous => "ambiguous",
            Self::Exception => "exception",
            Self::Deadline => "deadline",
            Self::ReadFailed => "read-failed",
            Self::Unreported => "unreported",
        }
    }
}

// Diagnostics only: an empty map, an unlisted word or a zero count drops the field, never the row.
pub fn inconclusive_counts(value: Value) -> Option<BTreeMap<LiveCheckReason, u32>> {
    serde_json::from_value::<BTreeMap<LiveCheckReason, u32>>(value)
        .ok()
        .filter(|counts| !counts.is_empty() && counts.values().all(|&count| count > 0))
}

fn inconclusive_presses<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<BTreeMap<LiveCheckReason, u32>>, D::Error> {
    Ok(inconclusive_counts(Value::deserialize(deserializer)?))
}

fn double_tap_count<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<u8>, D::Error> {
    Ok(passive(deserializer)?.filter(|&count: &u8| count == 2))
}

fn press_outcome_unknown<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<u32>, D::Error> {
    Ok(passive(deserializer)?.filter(|&count: &u32| count > 0))
}

// Value-free interruption decision for a step.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InterruptionReceipt {
    pub considered: bool,
    pub outcome: InterruptionOutcome,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub veto: Option<InterruptionVeto>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provenance: Option<InterruptionProvenance>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_line: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_kind: Option<InterruptionTargetKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sole_decline: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub press_centre_y: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub screen_class: Option<InterruptionScreenClass>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub after_planned_press: Option<bool>,
}

// One permission opt-in dismissal; a line repeats when one step declined two.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DeclinedOptIn {
    pub line: u64,
    pub after_planned_press: bool,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum InterruptionScreenClass {
    PermissionOptIn,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum InterruptionOutcome {
    Vetoed,
    Dismissed,
    NotDispatched,
    Ambiguous,
    DidNotDisappear,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum InterruptionVeto {
    Front,
    Coverage,
    CurrentTarget,
    UncoveredTarget,
    LaterTarget,
    PreviousPlanPress,
    NoCandidate,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum InterruptionProvenance {
    Presence,
    Ownership,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum InterruptionTargetKind {
    Press,
    Fill,
    Wait,
    Check,
    Scroll,
}

impl InterruptionReceipt {
    // One report line; the target is named by its plan line, never by its text.
    pub fn summary(&self) -> String {
        // Every field enum is a unit enum, so it always serializes to its kebab-case name.
        fn word(value: impl Serialize) -> String {
            serde_json::to_value(value)
                .ok()
                .and_then(|value| value.as_str().map(str::to_string))
                .unwrap_or_default()
        }
        let mut text = format!("interruption recovery: {}", word(self.outcome));
        let detail: Vec<String> = [
            self.veto.map(word),
            self.provenance.map(word),
            self.target_line.map(|line| match self.target_kind {
                Some(kind) => format!("line {line} ({})", word(kind)),
                None => format!("line {line}"),
            }),
            self.sole_decline
                .filter(|sole| *sole)
                .map(|_| "only control is the decline".to_string()),
            self.press_centre_y
                .filter(|y| y.is_finite())
                .map(|y| format!("press centre y {y:.0} pt")),
            self.screen_class.map(word),
            self.after_planned_press
                .filter(|after| *after)
                .map(|_| "after the plan's own tap".to_string()),
        ]
        .into_iter()
        .flatten()
        .collect();
        if !detail.is_empty() {
            text.push_str(&format!(" ({})", detail.join("; ")));
        }
        text
    }
}

// A same-label match counted as the innermost same-label control inside it.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct CollapsedCandidate {
    #[serde(rename = "ref", deserialize_with = "native_capture_ref")]
    pub reference: String,
    pub kind: CarrierKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub frame: Option<DialogRect>,
    #[serde(deserialize_with = "native_capture_ref")]
    pub into: String,
}

// A same-label candidate set aside on proof before the target was chosen or refused.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct CandidateExclusion {
    #[serde(rename = "ref", deserialize_with = "native_capture_ref")]
    pub reference: String,
    pub kind: CarrierKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub frame: Option<DialogRect>,
    pub reason: ExclusionReason,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum ExclusionReason {
    OffscreenByFrame,
    ClippedByViewport,
    UnderKeyboard,
    NotHittable,
    StaticText,
}

impl ExclusionReason {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::OffscreenByFrame => "offscreen-by-frame",
            Self::ClippedByViewport => "clipped-by-viewport",
            Self::UnderKeyboard => "under-keyboard",
            Self::NotHittable => "not-hittable",
            Self::StaticText => "static-text",
        }
    }
}

// What covered the target's centre before the tap; a label only from the core's fixed dismiss vocabulary.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct CoveredBy {
    #[serde(rename = "ref", deserialize_with = "native_capture_ref")]
    pub reference: String,
    pub kind: CarrierKind,
    pub frame: DialogRect,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "decline_label"
    )]
    pub label: Option<String>,
}

const DECLINE_LABELS: [&str; 9] = [
    "Close",
    "Not now",
    "Not Now",
    "Maybe later",
    "Later",
    "Skip",
    "No thanks",
    "Dismiss",
    "Cancel",
];

fn decline_label<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<String>, D::Error> {
    // Any other word drops only the label, so the cover fact survives a vocabulary change in the core.
    let value = String::deserialize(deserializer)?;
    Ok(DECLINE_LABELS.contains(&value.as_str()).then_some(value))
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OverlayHitReceipt {
    pub observation: u64,
    pub live_hit: HitProbeResult,
    pub predicate: OverlayCoverage,
    // Why an unavailable read gave no answer: one fixed word; any other word drops only this field.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "live_check_reason"
    )]
    pub live_check_reason: Option<String>,
}

// The core's, the iOS client's and the runner's fixed words for a read-only hit probe with no answer.
const LIVE_CHECK_REASONS: &[&str] = &[
    "not-identifiable",
    "no-reader",
    "no-generation",
    "no-frame",
    "late",
    "threw",
    "stale-ref",
    "identity-changed",
    "runner-refused",
    "generation-changed",
    "expired",
    "no-identity",
    "absent",
    "ambiguous",
    "exception",
    "deadline",
    "read-failed",
    "unreported",
];

// Any value that is not one listed word drops only this field, never its check or the check's siblings.
fn live_check_reason<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<String>, D::Error> {
    let value = serde_json::Value::deserialize(deserializer)?;
    Ok(value
        .as_str()
        .filter(|word| LIVE_CHECK_REASONS.contains(word))
        .map(str::to_owned))
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "kebab-case")]
pub enum HitProbeResult {
    Hittable,
    NotHittable,
    Moved,
    Unavailable,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OverlayCoverage {
    pub frame_present: bool,
    pub viewport_present: Option<bool>,
    pub viewport_outside: Option<bool>,
    pub keyboard_visible: Option<bool>,
    pub keyboard_frame_present: Option<bool>,
    pub keyboard_coverage: Option<bool>,
    pub centre_inside_keyboard: Option<bool>,
    pub branch: OverlayBranch,
    pub cutter: Option<BandCut>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum OverlayBranch {
    Overlay,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BandCut {
    #[serde(rename = "ref", deserialize_with = "native_capture_ref")]
    pub reference: String,
    pub kind: CarrierKind,
    pub frame: DialogRect,
    pub edge: BandEdge,
    pub before: BandEdges,
    pub after: BandEdges,
}

// Whether a clearance drag across plain layers was proven by a native witness, or why not.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "status", rename_all = "kebab-case", deny_unknown_fields)]
pub enum GroundProof {
    NotNeeded,
    BandTooSmall,
    NoWitness,
    WitnessUnavailable,
    Proven {
        #[serde(rename = "ref", deserialize_with = "native_capture_ref")]
        reference: String,
        kind: CarrierKind,
    },
    SolidView {
        #[serde(rename = "ref", deserialize_with = "native_capture_ref")]
        reference: String,
        kind: CarrierKind,
        frame: DialogRect,
    },
    WitnessNotHittable {
        count: u8,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum CarrierKind {
    Button,
    Input,
    Switch,
    Link,
    Cell,
    Text,
    Image,
    Other,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum BandEdge {
    Top,
    Bottom,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct BandEdges {
    pub top: f64,
    pub bottom: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct ScrollBandReceipt {
    pub status: ScrollBandStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub band: Option<DialogRect>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "kebab-case")]
pub enum ScrollBandStatus {
    NoGeometry,
    OverlayCut,
    Clear,
    Unreachable,
    TooSmall,
}

fn native_capture_ref<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<String, D::Error> {
    let value = String::deserialize(deserializer)?;
    if value.len() <= 20
        && value.strip_prefix("@e").is_some_and(|suffix| {
            !suffix.is_empty() && suffix.bytes().all(|byte| byte.is_ascii_digit())
        })
    {
        Ok(value)
    } else {
        Err(serde::de::Error::custom("invalid native capture reference"))
    }
}

fn overlay_checks<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<Vec<OverlayHitReceipt>>, D::Error> {
    // A reason explains only a read that gave no answer.
    Ok(passive(deserializer)?
        .filter(|checks: &Vec<OverlayHitReceipt>| checks.len() <= 64)
        .map(|mut checks| {
            for check in &mut checks {
                if check.live_hit != HitProbeResult::Unavailable {
                    check.live_check_reason = None;
                }
            }
            checks
        }))
}

// A plain scroll that passed although every dispatched attempt left the screen unchanged; never an end-of-content proof.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct ScrollDetail {
    pub status: ScrollStatus,
    pub attempts: u8,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ScrollStatus {
    NoVisibleChange,
    NoVisibleChangeContentRemains,
}

impl ScrollStatus {
    pub fn warning(self) -> Option<&'static str> {
        match self {
            Self::NoVisibleChange => None,
            Self::NoVisibleChangeContentRemains => Some("two scrolls were dispatched inside the scroll view and nothing moved although content extends beyond it"),
        }
    }
}

// The development error overlay variant and dismissal attempt number, including failed attempts.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", try_from = "DevErrorDismissalWire")]
pub struct DevErrorDismissal {
    pub variant: DevErrorVariant,
    pub dismissal: u8,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub after_action: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub proof: Option<DevErrorProof>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DevErrorDismissalWire {
    variant: DevErrorVariant,
    dismissal: u8,
    after_action: Option<bool>,
    proof: Option<DevErrorProof>,
}

impl TryFrom<DevErrorDismissalWire> for DevErrorDismissal {
    type Error = &'static str;

    fn try_from(wire: DevErrorDismissalWire) -> Result<Self, Self::Error> {
        match (wire.after_action, wire.proof) {
            (None, None) => {}
            (Some(true), Some(_))
                if wire.dismissal == 1 && wire.variant == DevErrorVariant::Redbox => {}
            _ => return Err("post-action dismissal requires one RedBox dismissal and its proof"),
        }
        Ok(Self {
            variant: wire.variant,
            dismissal: wire.dismissal,
            after_action: wire.after_action,
            proof: wire.proof,
        })
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum DevErrorProof {
    NextTestIdAppeared,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum DevErrorVariant {
    Redbox,
    Logbox,
}

// The dismissal tier that hid a visible keyboard before a press.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum KeyboardCleared {
    NativeControl,
    Js,
}

// Why a press was sent a second time.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum RetryCause {
    KeyboardSwallowedTap,
    DevRedbox,
}

// The Fill ladder rung a fill row used.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum FillMethod {
    AlreadySet,
    Keyboard,
    ClearType,
    SetHandler,
}

impl FillMethod {
    pub fn as_str(self) -> &'static str {
        match self {
            FillMethod::AlreadySet => "already-set",
            FillMethod::Keyboard => "keyboard",
            FillMethod::ClearType => "clear-type",
            FillMethod::SetHandler => "set-handler",
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "lowercase")]
pub enum ReactCoverage {
    Unknown,
    Incomplete,
    Reconnected,
    Lost,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ReactConnectionEvent {
    Lost,
    Reconnected,
}

impl ReactCoverage {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Unknown => "unknown",
            Self::Incomplete => "incomplete",
            Self::Reconnected => "reconnected",
            Self::Lost => "lost",
        }
    }
}

fn is_zero(value: &u64) -> bool {
    *value == 0
}

// Characters typed into a field that changed only their letter case.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct CaseNormalized {
    pub chars: u64,
}

// How a refused private fill differed from the requested text, as counts only.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct EntryMismatch {
    pub len: u64,
    pub exp: u64,
    pub prefix: u64,
    pub suffix: u64,
    pub case_eq: bool,
}

impl EntryMismatch {
    pub fn detail(&self) -> String {
        format!(
            "field held {} of {} chars, first {} and last {} matching{}",
            self.len,
            self.exp,
            self.prefix,
            self.suffix,
            if self.case_eq {
                ", letter case only"
            } else {
                ""
            }
        )
    }
}

impl Row {
    // Fixed words, so the report line and live progress say the same and masking has nothing to hide.
    pub fn first_touch_note(&self) -> &'static str {
        if self.first_touch_taken {
            "; the first touch would only have closed the keyboard, so QaReN closed it first"
        } else {
            ""
        }
    }

    // How long --pace waited before this row's step, in words the masking has nothing to hide in.
    pub fn pace_note(&self) -> String {
        self.timing
            .as_ref()
            .and_then(|timing| timing.pace_ms)
            .map(|ms| {
                format!(
                    "; --pace waited {}.{} s before this step",
                    ms / 1000,
                    ms % 1000 / 100
                )
            })
            .unwrap_or_default()
    }

    // The value-free count line for an unverified fill, rendered from numbers the masking never saw.
    pub fn fill_detail(&self) -> Option<String> {
        self.kept
            .as_ref()
            .and_then(KeptCounts::detail)
            .or_else(|| {
                self.case_normalized
                    .as_ref()
                    .map(|n| format!("field case-normalized {} chars", n.chars))
            })
            .or_else(|| self.entry_mismatch.as_ref().map(EntryMismatch::detail))
    }
}

// Character counts of an unverified fill, carried as numbers because masking may hide digits in the reason.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct KeptCounts {
    pub typed: u64,
    pub observed: Vec<u64>,
}

impl KeptCounts {
    pub fn detail(&self) -> Option<String> {
        let first = *self.observed.first()?;
        let held = if self.observed.iter().all(|&n| n == first) {
            first.to_string()
        } else {
            let all: Vec<String> = self.observed.iter().map(u64::to_string).collect();
            all.join(" and ")
        };
        Some(format!(
            "field kept {held} of {} chars on {} attempts",
            self.typed,
            self.observed.len()
        ))
    }
}

// The system dialog button the runner proved it tapped. A dialog line's label is one of QaReN's own constants; a
// Tap's was read from the prompt, and the core sends `•••` where the run keeps no screen text and the plan does not
// quote it.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct DialogTap {
    pub label: String,
    pub rect: DialogRect,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct DialogRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl Row {
    fn redact_evidence(&mut self) {
        if let Some(selector) = &mut self.selector {
            for text in [&mut selector.id, &mut selector.text].into_iter().flatten() {
                *text = redact_secrets(text);
            }
        }
        for text in [&mut self.text, &mut self.reason].into_iter().flatten() {
            *text = redact_secrets(text);
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum ContinuitySignal {
    DevClientPicker,
    FirstRunTutorial,
    RunnerRecovery,
    RunnerLeak,
    AppNotRunning,
    AppProcessChanged,
    DevOverlay,
    AppProcessGone,
    AppProcessUnproven,
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ContinuityEvent {
    pub signal: ContinuitySignal,
    pub at_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line: Option<u32>,
    pub counted: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub before_admission: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<Value>,
}

impl ContinuityEvent {
    pub fn planned(&self) -> bool {
        self.signal == ContinuitySignal::AppProcessChanged
            && self
                .detail
                .as_ref()
                .is_some_and(|detail| detail["planned"] == Value::Bool(true))
    }

    pub fn owner(&self) -> &'static str {
        match self.signal {
            ContinuitySignal::AppNotRunning | ContinuitySignal::AppProcessChanged | ContinuitySignal::AppProcessGone => "app",
            ContinuitySignal::DevClientPicker | ContinuitySignal::FirstRunTutorial | ContinuitySignal::DevOverlay => "dev-client",
            ContinuitySignal::RunnerRecovery | ContinuitySignal::RunnerLeak if self.detail.as_ref().is_some_and(|detail| {
                matches!((detail["fromPid"].as_u64(), detail["toPid"].as_u64()), (Some(from), Some(to)) if from != to)
            }) => "app",
            _ => "qaren",
        }
    }
}

fn passive_continuity<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> Result<Vec<ContinuityEvent>, D::Error> {
    Ok(passive(d)?.unwrap_or_default())
}

// How far a refused walk got: fixed words and numbers only, never the app's or the plan's text.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WalkProgress {
    pub steps_passed: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_passed_line: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub refused_line: Option<u64>,
    pub refused_line_sent: bool,
}

impl WalkProgress {
    pub fn sentence(&self) -> String {
        let changed = "the app may no longer be in the state the plan started from.";
        let sent = self
            .refused_line
            .filter(|_| self.refused_line_sent)
            .map(|line| format!("line {line} had already sent its action to the app"));
        let passed = self.last_passed_line.map(|last| {
            format!(
                "the walk passed {}, the last at line {last}",
                steps(self.steps_passed)
            )
        });
        let clauses: Vec<String> = [passed, sent].into_iter().flatten().collect();
        format!("Before this refusal {}; {changed}", clauses.join(", and "))
    }
}

fn steps(count: u64) -> String {
    if count == 1 {
        "1 step".to_string()
    } else {
        format!("{count} steps")
    }
}

impl Ledger {
    pub fn refused_step(&self) -> Option<u64> {
        let line = self.refused_plan_line.filter(|&line| line > 0)?;
        if self
            .failure
            .as_ref()
            .is_some_and(|failure| failure.step != line)
            || !self.steps.iter().any(|row| {
                row.line == line && row.origin == Some(RowOrigin::Plan) && row.outcome == "fail"
            })
        {
            return None;
        }
        Some(line)
    }

    pub fn walk_progress(&self, refused_line: Option<u64>) -> Option<WalkProgress> {
        let mut passed = std::collections::BTreeSet::new();
        let mut last_passed_line = None;
        for row in self
            .steps
            .iter()
            .filter(|row| row.line > 0 && row.outcome == "pass")
        {
            match row.origin? {
                RowOrigin::Plan => {
                    last_passed_line = Some(row.line);
                    passed.insert(row.line);
                }
                RowOrigin::Support => {}
            }
        }
        let refused_line_sent = self.refused_line_sent && refused_line.is_some();
        if passed.is_empty() && !refused_line_sent {
            return None;
        }
        Some(WalkProgress {
            steps_passed: passed.len() as u64,
            last_passed_line,
            refused_line,
            refused_line_sent,
        })
    }

    /// The event that explains a withheld video. A restart the plan asked for yields to an app event it did not
    /// ask for, but explains whatever follows it, such as the dev launcher the restarted app stopped at.
    pub fn first_counted(&self) -> Option<&ContinuityEvent> {
        let planned = self
            .continuity_events
            .iter()
            .filter(|event| event.counted && event.planned())
            .min_by_key(|event| event.at_ms);
        let Some(planned) = planned else {
            return self.first_unplanned(u64::MAX);
        };
        self.continuity_events
            .iter()
            .filter(|event| event.counted && !event.planned() && event.owner() == "app")
            .min_by_key(|event| event.at_ms)
            .or_else(|| self.first_unplanned(planned.at_ms))
            .or(Some(planned))
    }

    fn first_unplanned(&self, before_ms: u64) -> Option<&ContinuityEvent> {
        let first = self
            .continuity_events
            .iter()
            .filter(|event| event.counted && !event.planned() && event.at_ms < before_ms)
            .min_by_key(|event| event.at_ms)?;
        if matches!(
            first.signal,
            ContinuitySignal::RunnerRecovery
                | ContinuitySignal::RunnerLeak
                | ContinuitySignal::AppProcessUnproven
        ) && first.owner() == "qaren"
        {
            return self
                .continuity_events
                .iter()
                .filter(|event| {
                    event.counted
                        && !event.planned()
                        && event.at_ms >= first.at_ms
                        && event.at_ms < before_ms
                        && matches!(
                            event.signal,
                            ContinuitySignal::AppNotRunning
                                | ContinuitySignal::AppProcessChanged
                                | ContinuitySignal::AppProcessGone
                                | ContinuitySignal::DevClientPicker
                                | ContinuitySignal::FirstRunTutorial
                        )
                })
                .min_by_key(|event| event.at_ms)
                .or(Some(first));
        }
        Some(first)
    }

    pub fn uncounted_runner_recoveries_after(
        &self,
        admitted_ms: u64,
    ) -> impl Iterator<Item = &ContinuityEvent> {
        self.continuity_events.iter().filter(move |event| {
            !event.counted
                && event.before_admission != Some(true)
                && event.at_ms >= admitted_ms
                && matches!(
                    event.signal,
                    ContinuitySignal::RunnerRecovery | ContinuitySignal::RunnerLeak
                )
        })
    }

    fn redact_evidence(&mut self) {
        for row in &mut self.steps {
            row.redact_evidence();
        }
        for block in &mut self.blocks {
            if let Some(text) = &mut block.unsavable {
                *text = redact_secrets(text);
            }
        }
        if let Some(failure) = &mut self.failure {
            failure.seen = redact_secrets(&failure.seen);
        }
    }
}

// Timing is diagnostics only: a malformed value is dropped, never a reason to reject the row or ledger.
fn passive<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: serde::de::DeserializeOwned,
{
    Ok(serde_json::from_value(Value::deserialize(deserializer)?).ok())
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "kebab-case")]
pub enum SettleMethod {
    WindowGate,
    ScreenStatic,
    SnapshotEq,
    Timeout,
    Unknown,
    Mixed,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RowTiming {
    // The --pace wait before the step; part of total.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pace_ms: Option<u64>,
    pub capture_ms: u64,
    pub native_ms: u64,
    pub react_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub presence_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub settle_method: Option<SettleMethod>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub settle_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub send: Option<SendTiming>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preparation_samples: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preparation_resets: Option<u64>,
    pub resolve_ms: u64,
    pub jev_ms: u64,
    pub act_ms: u64,
    pub post_capture_ms: u64,
    pub other_ms: u64,
    pub total: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SendTiming {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub keyboard_guard_ms: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub live_check_ms: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gesture_ms: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runner_ms: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub settle_probes: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LedgerSpeed {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub step_median_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub step_p95_ms: Option<u64>,
    pub walk_ms: u64,
    #[serde(default)]
    pub steps: u64,
    #[serde(default)]
    pub passed: u64,
    #[serde(default)]
    pub failed: u64,
}

// What a passed literal check's screenshot showed of its text; the text read there never leaves the core.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum DrawnText {
    Whole,
    Cut,
    Unread,
    NotRun,
}

// A passed iOS Wait whose element another view may hide, or for which that could not be checked.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum CoverUnproven {
    Suspect,
    Unchecked,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "kebab-case")]
pub enum DrawnCause {
    Platform,
    InstalledApp,
    ReaderMissing,
    ReaderNotReady,
    ReaderUnavailable,
    ScreenshotWithheld,
    NoScale,
    NoCarrier,
    PrivateElement,
    PrivateLiteral,
    NotRead,
    TooManyCarriers,
    NoTextFacts,
    PartlyOffScreen,
    Covered,
    ScreenChanged,
    Budget,
    ReaderTimeout,
    ReaderFailed,
    NotACut,
}

impl DrawnCause {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Platform => "platform",
            Self::InstalledApp => "installed-app",
            Self::ReaderMissing => "reader-missing",
            Self::ReaderNotReady => "reader-not-ready",
            Self::ReaderUnavailable => "reader-unavailable",
            Self::ScreenshotWithheld => "screenshot-withheld",
            Self::NoScale => "no-scale",
            Self::NoCarrier => "no-carrier",
            Self::PrivateElement => "private-element",
            Self::PrivateLiteral => "private-literal",
            Self::NotRead => "not-read",
            Self::TooManyCarriers => "too-many-carriers",
            Self::NoTextFacts => "no-text-facts",
            Self::PartlyOffScreen => "partly-off-screen",
            Self::Covered => "covered",
            Self::ScreenChanged => "screen-changed",
            Self::Budget => "budget",
            Self::ReaderTimeout => "reader-timeout",
            Self::ReaderFailed => "reader-failed",
            Self::NotACut => "not-a-cut",
        }
    }

    // The reader never ran, as opposed to a read that settled nothing. Reads the declaration order:
    // every cause up to PrivateLiteral is a not-run one.
    pub fn not_run(self) -> bool {
        self <= Self::PrivateLiteral
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DrawnTextSummary {
    pub whole: u64,
    pub cut: u64,
    pub unread: u64,
    pub not_run: u64,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub causes: BTreeMap<DrawnCause, u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LedgerFailure {
    pub step: u64,
    pub seen: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub screenshot: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "passive"
    )]
    pub kind: Option<FailureKind>,
    // Target-class failures only; a malformed screen is dropped rather than refusing the ledger.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "passive"
    )]
    pub screen: Option<crate::failure::ScreenNow>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub suggestion: Option<crate::redact::OutputText>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "passive"
    )]
    pub subreason: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "passive"
    )]
    pub cause: Option<StepCause>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "passive"
    )]
    pub app_alert: Option<crate::failure::AppAlertFacts>,
}

// Why a scroll step failed, or that a Hide the keyboard line ended, as the walker typed it; an unknown cause is dropped.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StepCause {
    ScrollDispatchFailed,
    ScrollContextChanged,
    ScrollTargetAbsent,
    ScrollContainerUnreachable,
    KeyboardHide,
}

// Only a plan step's own judgment is a step failure; anything else, or an older core, has no kind.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FailureKind {
    Step,
}

#[derive(Debug, Clone, Copy)]
pub struct Budgets {
    pub walk_seconds: u64,
    pub step_seconds: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Verdict {
    Pass,
    Fail,
    Refused { code: String, message: String },
}

#[derive(Debug, Clone)]
pub struct CoreOutcome {
    pub pid: i32,
    pub ledger: Ledger,
    pub verdict: Verdict,
    pub exit: Option<i32>,
    // Set when the ledger was synthesized: no result line, a contract violation, or a deadline kill.
    pub failure: Option<Failure>,
    // Exit/pipe grace expired; false is not proof that the process group is gone.
    pub group_survived: bool,
    // The child sent its admitted envelope: the bundle, dev overlays and any warm-lane first screen were proven.
    pub admitted: bool,
    pub first_step_start_ms: Option<u64>,
    // The CLI read a result line and no wire contract violation, so it received every runner driver announcement
    // the core wrote before its result.
    pub announcements_complete: bool,
    // The interaction policy the child's result line says it enforced; None when it named none.
    pub interaction: Option<String>,
    // A mocked walk's facts beyond its ledger.
    pub(crate) mock: Option<crate::mock_scenario::walk::WalkFacts>,
}

pub fn spawn_spec(
    node: &Path,
    runtime_dir: &Path,
    worktree: &Path,
    lease: &str,
    android: Option<&AndroidEnv>,
) -> CmdSpec {
    let spec = CmdSpec::new(
        "core-walk",
        &node.to_string_lossy(),
        &[&runtime_dir.join("qa").join("walk.js").to_string_lossy()],
        0,
    )
    .cwd(worktree)
    .env("QAREN_DEVICE_LEASE", lease);
    match android {
        Some(android) => with_android_env(spec, android),
        None => spec,
    }
}

// A core child's adb reaches only the run's server and the borrowed emulator.
fn with_android_env(spec: CmdSpec, android: &AndroidEnv) -> CmdSpec {
    let mut path = std::ffi::OsString::from(&android.platform_tools);
    if let Some(inherited) = std::env::var_os("PATH").filter(|p| !p.is_empty()) {
        path.push(":");
        path.push(inherited);
    }
    spec.env("ANDROID_SERIAL", &android.serial)
        .env(
            "ADB_SERVER_SOCKET",
            &crate::adapters::android::server_socket(android.server_port),
        )
        .env("PATH", &path.to_string_lossy())
}

// The phone runner's signed build, through the core's own entry so the xcodebuild command and its
// signing classification keep one owner. It runs as its own stage under the build deadline: inside
// the session it ran under the start deadline, which a cold signed build can outlast.
pub fn iphone_runner_build_spec(
    node: &Path,
    runtime_dir: &Path,
    team: &str,
    runner_bundle_id: &str,
    timeout_seconds: u64,
) -> CmdSpec {
    CmdSpec::new(
        "iphone-runner-build",
        &node.to_string_lossy(),
        &[
            &iphone_runner_entry(runtime_dir).to_string_lossy(),
            "--team",
            team,
            "--runner-bundle-id",
            runner_bundle_id,
        ],
        timeout_seconds,
    )
}

fn iphone_runner_entry(runtime_dir: &Path) -> PathBuf {
    runtime_dir.join("runners").join("ios-physical-build.js")
}

// The overrides the core resolves its native runner folder from (runtime-paths.ts).
pub const NATIVE_RUNNER_ROOT_ENV: &str = "QAREN_NATIVE_RUNNER_ROOT";
pub const QAREN_ROOT_ENV: &str = "QAREN_ROOT";

// XCTest's leftover log on this Mac, removed by the entry that knows the team's runner folder.
pub fn iphone_runner_log_spec(
    node: &Path,
    phone: &crate::runrecord::IosPhysicalResource,
    runtime_dir: &Path,
) -> CmdSpec {
    // An uninstalled runtime took its runner folder and the log with it.
    let entry = phone
        .runner_runtime
        .as_deref()
        .map(iphone_runner_entry)
        .filter(|entry| entry.is_file())
        .unwrap_or_else(|| iphone_runner_entry(runtime_dir));
    let spec = CmdSpec::new(
        "iphone-runner-log",
        &node.to_string_lossy(),
        &[
            &entry.to_string_lossy(),
            "--remove-results",
            "--team",
            &phone.team,
        ],
        60,
    );
    // A record from before these were kept says nothing about the run's overrides.
    if phone.runner_runtime.is_none() {
        return spec;
    }
    [
        (NATIVE_RUNNER_ROOT_ENV, &phone.native_runner_root),
        (QAREN_ROOT_ENV, &phone.qaren_root),
    ]
    .into_iter()
    .fold(spec, |spec, (name, root)| match root {
        Some(root) => spec.env(name, &root.to_string_lossy()),
        None => spec.env_remove(name),
    })
}

pub fn preflight_spec(node: &Path, runtime_dir: &Path, plan_file: &Path) -> CmdSpec {
    CmdSpec::new(
        "plan-preflight",
        &node.to_string_lossy(),
        &[
            &runtime_dir.join("qa").join("walk.js").to_string_lossy(),
            "--preflight",
            &plan_file.to_string_lossy(),
        ],
        320,
    )
}

#[derive(PartialEq, Eq, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "snake_case")]
enum AdmissionProbeReason {
    InvalidDevice,
    ScanFailed,
    ScanTimeout,
    ScanOutputOversize,
    ScanUnavailable,
    ScanIncomplete,
    ScanStderr,
    ScanOversize,
    ScanCorrupt,
    ScanRowInvalid,
    ScanPidInvalid,
    CandidateBudgetExceeded,
    DeadlineExceeded,
    DriverOnSelectedDevice,
    ObserverUnavailable,
    ObserverFailed,
    ObserverTimeout,
    ObserverStderr,
    ObserverOutputOversize,
    ObserverInvalidJson,
    DriverIdentityUnproven,
    ExecutableIdentityUnproven,
}

#[derive(serde::Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields)]
struct AdmissionProbeEvidence {
    reason: AdmissionProbeReason,
    #[serde(skip_serializing_if = "Option::is_none")]
    pid: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    candidates: Option<u32>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AdmissionSummary {
    probe: String,
    initial_reason: String,
    terminal_reason: String,
    attempts: u8,
    elapsed_ms: u64,
    deadline_exceeded: bool,
}

impl AdmissionSummary {
    pub fn note(&self) -> String {
        serde_json::to_string(self).expect("admission summary is serializable")
    }

    pub(crate) fn from_note(note: &str) -> Option<Self> {
        let summary: Self = serde_json::from_str(note).ok()?;
        let closed_reason = |reason: &str| {
            [
                "not_started",
                "clear",
                "cancelled",
                "unavailable",
                "invalid_evidence",
                "envelope_mismatch",
                "invalid_response",
                "invalid_status",
                "clear_exit_mismatch",
            ]
            .contains(&reason)
                || serde_json::from_value::<AdmissionProbeReason>(json!(reason)).is_ok()
        };
        (summary.probe == "fresh-install-admission"
            && summary.attempts <= ADMISSION_MAX_ATTEMPTS
            && closed_reason(&summary.initial_reason)
            && closed_reason(&summary.terminal_reason))
        .then_some(summary)
    }

    fn refusal(&self, mut failure: Failure) -> Failure {
        failure
            .evidence
            .push(crate::redact::OutputText::from_admission(self));
        failure
    }
}

// One strict admission has this long; no answer is accepted at or after its end.
const ADMISSION_ALLOWANCE_MS: u64 = 30_000;
// The process-scan wait of the scans in one admission: after a read that was stopped for time the next scan gets
// the next wait, and the last wait is kept from then on.
const ADMISSION_SCAN_WAITS_MS: [u64; 4] = [2_000, 4_000, 8_000, 16_000];
const ADMISSION_RETRY_PAUSE_MS: u64 = 500;
// Kept back from the scan command's time for the scan process's own start and exit.
const ADMISSION_SCAN_RESERVE_MS: u64 = 2_000;
// A scan after a timed-out read is dispatched only while its command still has the shortest wait after the reserve,
// and every such scan follows a pause: that bounds the scans of one allowance. The one identity re-probe may come
// on top.
const ADMISSION_MAX_ATTEMPTS: u8 = ((ADMISSION_ALLOWANCE_MS
    - ADMISSION_SCAN_RESERVE_MS
    - ADMISSION_SCAN_WAITS_MS[0])
    / ADMISSION_RETRY_PAUSE_MS
    + 2) as u8;

// None admits an iOS simulator; Some scans the borrowed emulator through the run's adb server.
pub fn fresh_install_admission(
    runner: &mut dyn Runner,
    node: &Path,
    runtime_dir: &Path,
    worktree: &Path,
    device_id: &str,
    android: Option<&AndroidEnv>,
    caller_deadline_ms: Option<u64>,
) -> Result<AdmissionSummary, Failure> {
    let started = runner.monotonic_ms();
    let deadline_ms = caller_deadline_ms
        .unwrap_or(u64::MAX)
        .min(started.saturating_add(ADMISSION_ALLOWANCE_MS));
    let mut summary = AdmissionSummary {
        probe: "fresh-install-admission".into(),
        initial_reason: "not_started".into(),
        terminal_reason: "not_started".into(),
        attempts: 0,
        elapsed_ms: 0,
        deadline_exceeded: false,
    };
    let script = runtime_dir
        .join("qa/fresh-install-preflight.js")
        .to_string_lossy()
        .into_owned();
    let platform = if android.is_some() { "android" } else { "ios" };
    // Android's scan is adb's process table; only the iOS scan needs the native observer.
    let observer = match android {
        Some(_) => None,
        None => Some(
            std::env::current_exe()
                .ok()
                .filter(|path| path.is_absolute())
                .and_then(|path| path.into_os_string().into_string().ok())
                .ok_or_else(|| {
                    summary.terminal_reason = "observer_unavailable".into();
                    summary.refusal(
                        Failure::new(
                            "fresh_install",
                            FailureCode::FreshInstallAdmissionUnknown,
                            "native process observer is unavailable",
                            "ensure the qaren executable is available and re-run",
                        )
                        .with_recovery(crate::failure::RecoveryReason::IdentityUnavailable),
                    )
                })?,
        ),
    };
    let mut args = vec![
        script.as_str(),
        "--platform",
        platform,
        "--device",
        device_id,
    ];
    if let Some(observer) = &observer {
        args.extend(["--process-observer", observer.as_str()]);
    }
    // A scan with the scanner's own 2-second wait is the same command as before; only a longer wait is told.
    let spec_for = |wait_ms: u64| {
        let wait = wait_ms.to_string();
        let mut args = args.clone();
        if wait_ms != ADMISSION_SCAN_WAITS_MS[0] {
            args.extend(["--scan-timeout-ms", wait.as_str()]);
        }
        let spec = CmdSpec::new(
            "fresh-install-admission",
            &node.to_string_lossy(),
            &args,
            30,
        )
        .cwd(worktree);
        match android {
            Some(android) => with_android_env(spec, android),
            None => spec,
        }
    };
    // The process-scan wait of each scan dispatched; the step of ADMISSION_SCAN_WAITS_MS in force; whether the one
    // identity re-probe is used; whether the coming scan follows a read that was stopped for time.
    let mut waits: Vec<u64> = Vec::new();
    let mut step = 0;
    let mut identity_reprobed = false;
    let mut after_timeout = false;
    // The last answer. It stands when no further scan is dispatched.
    let mut last: Option<CmdOutput> = None;
    loop {
        let now = runner.monotonic_ms();
        summary.elapsed_ms = now.saturating_sub(started);
        summary.deadline_exceeded = now >= deadline_ms;
        if let Some(reason) = runner.cancellation() {
            summary.terminal_reason = "cancelled".into();
            return Err(summary.refusal(
                Failure::cancelled("fresh_install", &reason)
                    .with_recovery(crate::failure::RecoveryReason::RunCancelled),
            ));
        }
        // This one clock reading decides the command's time and the wait it is told: the whole seconds the
        // deadline leaves, at most the command's own 30, and for the wait the reserve less.
        let command_seconds = (deadline_ms.saturating_sub(now) / 1000).min(30);
        let room = (command_seconds * 1000).saturating_sub(ADMISSION_SCAN_RESERVE_MS);
        // A scan after a timed-out read needs room for the shortest wait. The first scan and the identity re-probe
        // are dispatched whenever the deadline has not passed, as before.
        let dispatched = !summary.deadline_exceeded
            && (!after_timeout || room >= ADMISSION_SCAN_WAITS_MS[0]);
        let output = if dispatched {
            let wait = if waits.is_empty() {
                ADMISSION_SCAN_WAITS_MS[0]
            } else {
                ADMISSION_SCAN_WAITS_MS[step]
                    .min(room)
                    .max(ADMISSION_SCAN_WAITS_MS[0])
            };
            let mut spec = spec_for(wait);
            spec.timeout_seconds = command_seconds;
            waits.push(wait);
            summary.attempts += 1;
            let output = runner.run(&spec);
            last = Some(output.clone());
            output
        } else {
            // No further scan: the last answer stands, with the clock as it is now.
            last.clone().unwrap_or_default()
        };
        let observed = last.is_some();
        let now = runner.monotonic_ms();
        summary.elapsed_ms = now.saturating_sub(started);
        summary.deadline_exceeded = now >= deadline_ms;
        if let Some(reason) = runner.cancellation() {
            summary.terminal_reason = "cancelled".into();
            return Err(summary.refusal(
                Failure::cancelled("fresh_install", &reason)
                    .with_recovery(crate::failure::RecoveryReason::RunCancelled),
            ));
        }
        let value = serde_json::from_str::<Value>(&output.stdout).ok();
        let matched = value.as_ref().filter(|v| {
            v.get("v").and_then(Value::as_u64) == Some(1)
                && v.get("platform").and_then(Value::as_str) == Some(platform)
                && v.get("deviceId").and_then(Value::as_str) == Some(device_id)
        });
        let status = matched
            .and_then(|v| v.get("status"))
            .and_then(Value::as_str);
        let validated = matched
            .and_then(|v| v.get("evidence"))
            .and_then(|v| serde_json::from_value::<AdmissionProbeEvidence>(v.clone()).ok())
            .filter(|e| e.pid != Some(0) && e.candidates.is_none_or(|n| n <= 1_048_576));
        let evidence = match matched.and_then(|v| v.get("evidence")) {
            _ if !observed => "not_run".into(),
            Some(_) => validated
                .as_ref()
                .and_then(|e| serde_json::to_string(e).ok())
                .unwrap_or_else(|| "invalid_evidence".into()),
            None if matched.is_some() => "unavailable".into(),
            None if value.is_some() => "envelope_mismatch".into(),
            None => "invalid_response".into(),
        };
        let clear = output.ok() && status == Some("clear") && !summary.deadline_exceeded;
        summary.terminal_reason = if summary.deadline_exceeded {
            "deadline_exceeded".into()
        } else if clear {
            "clear".into()
        } else if output.timed_out {
            "scan_timeout".into()
        } else if matched.is_some() && !matches!(status, Some("clear" | "unknown" | "busy")) {
            "invalid_status".into()
        } else if status == Some("clear") {
            "clear_exit_mismatch".into()
        } else {
            validated
                .as_ref()
                .map(|e| {
                    serde_json::to_value(&e.reason)
                        .unwrap()
                        .as_str()
                        .unwrap()
                        .to_string()
                })
                .unwrap_or_else(|| evidence.clone())
        };
        if summary.initial_reason == "not_started" && summary.attempts > 0 {
            summary.initial_reason = summary.terminal_reason.clone();
        }
        if clear {
            return Ok(summary);
        }
        let typed_unknown = !summary.deadline_exceeded
            && !output.timed_out
            && output.exit_code == Some(4)
            && status == Some("unknown");
        // Time ran out inside the scan, in exactly the shape the platform's scanner reports it. The members are read
        // from the answer itself: a null or an extra member is not that shape. A busy answer is never one of these.
        let sent = matched
            .and_then(|v| v.get("evidence"))
            .and_then(Value::as_object)
            // The scanner writes an object whose reason is a string; other forms the decoder accepts are not it.
            .filter(|evidence| evidence.get("reason").is_some_and(Value::is_string));
        let only = |allowed: &[&str]| {
            sent.is_some_and(|evidence| evidence.keys().all(|member| allowed.contains(&member.as_str())))
        };
        let timed_out_read = validated.as_ref().filter(|_| typed_unknown).and_then(|e| {
            match e.reason {
                AdmissionProbeReason::ScanTimeout if only(&["reason"]) => {
                    Some("the process-table read timed out before admission could prove the device clear")
                }
                AdmissionProbeReason::ObserverTimeout
                    if android.is_none() && e.pid.is_some() && only(&["reason", "pid"]) =>
                {
                    Some("the time available to establish process identity ran out before admission could prove the device clear")
                }
                AdmissionProbeReason::DeadlineExceeded
                    if android.is_none()
                        && only(&["reason", "pid"])
                        && (e.pid.is_some() || only(&["reason"])) =>
                {
                    Some("the scan exhausted its 20-second time budget before admission could prove the device clear")
                }
                _ => None,
            }
        });
        let identity_retry = dispatched
            && android.is_none()
            && !identity_reprobed
            && typed_unknown
            && validated.as_ref().is_some_and(|e| {
                e.reason == AdmissionProbeReason::ExecutableIdentityUnproven && e.pid.is_some()
            });
        // Only an answer of the scan just dispatched is acted on; an answer that stands is refused below.
        if identity_retry || (dispatched && timed_out_read.is_some()) {
            if let Some(reason) = runner.cancellation() {
                summary.terminal_reason = "cancelled".into();
                return Err(summary.refusal(
                    Failure::cancelled("fresh_install", &reason)
                        .with_recovery(crate::failure::RecoveryReason::RunCancelled),
                ));
            }
            if identity_retry {
                identity_reprobed = true;
                after_timeout = false;
            } else {
                // The next scan waits longer; whether one still fits is decided at its dispatch, after the pause.
                step = (step + 1).min(ADMISSION_SCAN_WAITS_MS.len() - 1);
                after_timeout = true;
            }
            let remaining = deadline_ms.saturating_sub(runner.monotonic_ms());
            runner.sleep(Duration::from_millis(
                ADMISSION_RETRY_PAUSE_MS.min(remaining),
            ));
            continue;
        }
        let busy = !summary.deadline_exceeded
            && !output.timed_out
            && output.exit_code == Some(4)
            && status == Some("busy");
        let probe_status = match status {
            _ if !observed => "not_run",
            Some("clear") => "clear",
            Some("busy") => "busy",
            Some("unknown") => "unknown",
            _ => "invalid",
        };
        // Out of time, not a finding: the allowance, the scan command or one of its reads ran out.
        let timed = if summary.deadline_exceeded {
            Some("admission allowance expired")
        } else if busy {
            None
        } else if output.timed_out {
            Some("the admission scan command did not answer within its time")
        } else {
            timed_out_read
        };
        let measured = if timed.is_some() {
            let waits = match waits.len() {
                0 => "none".to_string(),
                _ => waits.iter().map(u64::to_string).collect::<Vec<_>>().join(","),
            };
            // The load is a measurement beside the timeout, in the words other refusals use; it names no cause.
            let load = match host_load_1m() {
                Some(load) => format!("host 1-minute load {load:.1}"),
                None => "host load unavailable".to_string(),
            };
            format!("; attempts={}; scan_timeouts_ms={waits}; {load}", summary.attempts)
        } else {
            String::new()
        };
        let detail = format!(
            "{}; probe_status={probe_status}; probe_evidence={evidence}; exit_code={:?}; timed_out={}; deadline_exceeded={}{measured}",
            if busy { "a foreign automation flow is active on the selected device" }
            else { timed.unwrap_or("strict foreign-flow admission did not prove the selected device clear") },
            output.exit_code, output.timed_out, summary.deadline_exceeded,
        );
        let foreign = (android.is_some() && busy)
            || (!summary.deadline_exceeded
                && !output.timed_out
                && output.exit_code == Some(4)
                && validated.as_ref().is_some_and(|e| {
                    e.pid.is_some()
                        && matches!(
                            (status, &e.reason),
                            (Some("busy"), AdmissionProbeReason::DriverOnSelectedDevice)
                                | (
                                    Some("unknown"),
                                    AdmissionProbeReason::DriverIdentityUnproven
                                        | AdmissionProbeReason::ExecutableIdentityUnproven
                                )
                        )
                }));
        let (recovery, next_action) = if foreign {
            (
                crate::failure::RecoveryReason::ForeignAdmissionUnresolved,
                "wait for the foreign process owner to finish, then re-run the check; do not signal or adopt the process",
            )
        } else {
            (
                crate::failure::RecoveryReason::IdentityUnavailable,
                "run qaren doctor; restore process observation and the qaren runtime, resolve the reported probe or deadline failure, then re-run the check; do not signal or adopt unproven processes",
            )
        };
        return Err(summary.refusal(
            Failure::new(
                "fresh_install",
                if busy {
                    FailureCode::DeviceBusy
                } else {
                    FailureCode::FreshInstallAdmissionUnknown
                },
                detail,
                next_action,
            )
            .with_recovery(recovery),
        ));
    }
}

// The tool classes the driver check may name: fixed words, never a process name, path or argument.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ForeignDriverClass {
    MaestroIosRunner,
    Webdriveragent,
    XctestRunner,
    XcodebuildTest,
    MaestroCli,
    XcodebuildBuild,
    MaestroAndroid,
    Uiautomator,
}

impl ForeignDriverClass {
    fn words(self) -> &'static str {
        match self {
            Self::MaestroIosRunner => "a Maestro iOS UI-test runner",
            Self::Webdriveragent => "a WebDriverAgent runner",
            Self::XctestRunner => "an XCTest UI-test runner",
            Self::XcodebuildTest => "an xcodebuild test session",
            Self::MaestroCli => "a Maestro command-line session",
            Self::XcodebuildBuild => "an xcodebuild build",
            Self::MaestroAndroid => "a Maestro driver app",
            Self::Uiautomator => "a UIAutomator process",
        }
    }

    pub fn word(self) -> String {
        serde_json::to_value(self)
            .ok()
            .and_then(|word| word.as_str().map(str::to_string))
            .unwrap_or_default()
    }

    fn android(self) -> bool {
        matches!(self, Self::MaestroAndroid | Self::Uiautomator)
    }

    // An app inside the simulator: the only kind of driver QaReN may stop (AI-468).
    pub fn runner_app(self) -> bool {
        matches!(self, Self::MaestroIosRunner | Self::Webdriveragent | Self::XctestRunner)
    }

    // A host process whose kernel arguments target the simulator; QaReN never stops one.
    fn host_session(self) -> bool {
        matches!(self, Self::XcodebuildTest | Self::MaestroCli)
    }
}

// The kernel start time of a host process, as the observer reports it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DriverBirth {
    pub seconds: u64,
    pub micros: u32,
}

// A host session (a test or Maestro command) whose kernel arguments target the selected simulator.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct HostSession {
    pub class: ForeignDriverClass,
    pub pid: u32,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct HostSessionWire {
    pid: u32,
    driver: ForeignDriverClass,
}

// A UI driver the check before dependencies proved on the selected device. `pid` is its host process id; an
// Android driver is a process of the device and has none. A runner app inside the simulator also carries its
// kernel birth and the first host session that targets the same simulator, when the scan proved one.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ForeignDriver {
    pub class: ForeignDriverClass,
    pub pid: Option<u32>,
    pub birth: Option<DriverBirth>,
    pub host: Option<HostSession>,
}

// What one scan of the check before dependencies established.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DriverObservation {
    // The scan was complete and found no UI driver.
    Clear,
    // The scan was complete and found only a build that names the simulator.
    BuildOnly,
    Driver(ForeignDriver),
    // Nothing was established; the word says why.
    Unproven(String),
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct DriverCheckEvidence {
    reason: AdmissionProbeReason,
    pid: Option<u32>,
    candidates: Option<u32>,
    driver: Option<ForeignDriverClass>,
    birth: Option<DriverBirth>,
    host: Option<HostSessionWire>,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct DriverCheckAnswer {
    v: u8,
    platform: String,
    device_id: String,
    check: String,
    status: String,
    evidence: Option<Value>,
}

impl DriverObservation {
    // Only an answer of this check, for this device, whose members agree with each other is read; anything else
    // establishes nothing.
    fn read(output: &CmdOutput, android: bool, device_id: &str) -> Self {
        let unproven = |word: &str| Self::Unproven(word.to_string());
        if output.timed_out {
            return unproven("scan_timeout");
        }
        // The scanner writes no null member, in the envelope or in its evidence.
        let Some(answer) = serde_json::from_str::<Value>(&output.stdout)
            .ok()
            .filter(|sent| sent.as_object().is_some_and(|o| o.values().all(|v| !v.is_null())))
            .and_then(|sent| serde_json::from_value::<DriverCheckAnswer>(sent).ok())
        else {
            return unproven("invalid_response");
        };
        if answer.v != 1
            || answer.platform != if android { "android" } else { "ios" }
            || answer.device_id != device_id
            || answer.check != "driver"
        {
            return unproven("envelope_mismatch");
        }
        let evidence = match &answer.evidence {
            None => None,
            Some(sent) if sent.as_object().is_some_and(|o| o.values().all(|v| !v.is_null())) => {
                match serde_json::from_value::<DriverCheckEvidence>(sent.clone()) {
                    Ok(evidence) => Some(evidence),
                    Err(_) => return unproven("invalid_evidence"),
                }
            }
            Some(_) => return unproven("invalid_evidence"),
        };
        match (output.exit_code, answer.status.as_str(), evidence) {
            (Some(0), "clear", None) => Self::Clear,
            (Some(4), "busy", Some(e)) => match (e.reason, e.driver, e.pid, e.candidates) {
                (AdmissionProbeReason::DriverOnSelectedDevice, Some(class), None, None)
                    if android && class.android() && e.birth.is_none() && e.host.is_none() =>
                {
                    Self::Driver(ForeignDriver { class, pid: None, birth: None, host: None })
                }
                (AdmissionProbeReason::DriverOnSelectedDevice, Some(class), Some(pid), None)
                    if !android && !class.android() && pid != 0 =>
                {
                    // Only a runner app inside the simulator carries a birth and a host session; the session
                    // is another process than the runner.
                    let birth_ok = e.birth.is_none_or(|b| {
                        class.runner_app() && b.seconds > 0 && b.micros < 1_000_000
                    });
                    let host = match &e.host {
                        None => None,
                        Some(h)
                            if class.runner_app()
                                && h.driver.host_session()
                                && h.pid != 0
                                && h.pid != pid =>
                        {
                            Some(HostSession { class: h.driver, pid: h.pid })
                        }
                        Some(_) => return unproven("invalid_evidence"),
                    };
                    if !birth_ok {
                        unproven("invalid_evidence")
                    } else if class == ForeignDriverClass::XcodebuildBuild {
                        Self::BuildOnly
                    } else {
                        Self::Driver(ForeignDriver { class, pid: Some(pid), birth: e.birth, host })
                    }
                }
                _ => unproven("invalid_evidence"),
            },
            (Some(4), "unknown", None) => unproven("unavailable"),
            (Some(4), "unknown", Some(e))
                if e.driver.is_none()
                    && e.birth.is_none()
                    && e.host.is_none()
                    && e.reason != AdmissionProbeReason::DriverOnSelectedDevice =>
            {
                Self::Unproven(
                    serde_json::to_value(&e.reason)
                        .ok()
                        .and_then(|word| word.as_str().map(str::to_string))
                        .unwrap_or_default(),
                )
            }
            _ => unproven("invalid_response"),
        }
    }

    fn word(&self) -> &str {
        match self {
            Self::Clear => "clear",
            Self::BuildOnly => "build_only",
            Self::Driver(_) => "driver",
            Self::Unproven(word) => word,
        }
    }
}

// No answer of the check before dependencies is read after this long; stopping a scan that does not answer can
// take a few seconds more. From the first scan that finds a driver, at most DRIVER_PREFLIGHT_ANSWERS answers are
// read, DRIVER_PREFLIGHT_PAUSE_MS apart.
const DRIVER_PREFLIGHT_ALLOWANCE_MS: u64 = 12_000;
const DRIVER_PREFLIGHT_ANSWERS: u8 = 3;
const DRIVER_PREFLIGHT_PAUSE_MS: u64 = 2_000;

// What one driver check established: how many scans it made, how long it took, the last scan's word, and
// whether a UI driver stayed on the device.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DriverCheck {
    pub scans: u8,
    pub elapsed_ms: u64,
    pub last_answer: String,
    pub verdict: DriverVerdict,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DriverVerdict {
    // The run may go on: clear, clear_after_recheck, build_only or unproven.
    Continue(&'static str),
    // A UI driver was proven and no later complete scan proved it gone; the latest one found.
    Persisting {
        driver: ForeignDriver,
        driver_scans: u8,
    },
}

// The two receipt notes of a driver check that let the run go on, under `key` and `<key>_detail`.
pub fn driver_check_notes(
    key: &str,
    result: &str,
    scans: impl std::fmt::Display,
    elapsed_ms: u64,
    last_answer: &str,
) -> Vec<(String, String)> {
    vec![
        (key.to_string(), result.to_string()),
        (
            format!("{key}_detail"),
            format!("scans={scans}; elapsed_ms={elapsed_ms}; last_answer={last_answer}"),
        ),
    ]
}

// The refusal for a UI driver that stayed on the device. `when` says at which point of the run it was found;
// `suffix` adds the reclaim's own fields, and `next_action` replaces the default advice once QaReN has acted.
#[allow(clippy::too_many_arguments)]
pub fn driver_refusal(
    phase: &str,
    when: &str,
    driver: &ForeignDriver,
    scans: impl std::fmt::Display,
    driver_scans: impl std::fmt::Display,
    last_answer: &str,
    observed_ms: u64,
    suffix: &str,
    next_action: Option<&str>,
) -> Failure {
    let host = driver
        .pid
        .map(|pid| format!(" (host process {pid})"))
        .unwrap_or_default();
    let pid = driver
        .pid
        .map(|pid| format!("; driver_pid={pid}"))
        .unwrap_or_default();
    let mut failure = Failure::new(
        phase,
        FailureCode::DeviceBusy,
        format!(
            "{}{host} was found on the selected device {when} and no later scan proved it gone; driver={}{pid}; scans={scans}; driver_scans={driver_scans}; last_answer={last_answer}; observed_ms={observed_ms}{suffix}",
            driver.class.words(),
            driver.class.word(),
        ),
        next_action.unwrap_or(DRIVER_WAIT_ADVICE),
    )
    .with_recovery(crate::failure::RecoveryReason::ForeignAdmissionUnresolved);
    failure.subreason = Some("foreign-driver".to_string());
    failure
}

pub const DRIVER_WAIT_ADVICE: &str = "wait for the other automation session on this device to finish, then run the same command again; QaReN did not stop it and did not restart the device";

// The check before dependencies, for a run that holds the device lease and makes no strict admission of its own.
// A UI driver proven on the device, and not proven gone by a later complete scan, refuses; every other outcome
// lets the run go on, and the walk's own check at attach still applies. Returns the receipt notes.
pub fn foreign_driver_preflight(
    runner: &mut dyn Runner,
    node: &Path,
    runtime_dir: &Path,
    worktree: &Path,
    device_id: &str,
    android: Option<&AndroidEnv>,
) -> Result<Vec<(String, String)>, Failure> {
    let check = observe_foreign_driver(
        runner,
        "driver-preflight",
        "preflight",
        node,
        runtime_dir,
        worktree,
        device_id,
        android,
    )?;
    match check.verdict {
        DriverVerdict::Continue(result) => Ok(driver_check_notes(
            "driver_preflight",
            result,
            check.scans,
            check.elapsed_ms,
            &check.last_answer,
        )),
        DriverVerdict::Persisting {
            driver,
            driver_scans,
        } => Err(driver_refusal(
            "preflight",
            "before dependencies",
            &driver,
            check.scans,
            driver_scans,
            &check.last_answer,
            check.elapsed_ms,
            "",
            None,
        )),
    }
}

// One driver check: scans labelled `label` until a complete scan finds no UI driver, an answer proves nothing
// before a driver is found, or a found driver stays for DRIVER_PREFLIGHT_ANSWERS answers. A signal ends it as a
// cancelled `phase`.
#[allow(clippy::too_many_arguments)]
pub fn observe_foreign_driver(
    runner: &mut dyn Runner,
    label: &str,
    phase: &str,
    node: &Path,
    runtime_dir: &Path,
    worktree: &Path,
    device_id: &str,
    android: Option<&AndroidEnv>,
) -> Result<DriverCheck, Failure> {
    let started = runner.monotonic_ms();
    let deadline_ms = started.saturating_add(DRIVER_PREFLIGHT_ALLOWANCE_MS);
    let script = runtime_dir
        .join("qa/fresh-install-preflight.js")
        .to_string_lossy()
        .into_owned();
    // Only the iOS scan needs the native observer; without one it can prove no driver.
    let observer = match android {
        Some(_) => None,
        None => std::env::current_exe()
            .ok()
            .filter(|path| path.is_absolute())
            .and_then(|path| path.into_os_string().into_string().ok()),
    };
    let mut args = vec![
        script.as_str(),
        "--platform",
        if android.is_some() { "android" } else { "ios" },
        "--device",
        device_id,
        "--check",
        "driver",
    ];
    if let Some(observer) = &observer {
        args.extend(["--process-observer", observer.as_str()]);
    }
    let mut scans = 0u8;
    // The driver last found, how many scans found one, and the answers read from the first of them on.
    let mut seen: Option<ForeignDriver> = None;
    let mut driver_scans = 0u8;
    let mut answers = 0u8;
    loop {
        if let Some(reason) = runner.cancellation() {
            return Err(Failure::cancelled(phase, &reason));
        }
        let now = runner.monotonic_ms();
        let command_seconds = deadline_ms.saturating_sub(now) / 1000;
        let observation = if command_seconds == 0 {
            DriverObservation::Unproven("deadline_exceeded".into())
        } else {
            let spec = CmdSpec::new(label, &node.to_string_lossy(), &args, command_seconds.min(10))
                .cwd(worktree);
            let spec = match android {
                Some(android) => with_android_env(spec, android),
                None => spec,
            };
            scans += 1;
            let output = runner.run(&spec);
            if runner.monotonic_ms() >= deadline_ms {
                DriverObservation::Unproven("deadline_exceeded".into())
            } else {
                DriverObservation::read(&output, android.is_some(), device_id)
            }
        };
        if let Some(reason) = runner.cancellation() {
            return Err(Failure::cancelled(phase, &reason));
        }
        let now = runner.monotonic_ms();
        let done = |verdict: DriverVerdict| DriverCheck {
            scans,
            elapsed_ms: now.saturating_sub(started),
            last_answer: observation.word().to_string(),
            verdict,
        };
        match &observation {
            // A complete scan without a UI driver also proves an earlier one gone.
            DriverObservation::Clear | DriverObservation::BuildOnly => {
                return Ok(done(DriverVerdict::Continue(match (&seen, &observation) {
                    (Some(_), _) => "clear_after_recheck",
                    (None, DriverObservation::BuildOnly) => "build_only",
                    (None, _) => "clear",
                })));
            }
            DriverObservation::Driver(driver) => {
                seen = Some(*driver);
                driver_scans += 1;
            }
            DriverObservation::Unproven(_) if seen.is_none() => {
                return Ok(done(DriverVerdict::Continue("unproven")))
            }
            DriverObservation::Unproven(_) => {}
        }
        answers += 1;
        // After the pause a scan needs at least a second of its own; with less left there is no next scan.
        if answers >= DRIVER_PREFLIGHT_ANSWERS
            || now.saturating_add(DRIVER_PREFLIGHT_PAUSE_MS + 1_000) > deadline_ms
        {
            return Ok(done(DriverVerdict::Persisting {
                driver: seen.expect("a scan found a driver"),
                driver_scans,
            }));
        }
        runner.sleep(Duration::from_millis(DRIVER_PREFLIGHT_PAUSE_MS));
    }
}

enum Msg {
    Line(String),
    Oversize,
    // A mocked walk's line that is not whole UTF-8 text.
    Garbled,
    Eof,
}

const PACED_DEADLINE_NEXT_ACTION: &str = "the --pace waits count toward the whole-walk limit: raise QAREN_WALK_SECONDS (1200 by default), lower --pace or split the plan, then re-run";

pub struct CoreChild {
    pub pid: i32,
    run_id: String,
    child: crate::exec::PipedChild,
    rx: mpsc::Receiver<Msg>,
    diagnostics: diagnostics::Sink,
    cues: BTreeMap<u64, PersonCue>,
    faults: BTreeMap<u64, RequestFaultRule>,
    build_completion: Option<crate::native_build_slot::GradleCompletion>,
    watchdog: Option<recovery::Watchdog>,
    mock: Option<crate::mock_scenario::walk::Walk>,
    paced: bool,
}

impl CoreChild {
    pub(crate) fn watch_build_slot(&mut self, record: &crate::runrecord::RunRecord) {
        self.build_completion = crate::native_build_slot::GradleCompletion::for_run(record);
    }
}

// The caller could not persist the pid, so nothing else will ever find this child: kill its group now.
pub fn abort(mut core: CoreChild) {
    core.child.handle.kill_group();
}

// What a person is asked to do while a plan line waits for them.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersonCue {
    pub words: String,
    pub limit_ms: u64,
}

// Read from the prepared plan, so the cue's words never cross the child's wire. The child's parser already
// masked the values the plan types.
fn person_cues(prepared: &Value) -> BTreeMap<u64, PersonCue> {
    prepared["blocks"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|block| block["items"].as_array())
        .flatten()
        .filter_map(|item| {
            Some((
                item["line"].as_u64()?,
                PersonCue {
                    words: crate::report::term_safe(&redact_secrets(item["person"].as_str()?)),
                    limit_ms: item["timeoutMs"].as_u64()?,
                },
            ))
        })
        .collect()
}

// Spawns the child and writes the request; the caller persists the pid, then waits.
pub fn spawn(
    runner: &mut dyn Runner,
    spec: &CmdSpec,
    stderr_log: &Path,
    request: &CoreRequest,
) -> Result<CoreChild, Failure> {
    spawn_private(runner, spec, stderr_log, request, None, None, None)
}

pub fn spawn_private(
    runner: &mut dyn Runner,
    spec: &CmdSpec,
    stderr_log: &Path,
    request: &CoreRequest,
    inputs: Option<&crate::redact::ResolvedInputs<'_>>,
    login_snapshot: Option<&Value>,
    request_fixtures: Option<&crate::request_fixtures::Fixtures>,
) -> Result<CoreChild, Failure> {
    crate::cancel::ensure_running(runner, "core")?;
    let mut core_spec = spec.clone();
    core_spec.core_log = true;
    core_spec.withhold_log |= request.mock_scenario.is_some();
    let watchdog = recovery::Watchdog::prepare(runner, &mut core_spec, &request.run_dir);
    let mut child = runner.spawn_piped(&core_spec, stderr_log).map_err(|e| {
        Failure::new(
            "core",
            FailureCode::CoreSpawnFailed,
            format!("cannot spawn {}: {e}", spec.rendered()),
            "check the node path and the qaren runtime directory, then re-run",
        )
    })?;
    if let Err(failure) = crate::cancel::ensure_running(runner, "core") {
        child.handle.kill_group();
        return Err(failure);
    }
    let written = (|| {
        if let Some(inputs) = inputs {
            let mut public = serde_json::to_value(request)
                .map_err(|_| std::io::Error::other("private request failed"))?;
            if let Some(snapshot) = login_snapshot {
                public["loginSnapshot"] = snapshot.clone();
            }
            if let Some(fixtures) = request_fixtures {
                public["requestFixtures"] = serde_json::json!(fixtures);
            }
            inputs.write_private(&mut child.stdin, &public, Some(&request.run_id))?;
        } else {
            let envelope = json!({ "v": WIRE_VERSION, "runId": request.run_id, "seq": 1, "type": "request", "payload": request });
            child.stdin.write_all(format!("{envelope}\n").as_bytes())?;
        }
        child.stdin.flush()
    })();
    if let Err(e) = written {
        child.handle.kill_group();
        return Err(Failure::new(
            "core",
            FailureCode::CoreSpawnFailed,
            format!("cannot write the request to the core child: {e}"),
            "inspect the core log, then re-run",
        ));
    }
    // Bounded: a flooding child blocks on the pipe instead of growing our memory.
    let (tx, rx) = mpsc::sync_channel::<Msg>(INBOX_DEPTH);
    let mut stdout = std::mem::replace(&mut child.stdout, Box::new(std::io::empty()));
    let input_scope = crate::redact::capture_input_scope();
    let strict = request.mock_scenario.is_some();
    std::thread::spawn(move || {
        let mut read = || {
            let mut line = Vec::new();
            loop {
                line.clear();
                let mut limited = std::io::Read::take(&mut *stdout, MAX_LINE_BYTES as u64 + 1);
                match limited.read_until(b'\n', &mut line) {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {
                        let msg = if line.len() > MAX_LINE_BYTES {
                            Msg::Oversize
                        } else if strict && !whole_text(&line) {
                            Msg::Garbled
                        } else {
                            Msg::Line(String::from_utf8_lossy(&line).trim_end().to_string())
                        };
                        let stop = matches!(msg, Msg::Oversize);
                        if tx.send(msg).is_err() || stop {
                            break;
                        }
                    }
                }
            }
            let _ = tx.send(Msg::Eof);
        };
        if let Some(scope) = input_scope {
            crate::redact::with_input_scope(scope, read);
        } else {
            read();
        }
    });
    Ok(CoreChild {
        watchdog,
        build_completion: None,
        pid: child.pid,
        run_id: request.run_id.clone(),
        child,
        rx,
        diagnostics: diagnostics::Sink::new_for_run(stderr_log, request.mock_scenario.is_some()),
        cues: person_cues(&request.prepared),
        faults: planned_faults(&request.prepared),
        mock: crate::mock_scenario::walk::Walk::new(request),
        paced: request.pace_ms.is_some(),
    })
}

fn whole_text(line: &[u8]) -> bool {
    line.ends_with(b"\n") && std::str::from_utf8(line).is_ok()
}

const MOCK_WIRE_BROKEN: &str = "a mocked walk broke its wire's rules";

struct Inbox {
    run_id: String,
    last_seq: u64,
    rows: Vec<Row>,
    starts: usize,
    first_step_start_ms: Option<u64>,
    admitted: bool,
    drivers: Vec<i32>,
    announced: usize,
    result: Option<Value>,
    violation: Option<String>,
    diagnostics: diagnostics::Sink,
    cues: BTreeMap<u64, PersonCue>,
    faults: BTreeMap<u64, RequestFaultRule>,
    cued: BTreeSet<u64>,
    mock: Option<crate::mock_scenario::walk::Walk>,
}

const MAX_RUNNER_DRIVERS: usize = 8;

impl Inbox {
    fn accept(&mut self, line: &str) -> bool {
        if self.result.is_some() {
            self.violation = Some(format!("output after the result line: {}", excerpt(line)));
            return false;
        }
        let Ok(mut value) = serde_json::from_str::<Value>(line) else {
            self.violation = Some(format!("non-JSON line on the wire: {}", excerpt(line)));
            return false;
        };
        let v = value.get("v").and_then(Value::as_u64);
        let run_id = value.get("runId").and_then(Value::as_str);
        let seq = value.get("seq").and_then(Value::as_u64);
        let kind = value.get("type").and_then(Value::as_str).map(String::from);
        let kind = kind.as_deref();
        if v != Some(WIRE_VERSION) || run_id != Some(self.run_id.as_str()) {
            self.violation = Some(format!(
                "envelope for another run or wire version: {}",
                excerpt(line)
            ));
            return false;
        }
        match seq {
            Some(seq) if seq > self.last_seq => self.last_seq = seq,
            _ => {
                self.violation = Some(format!("envelope seq is not increasing: {}", excerpt(line)));
                return false;
            }
        }
        if let Some(mock) = &mut self.mock {
            // After one broken rule nothing more is believed, but a runner it started must still be stopped.
            if self.violation.is_some() && kind != Some("resource") {
                return false;
            }
            if !mock.accepts(kind.unwrap_or(""), &mut value) {
                self.violation = Some(MOCK_WIRE_BROKEN.to_string());
                return false;
            }
        }
        match (kind, value.get("payload")) {
            (Some("diagnostic"), Some(payload)) => {
                self.diagnostics.accept(payload);
                false
            }
            (Some("admitted"), Some(payload))
                if !self.admitted && payload.as_object().is_some_and(|p| p.is_empty()) =>
            {
                self.admitted = true;
                crate::events::admitted();
                true
            }
            (Some("resource"), Some(payload))
                if payload.get("kind").and_then(Value::as_str) == Some("runner_driver")
                    && payload.as_object().is_some_and(|p| p.len() == 2) =>
            {
                let pid = payload
                    .get("pid")
                    .and_then(Value::as_i64)
                    .and_then(|pid| i32::try_from(pid).ok())
                    .filter(|pid| *pid > 1);
                match pid {
                    Some(pid) if self.announced < MAX_RUNNER_DRIVERS => {
                        self.announced += 1;
                        self.drivers.push(pid);
                        true
                    }
                    Some(_) => {
                        self.violation =
                            Some(format!("more than {MAX_RUNNER_DRIVERS} runner drivers"));
                        false
                    }
                    None => {
                        self.violation =
                            Some(format!("runner driver pid is invalid: {}", excerpt(line)));
                        false
                    }
                }
            }
            // Starts bound publication but neither reset the deadline nor become ledger rows.
            (Some("start"), Some(payload)) => {
                if self.starts >= MAX_ROWS {
                    self.violation = Some(format!("more than {MAX_ROWS} step starts"));
                    return false;
                }
                match serde_json::from_value::<StepStart>(payload.clone()) {
                    Ok(start)
                        if start.operation_id > 0
                            && start.line > 0
                            && matches!(start.kind.as_str(), "step" | "check") =>
                    {
                        self.starts += 1;
                        self.first_step_start_ms.get_or_insert(start.t);
                        let cue = self.cues.get(&start.line);
                        crate::events::step(&start, cue);
                        // A step that starts again after a recovery keeps its operation: the person
                        // was already asked, and the limit they were told still runs.
                        if let Some(cue) = cue.filter(|_| self.cued.insert(start.operation_id)) {
                            crate::progress::cue(start.line, cue);
                        }
                        false
                    }
                    _ => {
                        self.violation = Some(format!(
                            "start payload is not a step start: {}",
                            excerpt(line)
                        ));
                        false
                    }
                }
            }
            (Some("row"), Some(payload)) => {
                if self.rows.len() >= MAX_ROWS {
                    self.violation = Some(format!("more than {MAX_ROWS} rows"));
                    return false;
                }
                match serde_json::from_value::<Row>(payload.clone()) {
                    Ok(row)
                        if row.request_fault.as_ref().is_some_and(|rule| {
                            !rule.valid()
                                || rule.matched.is_some()
                                || rule.line != row.line
                                || !rule.agrees(&self.faults)
                        }) =>
                    {
                        self.violation = Some(format!(
                            "the request fault row at line {} does not match its plan line",
                            row.line
                        ));
                        false
                    }
                    Ok(mut row) => {
                        row.redact_evidence();
                        crate::progress::row(&row);
                        crate::events::row(&row);
                        self.rows.push(row);
                        true
                    }
                    Err(e) => {
                        self.violation = Some(format!(
                            "row payload is not a ledger row ({e}): {}",
                            excerpt(line)
                        ));
                        false
                    }
                }
            }
            (Some("result"), Some(payload)) if self.result.is_none() => {
                self.result = Some(payload.clone());
                false
            }
            (Some("result"), _) => {
                self.violation = Some("a second result line arrived".to_string());
                false
            }
            _ => {
                self.violation = Some(format!("unknown envelope: {}", excerpt(line)));
                false
            }
        }
    }
}

fn excerpt(line: &str) -> String {
    if crate::redact::withholds_command_output() {
        return "[private output withheld]".into();
    }
    redact_secrets(line).chars().take(120).collect()
}

// What the caller records the moment the child announces it.
pub enum Announced {
    Driver(i32),
    Admitted,
}

pub fn wait(
    runner: &mut dyn Runner,
    core: CoreChild,
    budgets: Budgets,
    on_driver: &mut dyn FnMut(&mut dyn Runner, i32),
) -> CoreOutcome {
    wait_recording(runner, core, budgets, &mut |runner, announced| {
        if let Announced::Driver(pid) = announced {
            on_driver(runner, pid);
        }
    })
}

// A missing result or deadline kill becomes a FAIL attributed to the last row.
// `record` saves each announced runner driver, and the admission, before the walk goes on.
pub fn wait_recording(
    runner: &mut dyn Runner,
    core: CoreChild,
    budgets: Budgets,
    record: &mut dyn FnMut(&mut dyn Runner, Announced),
) -> CoreOutcome {
    let CoreChild {
        pid,
        run_id,
        mut child,
        rx,
        diagnostics,
        cues,
        faults,
        mut build_completion,
        mut watchdog,
        mock,
        paced,
    } = core;
    let started = runner.monotonic_ms();
    let mut stamp = |kind, at| {
        if let Some(record) = &mut watchdog {
            record.mark(kind, at);
        }
    };
    stamp("wait", started);
    let mut last_progress = started;
    let mut last_slot_poll = None;
    let mut inbox = Inbox {
        run_id,
        last_seq: 1,
        rows: Vec::new(),
        starts: 0,
        first_step_start_ms: None,
        admitted: false,
        drivers: Vec::new(),
        announced: 0,
        result: None,
        violation: None,
        diagnostics,
        cues,
        faults,
        cued: BTreeSet::new(),
        mock,
    };
    let mut exit: Option<i32> = None;
    let mut eof = false;
    let mut deadline_failure: Option<Failure> = None;
    let mut killed_at: Option<u64> = None;
    let mut result_at: Option<u64> = None;
    let mut killed_after_result = false;
    let mut group_survived = false;
    let mut cancel_deadline: Option<u64> = None;
    // Kill before reaping to keep the pgid from being recycled under us.
    loop {
        if last_slot_poll.is_none_or(|at: u64| runner.monotonic_ms().saturating_sub(at) >= 1000) {
            last_slot_poll = Some(runner.monotonic_ms());
            if let Some(completion) = build_completion.as_mut() {
                if matches!(completion.poll(), Ok(true)) {
                    build_completion = None;
                }
            }
        }
        if killed_at.is_none() && cancel_deadline.is_none() {
            if let Some(reason) = runner.cancellation() {
                deadline_failure = Some(Failure::cancelled("walk", &reason));
                child.handle.terminate();
                let at = runner.monotonic_ms();
                stamp("terminate", at);
                cancel_deadline = Some(at + CANCEL_GRACE_MS);
            }
        }
        match rx.recv_timeout(Duration::from_millis(50)) {
            Ok(Msg::Line(line)) => {
                let admitted = inbox.admitted;
                if inbox.accept(&line) {
                    last_progress = runner.monotonic_ms();
                    stamp(
                        if !inbox.drivers.is_empty() {
                            "driver"
                        } else if !admitted && inbox.admitted {
                            "admitted"
                        } else {
                            "row"
                        },
                        last_progress,
                    );
                }
                for pid in std::mem::take(&mut inbox.drivers) {
                    record(runner, Announced::Driver(pid));
                }
                if !admitted && inbox.admitted {
                    record(runner, Announced::Admitted);
                }
            }
            Ok(Msg::Oversize) => {
                inbox.violation = Some(format!("a wire line exceeded {MAX_LINE_BYTES} bytes"));
            }
            Ok(Msg::Garbled) => {
                inbox
                    .violation
                    .get_or_insert_with(|| MOCK_WIRE_BROKEN.to_string());
            }
            Ok(Msg::Eof) | Err(mpsc::RecvTimeoutError::Disconnected) => {
                eof = true;
                runner.sleep(Duration::from_millis(50));
            }
            Err(mpsc::RecvTimeoutError::Timeout) => runner.sleep(Duration::from_millis(50)),
        }
        if result_at.is_none() && inbox.result.is_some() {
            let at = runner.monotonic_ms();
            stamp("result", at);
            result_at = Some(at);
        }
        let now = runner.monotonic_ms();
        if let Some(at) = killed_at {
            if exit.is_none() {
                // An unobservable leader is never guessed dead; the grace below reports it.
                exit = child.handle.try_wait().ok().flatten();
            }
            if exit.is_some() && eof {
                break;
            }
            if now.saturating_sub(at) > POST_KILL_GRACE_MS {
                group_survived = true;
                break;
            }
            continue;
        }
        if eof {
            stamp("eof", now);
            killed_after_result = inbox.result.is_some();
            child.handle.kill_group();
            killed_at = Some(now);
            continue;
        }
        if let Some(deadline) = cancel_deadline {
            if now >= deadline {
                stamp("cancel-kill", now);
                child.handle.kill_group();
                killed_at = Some(now);
            }
            continue;
        }
        // Setup uses only the walk budget; a held result uses only the exit grace.
        let walking = inbox.rows.iter().any(|r| r.line > 0);
        let walk_spent =
            now.saturating_sub(started) > budgets.walk_seconds.saturating_mul(1000);
        let reason = if inbox.violation.is_some() {
            inbox.violation.clone()
        } else if result_at.is_some() {
            None
        } else if walk_spent {
            Some(format!(
                "the walk exceeded its {}s budget after {} row(s)",
                budgets.walk_seconds,
                inbox.rows.len()
            ))
        } else if walking
            && now.saturating_sub(last_progress) > budgets.step_seconds.saturating_mul(1000)
        {
            Some(format!(
                "no ledger row within {}s after {}",
                budgets.step_seconds,
                describe_last(&inbox.rows)
            ))
        } else {
            None
        };
        if let Some(reason) = reason {
            let code = if inbox.violation.is_some() {
                FailureCode::CoreResultMissing
            } else if !inbox.admitted {
                FailureCode::CoreRefused
            } else {
                FailureCode::WalkDeadlineExceeded
            };
            let reason = if code == FailureCode::CoreRefused {
                let measured = match host_load_1m() {
                    Some(load) => format!("host 1-minute load {load:.1}"),
                    None => "host load unavailable".to_string(),
                };
                format!("cannot attach to the dev client before the walk deadline ({measured}; an environment refusal): {reason}")
            } else {
                reason
            };
            let mut failure = Failure::new(
                if code == FailureCode::CoreRefused {
                    "attach"
                } else {
                    "walk"
                },
                code,
                reason,
                if code == FailureCode::WalkDeadlineExceeded && walk_spent && paced {
                    PACED_DEADLINE_NEXT_ACTION
                } else {
                    "inspect the core log for the stuck or misbehaving step, then re-run"
                },
            );
            if code == FailureCode::CoreRefused {
                failure = failure.with_admission_recovery(AdmissionCause::AdmissionBudget, None);
            }
            stamp(
                if inbox.violation.is_some() {
                    "wire-kill"
                } else {
                    "watchdog-kill"
                },
                now,
            );
            deadline_failure = Some(failure);
            child.handle.kill_group();
            killed_at = Some(now);
        } else if let Some(at) = result_at {
            // The verdict is in hand; a child that overstays its exit is taken down without losing it.
            if now.saturating_sub(at) > budgets.step_seconds.saturating_mul(1000) {
                stamp("overstay-kill", now);
                killed_after_result = true;
                child.handle.kill_group();
                killed_at = Some(now);
            }
        }
    }
    let admitted = inbox.admitted;
    let first_step_start_ms = inbox.first_step_start_ms;
    let announcements_complete = inbox.violation.is_none() && inbox.result.is_some();
    let interaction = inbox
        .result
        .as_ref()
        .and_then(|result| result.get("interaction"))
        .and_then(Value::as_str)
        .map(String::from);
    let (ledger, verdict, failure, mock) = match inbox.mock.take() {
        Some(mock) => interpret_mocked(mock, inbox, exit, deadline_failure, killed_after_result),
        None => {
            let (ledger, verdict, failure) =
                interpret(inbox, exit, deadline_failure, killed_after_result);
            (ledger, verdict, failure, None)
        }
    };
    if let Some(record) = watchdog {
        // A missing or unreadable clock record invalidates fixture evidence, not the app verdict.
        let _ = record.save(budgets, &verdict, exit);
    }
    CoreOutcome {
        pid,
        ledger,
        verdict,
        exit,
        failure,
        group_survived,
        admitted,
        first_step_start_ms,
        announcements_complete,
        interaction,
        mock,
    }
}

// A mocked result is believed whole or not at all, so nothing of a refused one reaches the receipt. A
// cancellation or a deadline that ended the walk first keeps its own cause.
fn interpret_mocked(
    mock: crate::mock_scenario::walk::Walk,
    mut inbox: Inbox,
    exit: Option<i32>,
    deadline_failure: Option<Failure>,
    killed_after_result: bool,
) -> (
    Ledger,
    Verdict,
    Option<Failure>,
    Option<crate::mock_scenario::walk::WalkFacts>,
) {
    use crate::mock_scenario::{refusal, PROTOCOL};
    // `wait` gives a broken wire this code; every other early end came from outside the child, and a
    // result it cut short or outran is not read at all.
    let stopped = deadline_failure
        .as_ref()
        .is_some_and(|failure| failure.code != FailureCode::CoreResultMissing);
    let garbled = inbox.violation.take().is_some();
    let told = inbox.result.take().filter(|_| !stopped);
    let mut broken = garbled && !stopped;
    let mut believed = None;
    if let Some(mut result) = told {
        believed = mock.result(&mut result).and_then(|facts| {
            let jev = serde_json::from_value(result["jev"].clone()).ok()?;
            Some((facts, jev))
        });
        broken |= believed.is_none();
        inbox.result = believed.is_some().then_some(result);
    }
    let rows = inbox.rows.clone();
    let (mut ledger, mut verdict, mut failure) =
        interpret(inbox, exit, deadline_failure, killed_after_result);
    // With its result in hand, a walk that still has no usable one was refused by the ordinary checks.
    broken |= believed.is_some() && failure.is_some();
    if broken {
        let message = refusal(PROTOCOL).map_or("", |(_, detail, _)| detail);
        ledger = synthesized_ledger(&rows, "REFUSED", message);
        verdict = Verdict::Refused {
            code: PROTOCOL.to_string(),
            message: message.to_string(),
        };
        failure = None;
    }
    let (facts, jev) = believed
        .filter(|_| !broken)
        .unwrap_or_else(|| (mock.unexplained(garbled), mock.preflight_calls()));
    ledger.jev = jev;
    (ledger, verdict, failure, Some(facts))
}

fn describe_last(rows: &[Row]) -> String {
    match rows.last() {
        Some(row) => format!("line {} (attempt {})", row.line, row.attempt),
        None => "the startup row".to_string(),
    }
}

// A signal from our post-result kill must not replace the child's held verdict.
fn interpret(
    inbox: Inbox,
    exit: Option<i32>,
    deadline_failure: Option<Failure>,
    killed_after_result: bool,
) -> (Ledger, Verdict, Option<Failure>) {
    let missing = |rows: &[Row], seen: String, code: FailureCode| {
        (
            synthesized_ledger(rows, "FAIL", &seen),
            Verdict::Fail,
            Some(Failure::new(
                "walk",
                code,
                seen,
                "inspect the core log, then re-run",
            )),
        )
    };
    if let Some(violation) = inbox.violation {
        return missing(
            &inbox.rows,
            format!("wire contract violated: {violation}"),
            FailureCode::CoreResultMissing,
        );
    }
    if let Some(failure) = deadline_failure {
        let play_protect = inbox
            .result
            .as_ref()
            .and_then(|result| result.get("playProtect"))
            .and_then(parse_play_protect);
        let request_faults = inbox
            .result
            .as_ref()
            .filter(|result| request_faults_agree(result, &inbox.faults))
            .and_then(|result| result.get("requestFaults"))
            .and_then(parse_request_faults);
        let attach_restart = inbox
            .result
            .as_ref()
            .and_then(|result| result.get("attachRestart"))
            .and_then(|restart| serde_json::from_value(restart.clone()).ok());
        let seen = failure.detail.to_string();
        if matches!(
            failure.code,
            FailureCode::RunCancelled | FailureCode::CoreRefused
        ) {
            let mut ledger = synthesized_ledger(&inbox.rows, "REFUSED", &seen);
            ledger.play_protect = play_protect;
            ledger.attach_restart = attach_restart;
            if request_faults.is_some() {
                ledger.request_faults = request_faults;
            }
            if failure.code == FailureCode::RunCancelled {
                ledger.press_evidence = inbox
                    .result
                    .as_ref()
                    .and_then(|result| result.get("pressEvidence"))
                    .and_then(parse_press_evidence);
            }
            return (
                ledger,
                Verdict::Refused {
                    code: if failure.code == FailureCode::RunCancelled {
                        "RUN_CANCELLED"
                    } else {
                        "CDP_NOT_CONNECTED"
                    }
                    .to_string(),
                    message: seen,
                },
                Some(failure),
            );
        }
        let mut ledger = synthesized_ledger(&inbox.rows, "FAIL", &seen);
        ledger.play_protect = play_protect;
        ledger.attach_restart = attach_restart;
        if request_faults.is_some() {
            ledger.request_faults = request_faults;
        }
        return (ledger, Verdict::Fail, Some(failure));
    }
    let exit_text = exit.map_or("unknown".to_string(), |c| c.to_string());
    let Some(result) = inbox.result else {
        return missing(
            &inbox.rows,
            format!("core exited with code {exit_text} without a result line"),
            FailureCode::CoreResultMissing,
        );
    };
    let verdict = result
        .get("verdict")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let expected_exit = match verdict.as_str() {
        "PASS" => Some(0),
        "FAIL" => Some(1),
        "REFUSED" => Some(4),
        _ => None,
    };
    let own_kill = killed_after_result && exit.is_some_and(|c| c < 0);
    if expected_exit.is_none() || (expected_exit != exit && !own_kill) {
        return missing(
            &inbox.rows,
            format!("result line says {verdict:?} but the core exited with code {exit_text}"),
            FailureCode::CoreResultMissing,
        );
    }
    if let Some(evidence) = result.get("pressEvidence") {
        if parse_press_evidence(evidence).is_none() {
            let (ledger, verdict, failure) = missing(
                &inbox.rows,
                "invalid press evidence".to_string(),
                FailureCode::CoreResultMissing,
            );
            return (
                ledger,
                verdict,
                failure.map(|mut failure| {
                    failure.next_action = crate::redact::OutputText::from_output(
                        "install_matching_runtime_then_rerun",
                    );
                    failure
                }),
            );
        }
    }
    if result
        .get("playProtect")
        .is_some_and(|raw| parse_play_protect(raw).is_none())
    {
        return missing(
            &inbox.rows,
            "invalid play protect accounting".into(),
            FailureCode::CoreResultMissing,
        );
    }
    if !request_faults_agree(&result, &inbox.faults) {
        return missing(
            &inbox.rows,
            "invalid request fault accounting".into(),
            FailureCode::CoreResultMissing,
        );
    }
    if verdict == "REFUSED" {
        let code = (result
            .get("code")
            .and_then(Value::as_str)
            .unwrap_or("CORE_REFUSED"))
        .to_string();
        let message = redact_secrets(
            result
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("the core child refused the run"),
        );
        return match refusal_ledger(&result, &inbox.rows, &format!("{code}: {message}")) {
            Ok(ledger) => (ledger, Verdict::Refused { code, message }, None),
            Err(error) => missing(
                &inbox.rows,
                format!("refusal has invalid ledger evidence: {error}"),
                FailureCode::CoreResultMissing,
            ),
        };
    }
    match serde_json::from_value::<Ledger>(result) {
        Ok(ledger) if !valid_ledger_path(&ledger.path) || !valid_blocks(&ledger.blocks) => missing(
            &inbox.rows,
            "result line has an invalid ledger path or block".to_string(),
            FailureCode::CoreResultMissing,
        ),
        Ok(mut ledger) => {
            ledger.redact_evidence();
            if ledger.request_faults.is_none() {
                ledger.request_faults = RequestFaultSummary::from_rows(&ledger.steps);
            }
            let verdict = if verdict == "PASS" {
                Verdict::Pass
            } else {
                Verdict::Fail
            };
            (ledger, verdict, None)
        }
        Err(e) => missing(
            &inbox.rows,
            format!("result line is not a valid ledger: {e}"),
            FailureCode::CoreResultMissing,
        ),
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WirePlayProtect {
    auto_decline: bool,
    status: PlayProtectStatus,
    prompt_shown: bool,
    shown: u32,
    pressed: u32,
    declined: u32,
    left_to_operator: u32,
    unresolved: u32,
    outcomes: Vec<PlayProtectOutcome>,
}

impl WirePlayProtect {
    fn into_summary(self) -> Result<PlayProtectSummary, &'static str> {
        if self.status == PlayProtectStatus::NotReached {
            return Err("Core cannot report Play Protect as not reached");
        }
        let summary = PlayProtectSummary {
            auto_decline: self.auto_decline,
            status: self.status,
            prompt_shown: self.prompt_shown,
            shown: self.shown,
            pressed: self.pressed,
            declined: self.declined,
            left_to_operator: self.left_to_operator,
            unresolved: self.unresolved,
            outcomes: self.outcomes,
            reason: None,
        };
        summary.validate()?;
        Ok(summary)
    }

    fn deserialize_optional<'de, D: serde::Deserializer<'de>>(
        d: D,
    ) -> Result<Option<PlayProtectSummary>, D::Error> {
        Self::deserialize(d)?
            .into_summary()
            .map(Some)
            .map_err(serde::de::Error::custom)
    }

    fn serialize_optional<S: serde::Serializer>(
        summary: &Option<PlayProtectSummary>,
        s: S,
    ) -> Result<S::Ok, S::Error> {
        match summary {
            None => s.serialize_none(),
            Some(summary) => Self {
                auto_decline: summary.auto_decline,
                status: summary.status,
                prompt_shown: summary.prompt_shown,
                shown: summary.shown,
                pressed: summary.pressed,
                declined: summary.declined,
                left_to_operator: summary.left_to_operator,
                unresolved: summary.unresolved,
                outcomes: summary.outcomes.clone(),
            }
            .serialize(s),
        }
    }
}

pub(crate) fn parse_play_protect(value: &Value) -> Option<PlayProtectSummary> {
    WirePlayProtect::deserialize(value)
        .ok()?
        .into_summary()
        .ok()
}

fn parse_press_evidence(value: &Value) -> Option<PressEvidence> {
    serde_json::from_value::<PressEvidence>(value.clone())
        .ok()
        .filter(|evidence| matches!(evidence.captures, 1 | 2))
}

fn refusal_ledger(result: &Value, rows: &[Row], seen: &str) -> Result<Ledger, String> {
    for field in ["code", "message", "lease"] {
        if result.get(field).is_some_and(|value| !value.is_string()) {
            return Err(format!("{field} must be a string when supplied"));
        }
    }
    if result.get("code").and_then(Value::as_str) == Some("DEV_TARGET_MISSING") {
        let facts: AdmissionFacts =
            serde_json::from_value(result.get("admission").cloned().unwrap_or(Value::Null))
                .map_err(|_| "DEV_TARGET_MISSING requires admission facts".to_string())?;
        if !facts.valid() || !facts.all_false() {
            return Err("DEV_TARGET_MISSING requires complete all-false facts".to_string());
        }
    }
    let mut normalized = serde_json::to_value(synthesized_ledger(rows, "REFUSED", seen))
        .map_err(|error| error.to_string())?;
    for field in [
        "path",
        "blocks",
        "steps",
        "jev",
        "llmTurns",
        "escapes",
        "recoveries",
        "failure",
        "blocksWritten",
        "pressEvidence",
        "refusedLineSent",
        "playProtect",
        "requestFaults",
        "admission",
        "continuation",
    ] {
        if let Some(value) = result.get(field) {
            if value.is_null() {
                return Err(format!("{field} must not be null when supplied"));
            }
            normalized[field] = value.clone();
        }
    }
    if let Some(line) = result.get("refusedPlanLine") {
        normalized["refusedPlanLine"] = line.clone();
    }
    // Passive: copied as-is, and a malformed or null value is dropped on decode.
    for key in ["speed", "drawnText", "attachRestart"] {
        if let Some(value) = result.get(key) {
            normalized[key] = value.clone();
        }
    }
    if let Some(eligibility) = result.get("videoPublication") {
        normalized["videoPublication"] = eligibility.clone();
    }
    for key in [
        "videoPolicy",
        "nonStrictPublication",
        "strictInputs",
        "privateHistory",
        "continuityEvents",
        "continuityEventsDropped",
    ] {
        if let Some(value) = result.get(key) {
            normalized[key] = value.clone();
        }
    }
    if let Some(interrupted) = result.get("publicationInterrupted").and_then(Value::as_bool) {
        normalized["publicationInterrupted"] = interrupted.into();
    }
    if let Some(media) = result.get("mediaWithheld") {
        normalized["mediaWithheld"] = media.clone();
    }
    let mut ledger: Ledger =
        serde_json::from_value(normalized).map_err(|error| error.to_string())?;
    if !valid_ledger_path(&ledger.path) {
        return Err("path must be walk, replay or replay→walk@<line>".into());
    }
    if !valid_blocks(&ledger.blocks) {
        return Err("invalid block outcome or source".into());
    }
    if ledger.steps.len() > MAX_ROWS
        || ledger.steps.iter().any(|row| {
            !matches!(row.kind.as_str(), "step" | "check")
                || !matches!(row.resolved_by.as_str(), "exact" | "jev")
                || !matches!(row.outcome.as_str(), "pass" | "fail" | "retry" | "declared")
        })
    {
        return Err("invalid ledger steps".into());
    }
    if ledger.jev.call_details.iter().any(|call| {
        !matches!(call.scope.as_str(), "preflight" | "parse" | "walk")
            || !matches!(
                call.outcome.as_str(),
                "ok" | "timeout" | "deadline" | "network" | "http" | "invalid"
            )
            || call
                .status
                .is_some_and(|status| !(100..=599).contains(&status))
    }) {
        return Err("invalid Jev call details".into());
    }
    let cause = result.get("code").and_then(Value::as_str);
    ledger.refused_plan_line = match cause {
        Some("RUN_CANCELLED" | "REACT_COVERAGE_LOST") => None,
        _ => ledger.refused_step(),
    };
    ledger.refused_line_sent &= ledger.refused_plan_line.is_some();
    if ledger.refused_plan_line.is_none() && cause != Some("REACT_COVERAGE_LOST") {
        ledger.failure = None;
    }
    ledger.redact_evidence();
    Ok(ledger)
}

fn synthesized_failure(rows: &[Row], seen: &str) -> LedgerFailure {
    let last = rows.last();
    LedgerFailure {
        step: last.map_or(0, |row| row.line),
        seen: seen.to_string(),
        screenshot: last.and_then(|row| row.screenshot.clone()),
        kind: None,
        screen: None,
        suggestion: None,
        subreason: None,
        cause: None,
        app_alert: None,
    }
}

pub fn synthesized_ledger(rows: &[Row], verdict: &str, seen: &str) -> Ledger {
    let steps: Vec<Row> = rows.to_vec();
    Ledger {
        admission: None,
        attach_restart: None,
        press_evidence: None,
        refused_plan_line: None,
        refused_line_sent: false,
        continuation: None,
        play_protect: None,
        mock: None,
        request_faults: RequestFaultSummary::from_rows(&steps),
        verdict: verdict.to_string(),
        video_publication: None,
        video_policy: Default::default(),
        video_policy_source: None,
        non_strict_publication: None,
        strict_inputs: false,
        private_history: false,
        media_withheld: None,
        admitted_at_ms: None,
        publish_from_ms: None,
        publication_interrupted: false,
        continuity_events: Vec::new(),
        continuity_events_dropped: None,
        pace_ms: None,
        path: "walk".to_string(),
        blocks: Vec::new(),
        blocks_written: None,
        failure: (verdict != "REFUSED").then(|| synthesized_failure(&steps, seen)),
        steps,
        jev: JevRollup::default(),
        llm_turns: 0,
        escapes: 0,
        recoveries: 0,
        declined_opt_ins: Vec::new(),
        speed: None,
        drawn_text: None,
        recipe: None,
    }
}

pub(crate) fn host_load_1m() -> Option<f64> {
    let mut load = 0.0;
    (unsafe { libc::getloadavg(&mut load, 1) } == 1).then_some(load)
}

pub fn private_preflight_spec(node: &Path, runtime_dir: &Path) -> CmdSpec {
    CmdSpec::new(
        "plan-preflight",
        &node.to_string_lossy(),
        &[
            &runtime_dir.join("qa").join("walk.js").to_string_lossy(),
            "--preflight-stdin",
        ],
        320,
    )
}
