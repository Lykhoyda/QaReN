pub(crate) mod admission;
use crate::redact::OutputText;
pub use admission::{AdmissionCause, AdmissionFacts, AdmissionRecovery};
use serde::{Deserialize, Serialize};

pub(crate) const WATCHMAN_VOLUME_FIX: &str = "watchman cannot watch this volume; on macOS, FSEvents (fseventsd) state or removable-volume permissions may be blocking it: allow watchman under System Settings > Privacy & Security > Files and Folders > Removable Volumes, or coordinate an fseventsd reset, or reconnect the volume; then re-run qaren doctor once";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum FailureCode {
    ScenarioUnreadable,
    ScenarioInvalid,
    ScenarioSchemaUnsupported,
    CandidatePathInvalid,
    CandidateGitUnavailable,
    CandidateRevisionMismatch,
    CandidateDrifted,
    CandidateUnavailable,
    PrereqMissing,
    PnpmProcessGroupUnsupported,
    PnpmProbeTimedOut,
    PrivateTerminalUnavailable,
    MetroPortOccupied,
    MetroBindIpv6Only,
    ManifestNotWarm,
    WatchmanVolumeStalled,
    RunAlreadyExists,
    RunRecordUnavailable,
    RunRecordInvalid,
    RunRecordUpdateFailed,
    SimulatorCreateFailed,
    SimulatorBootFailed,
    SimulatorInventoryUnavailable,
    FarmUnreachable,
    FarmSlotLeased,
    FarmStartFailed,
    TunnelFailed,
    AdbServerFailed,
    AdbConnectFailed,
    DepsInstallFailed,
    DepsNotPrewarmed,
    NativeInputUnreadable,
    BuildContended,
    HostUnderPressure,
    DeviceClaimContended,
    DeviceUnavailable,
    DeviceNotBooted,
    LaneNotWarm,
    DevClientSchemeRequired,
    IosBuildCapabilityUnavailable,
    ArtifactInstallFailed,
    BuildFailed,
    ReadyDeadlineExceeded,
    AppExitedAtLaunch,
    OwnershipUnproven,
    AppRemovalNotConfirmed,
    CleanupIncomplete,
    Interrupted,
    HandoffNotPending,
    HandoffEvidenceMissing,
    HandoffEvidenceAmbiguous,
    HandoffEvidenceMismatch,
    DeviceBusy,
    RunCancelled,
    FreshInstallAdmissionUnknown,
    AppPresenceUnknown,
    AppResetFailed,
    PlanUnparseable,
    FixtureEnvOutsideTestApp,
    MachineNameInvalid,
    PlanInputMissing,
    NodeUnsupported,
    DiskBudgetExceeded,
    PlatformUnsupported,
    CoreSpawnFailed,
    CoreResultMissing,
    WalkDeadlineExceeded,
    PlanStepFailed,
    MetroOriginMismatch,
    CoreRefused,
    DevTargetMissing,
    BundleLoadFailed,
    PressNotRegistered,
    BlockStartMissing,
    DevRedbox,
    RequestFaultCountUnknown,
    RequestFaultLapsed,
    RequestFaultFetchUnknown,
    RequestFixtureInvalid,
    JevUnreachable,
    JevAuthFailed,
    JevRequestInvalid,
    PrUnavailable,
    GithubAuthUnavailable,
    PrHeadMoved,
    PrWorktreeFailed,
    PublishFailed,
    InstalledAppUnsupported,
    InstalledAppMissing,
    InstalledAppNotStandalone,
    InstalledAppVersionMismatch,
    ContinuationUnproven,
    NativeBuildRequired,
    AppFileUnsuitable,
    ContinuationInputsMissing,
    ContinuationInputsChanged,
    IosDeviceNotFound,
    IosDeviceStateUnknown,
    IosDeviceUnpaired,
    IosDeviceUnavailable,
    IosDeveloperModeOff,
    IosDeviceLocked,
    IosRunnerSigningFailed,
    IosAppProcessUnproven,
    IosOwnerPromptPresent,
    PlanNotNavigationOnly,
    NavigationOnlyDialog,
    InteractionPolicyViolation,
    MockScenarioUnsupported,
    MockProtocolUnavailable,
    MockRequestFaultConflict,
    MockScenarioProcessUnproven,
    MockScenarioUnconfirmed,
    MockScenarioLost,
    PackageManagerUnsupported,
    RegistryAuthNotListed,
    RegistryAuthWithheld,
    PnpmLaunchUnsupported,
    PnpmNodePinUnusable,
}

// The core's fixed words for an Open link line that sent nothing: the app drew no text in time.
const LINK_NOT_SENT_REASON: &str = "so QaReN did not send the link";
const LINK_NOT_SENT_NEXT: &str = "put Wait for \"<text or testID of the ready screen>\" before the link line and re-run; if the app stays blank, find out why it draws nothing";
// The core's fixed words for iOS's question about opening the plan's link in another app.
const LINK_OTHER_APP_REASON: &str = "whether to open the link in an app with another name";
const LINK_OTHER_APP_NEXT: &str = "Another app on the simulator takes the same link. Press Cancel on the question about it, because iOS keeps that question on screen even after the app is gone. Remove that app from the simulator, then re-run.";
// The core's fixed words for iOS's question about a link that first showed after the link line had passed.
const LINK_ASKED_LATE_REASON: &str = "had passed, and QaReN did not allow it";
const LINK_ASKED_LATE_NEXT: &str = "If the question names an app other than the one under test, press Cancel on it and remove that app from the simulator. Re-run once, from the plan's starting state. If iOS asks late again, answer that question with a dialog step in the plan.";

// An Android plan's Double tap line: the core's fixed reply, matched exactly, and its advice.
pub const DOUBLE_TAP_ANDROID_REFUSAL: &str =
    "Double tap is available on iOS only; nothing was sent.";
pub const DOUBLE_TAP_ANDROID_NEXT: &str =
    "Double tap runs on iOS only. On Android, remove the Double tap line or run the plan on an iOS simulator.";
// A drawing in the saved login block that no later step of that block proved.
pub const LOGIN_DRAW_NOT_PROVEN_NEXT: &str =
    "Screenshots are withheld in this run, and the drawing is in the saved login block, so only a later step of that block can prove it. The reason gives that block's own line numbers: the line that refused, then the drawing's line when a later step refused. Follow the drawing in the login block with a step that only works once it is drawn, such as Tap \"Continue\", then re-run.";
// A request fault walk stop because React Native's fetch got a call whose URL, method or abort signal is not
// plain data: the part of the core's reason that names it, and its advice. The code is shared with an unknown
// fetch wrapper, whose advice stays as it is.
pub const REQUEST_FAULT_OPTIONS_REASON: &str =
    "through a getter or another field that is not plain data";
pub const REQUEST_FAULT_OPTIONS_NEXT: &str =
    "a request that a request fault rule matched, or may have matched, gave React Native's fetch its URL, method or abort signal as a field that is not plain data, such as a getter, went out without its fault and may have taken effect (a save may have been stored); check the app's data for such a change before you re-run, then give that request its URL, method and signal as plain values in the development build, send it with XMLHttpRequest, or remove the step; QaReN cannot read such a field without running the app's code and stops rather than shape the request by a guess";
// The causes of a late failure or a fixture answer the app could not carry out: the part of the core's reason that names each
// (request-faults.ts), and its advice. They share REQUEST_FAULT_UNAVAILABLE with a build that has no debugger.
pub const REQUEST_FAULT_LATE_NEXT: [(&str, &str); 6] = [
    (
        "request hooks cannot hold the late failure",
        "reload the development app, then run the plan again; request hooks from an earlier QaReN run, or a change the app made to its own, are still in place, and a reload clears them",
    ),
    (
        "still waiting",
        "add a step after the failure that waits for what the app then shows, such as Wait for \"Could not save\" to appear, so the walk does not end first; if the plan already waits, keep the app's debugger connection open until the walk ends, then re-run",
    ),
    (
        "was held or still set, so QaReN cannot tell",
        "keep the app from reloading until the app shows the failure, or until the walk ends when the line says every request: save no source file, start no other run on that simulator, and check the app's log for a crash; then re-run",
    ),
    (
        "could not be given the late failure",
        "the request was not sent, but the app got an error of QaReN's instead of the one in the plan; send that request with the app's standard fetch or XMLHttpRequest in the development build, or remove the step, then re-run",
    ),
    (
        "request hooks cannot answer with the request fixture",
        "reload the development app, then run the plan again; request hooks from an earlier QaReN run, or a change the app made to its own, are still in place, and a reload clears them",
    ),
    (
        "could not be given the request fixture",
        "the request was not sent, but the app got an error of QaReN's instead of the fixture; an Answer step fits a request other than HEAD, sent with the app's standard fetch or an XMLHttpRequest that reads text or JSON; name the method in the step, choose another request or remove the step, then re-run",
    ),
];
// An iOS Double tap aimed at an app alert's button: the core's fixed reply, matched exactly, and its advice.
pub const DOUBLE_TAP_APP_ALERT_REFUSAL: &str =
    "an app alert's buttons take a single press; nothing was sent.";
// An iOS Double tap aimed at a system prompt's button: the core's fixed reply, matched exactly, and its advice.
pub const DOUBLE_TAP_SYSTEM_PROMPT_REFUSAL: &str =
    "a system prompt's buttons take a single press; nothing was sent.";
// Android's installed-app open-timeout advice: the iOS advice names a runner build or download, which
// an Android open does not normally run, and the core's message may be withheld, so the run's platform
// selects it.
pub const INSTALLED_APP_ANDROID_OPEN_TIMEOUT_NEXT: &str =
    "re-run once; if it repeats, report the code with the run id";
const APP_NOT_RESPONDING_NEXT: &str =
    "Android's own \"isn't responding\" dialog is in front, and it is about the app under test: the app stopped answering Android. QaReN never answers the dialog. Press Close app in the dialog on the device, then run again. If it comes back, look for what blocks the app's main thread at that point.";
// The core's own words in both refusals around the reload that turning Fast Refresh off causes on Android.
const FAST_REFRESH_RELOAD_REASONS: [&str; 2] = [
    "the Fast Refresh reload was not proven finished",
    "the running bundle could not be marked before Fast Refresh was turned off",
];
const FAST_REFRESH_RELOAD_NEXT: &str =
    "No step ran: before step 1 QaReN turns Fast Refresh off, which reloads the app, and the app did not prove ready again. Re-run once. If it repeats, open the app on the device, check that it loads its bundle from Metro, and report the code with the run id.";
const FAST_REFRESH_LOST_REASON: &str = "the app never took the Fast Refresh setting";
const FAST_REFRESH_LOST_NEXT: &str =
    "No step ran and the app did not reload: before step 1 QaReN asked the running app twice to turn Fast Refresh off, and it answered neither request. Re-run once. If it repeats, report the code with the run id.";
// Only the child's text says which process is stuck, and a mocked run never reads it; the dialog names it.
const MOCK_NOT_RESPONDING_NEXT: &str =
    "Android's own \"isn't responding\" dialog is in front of the app, and QaReN never answers it. If it names the app under test, press Close app, look for what blocks the app's main thread, then run again. If it names anything else, press Wait in every such dialog until none comes back, then run again; on an emulator, stop other heavy work on the computer or restart the emulator first.";
// The reasons for this code differ only in the child's text, so this must hold for each of them.
const MOCK_NOT_CONNECTED_NEXT: &str =
    "No step ran: QaReN opened the app, which it may also reload before step 1, and could not prove that the app was ready. Re-run once. If it repeats, open the app on the device, check that it loads its bundle from Metro, and report the code with the run id.";
pub const DOUBLE_TAP_APP_ALERT_NEXT: &str =
    "Nothing was tapped. An app alert's button can close the alert on the first tap, so a second tap would land on whatever it uncovers. Write Tap with the button's label instead, then re-run.";
pub const DOUBLE_TAP_SYSTEM_PROMPT_NEXT: &str =
    "Nothing was tapped. A system prompt closes on the first tap, so a second tap would land on the app beneath it. Write Tap with the button's label instead, then re-run.";

const RUNNER_STALE_NEXT: &str =
    "QaReN's own Android runner on the device cannot check that the app is in front before it acts, so this step sent nothing; update QaReN so the device gets its matching runner, then run again";

// Where a mocked walk stopped: before its app was admitted, or at a plan step.
pub(crate) struct MockEnding<'a> {
    pub(crate) android: bool,
    // What that step does, and what the support step that failed for it does; None before admission.
    pub(crate) acts: Option<Vec<&'a str>>,
    // The plan, or the saved login that step ran, ends in a drawing nothing proved.
    pub(crate) plan_undrawn: bool,
    pub(crate) login_undrawn: bool,
    // An Open link line passed before that step.
    pub(crate) link_passed: bool,
}

impl MockEnding<'_> {
    // Whether the core can refuse here with this code and remedy; None for a code QaReN does not know.
    // A walk of an installed app, a phone, a continued run or request faults never happens on a mock.
    pub(crate) fn reaches(&self, code: &str, remedy: Option<MockRemedy>) -> Option<bool> {
        let opening = self.acts.is_none();
        let on = |act: &str| self.acts.iter().flatten().any(|done| *done == act);
        let (ios, android) = (!self.android, self.android);
        let (draw, twice, hide) = (on("draw"), on("press-double"), on("keyboard-hide"));
        // iOS reads a press back, also the one that closes a pop-up; a drawing reads every stroke's outcome.
        let pressed = ios && (on("press") || twice || on("dismissal"));
        let read_back = draw || pressed;
        let reached = match code {
            "BUNDLE_TARGET_NOT_FOUND"
            | "BUSY_FOREIGN_FLOW"
            | "CDP_NOT_CONNECTED"
            | "DEV_MENU_HIDE_UNVERIFIED"
            | "DEV_MENU_HIDE_UNVERIFIED_EVALUATE_FAILED"
            | "DEV_MENU_HIDE_UNVERIFIED_EVALUATE_TIMEOUT"
            | "DEV_MENU_HIDE_UNVERIFIED_NOT_HIDDEN"
            | "DEV_MENU_HIDE_UNVERIFIED_NO_HIDE_METHOD"
            | "DEV_MENU_HIDE_UNVERIFIED_READ_FAILED"
            | "DEV_TARGET_MISSING"
            | "HELPERS_NOT_INJECTED"
            | "HELPERS_STALE"
            | "LANE_NOT_WARM"
            | "LEASE_MISMATCH"
            | "LINK_SCHEME_NOT_REGISTERED"
            | "LINK_SCHEME_UNREADABLE"
            | "METRO_ORIGIN_MISMATCH"
            | "PLAN_UNPARSEABLE" => opening,
            "LINK_WARM_UNSUPPORTED" => ios && opening,
            // iOS may ask about a passed link only at a later step, which then ends with the late remedy.
            "LINK_NOT_DELIVERED" if remedy == Some(MockRemedy::LinkAskedLate) => {
                ios && self.link_passed
            }
            "LINK_NOT_DELIVERED" if remedy == Some(MockRemedy::LinkOtherApp) => ios && on("link"),
            "LINK_NOT_DELIVERED" => on("link"),
            "ACCESSIBILITY_UNAVAILABLE"
            | "ANDROID_APP_NOT_READY"
            | "ANDROID_RUNNER_BUILD_FAILED"
            | "ANDROID_RUNNER_BUILD_TIMEOUT"
            | "ANDROID_UI_NOT_READY"
            | "KEYBOARD_ENTER_UNAVAILABLE" => opening && android,
            // A drawing passes on whatever stopped its runner.
            "RUNNER_LEAK"
            | "RUNNER_OWNERSHIP_MISMATCH"
            | "RUNNER_PROTOCOL_MISMATCH"
            | "RUNNER_TIMEOUT"
            | "RUNNER_VERSION_MISMATCH" => opening || draw,
            "ANDROID_DEVICE_LOW_MEMORY"
            | "ANDROID_PLAY_PROTECT_PROMPT"
            | "ANDROID_RUNNER_ARTIFACT_UNAVAILABLE"
            | "RUNNER_INSTALL_BLOCKED" => android && (opening || draw),
            "RN_FAST_RUNNER_START_TIMEOUT" => ios && (opening || draw),
            "RN_FAST_RUNNER_STALE" => ios && (opening || draw || twice),
            "RUNNER_COMMANDS_STALE" => opening || draw || android,
            "ANDROID_WALK_LAUNCHER_IN_FRONT"
            | "ANDROID_WALK_NOT_RESPONDING_IN_FRONT"
            | "ANDROID_WALK_OTHER_APP_IN_FRONT"
            | "ANDROID_WALK_PLAY_PROTECT_IN_FRONT"
            | "ANDROID_WALK_SYSTEM_DIALOG_IN_FRONT" => android,
            "NATIVE_CAPTURE_UNAVAILABLE"
            | "NATIVE_SNAPSHOT_INCOMPLETE"
            | "PRIVATE_INPUT_CAPTURE_UNKNOWN" => true,
            "APP_PROCESS_UNKNOWN"
            | "DEV_REDBOX_ACTION_UNCERTAIN"
            | "DEV_REDBOX_CLEARANCE_UNPROVEN"
            | "DEV_REDBOX_DISMISS_FAILED"
            | "DEV_REDBOX_NO_SAFE_DISMISS"
            | "DEV_REDBOX_REPEATED"
            | "INTERRUPTION_AMBIGUOUS"
            | "INTERRUPTION_CHANGED"
            | "INTERRUPTION_NOT_DISPATCHED"
            | "INTERRUPTION_VETOED"
            | "JEV_AUTH_FAILED"
            | "JEV_REQUEST_INVALID"
            | "JEV_WITHHELD"
            | "REACT_COVERAGE_LOST" => !opening,
            "ACTION_OUTCOME_UNCERTAIN"
            | "EVIDENCE_EXPIRED"
            | "ITEM_DEADLINE_EXCEEDED"
            | "TARGET_MOVED_BEFORE_DISPATCH" => read_back,
            // A Tap in words needs every control's press capability, on either platform.
            "SCREEN_EVIDENCE_INCOMPLETE" => read_back || on("press"),
            // The same Tap, where React items share a testID.
            "AMBIGUOUS_REFS" => on("press") || twice,
            "ACTION_CONTEXT_CHANGED" => read_back || (android && (opening || hide)),
            "SYSTEM_DIALOG_INTERRUPTED" => read_back || (android && opening),
            "PRESS_NOT_REGISTERED" => pressed,
            // A wait scrolls once, to a target only React sees; just iOS reads where that is.
            "SCROLL_NAVIGATED" => on("scroll") || (ios && on("wait")),
            "BLOCK_START_MISSING" => on("wait"),
            "KEYBOARD_HIDE_UNAVAILABLE" | "KEYBOARD_RUNNER_PAIR_REQUIRED" => {
                android && (opening || hide)
            }
            "KEYBOARD_PLATFORM_UNSUPPORTED" => ios && (opening || hide),
            "DOUBLE_TAP_UNCONFIRMED" => ios && twice,
            "DOUBLE_TAP_UNSUPPORTED" => twice,
            // Only a step that touches the screen can be stopped by a prompt that opens before the touch.
            "SYSTEM_ALERT_UNREADABLE" => {
                ios && (pressed
                    || draw
                    || ["fill", "scroll", "wait", "back", "dialog"].into_iter().any(on))
            }
            "DRAW_AREA_TOO_SMALL"
            | "DRAW_NOT_REGISTERED"
            | "DRAW_PROOF_UNAVAILABLE"
            | "DRAW_SURFACE_CHANGED"
            | "DRAW_UNSUPPORTED" => draw,
            "DRAW_NOT_PROVEN" if remedy.is_some() => self.login_undrawn,
            "DRAW_NOT_PROVEN" => self.plan_undrawn,
            "RN_ANDROID_RUNNER_DOWN" => android && (opening || draw || remedy.is_some()),
            "RN_FAST_RUNNER_DOWN" => ios && (opening || draw || remedy.is_some()),
            // Only another kind of run ends this way, or a step that reports a failed row instead.
            "APP_EXITED_AT_LAUNCH"
            | "APP_HAS_REDBOX"
            | "BUNDLE_HANDSHAKE_UNAVAILABLE"
            | "BUNDLE_IDENTITY_MISMATCH"
            | "BUNDLE_LOAD_FAILED"
            | "DEVICE_BUSY"
            | "DEVICE_UNAVAILABLE"
            | "DEV_REDBOX"
            | "FOREIGN_DRIVER"
            | "FRESH_INSTALL_ADMISSION_UNKNOWN"
            | "INPUT_PRIVACY_REFUSED"
            | "JEV_UNREACHABLE"
            | "OWNERSHIP_UNPROVEN"
            | "RUN_CANCELLED"
            | "TARGET_AMBIGUOUS"
            | "TARGET_NOT_FOUND"
            | "TARGET_UNSUPPORTED"
            | "TARGET_UNSURE"
            | "WALK_DEADLINE_EXCEEDED" => false,
            _ => return None,
        };
        Some(
            reached
                && match remedy {
                    None => true,
                    Some(MockRemedy::LoginDraw) => code == "DRAW_NOT_PROVEN",
                    Some(MockRemedy::DoubleAlert | MockRemedy::DoublePrompt) => {
                        ios && code == "DOUBLE_TAP_UNSUPPORTED"
                    }
                    Some(MockRemedy::StaleFront) => code.starts_with("ANDROID_WALK_"),
                    Some(
                        MockRemedy::LinkNotSent
                        | MockRemedy::LinkOtherApp
                        | MockRemedy::LinkAskedLate,
                    ) => code == "LINK_NOT_DELIVERED",
                    Some(MockRemedy::WalkRunnerDown) => {
                        !opening && matches!(code, "RN_ANDROID_RUNNER_DOWN" | "RN_FAST_RUNNER_DOWN")
                    }
                },
        )
    }
}

// Which of a code's several causes a mocked walk hit, decided by the child before its text is masked.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum MockRemedy {
    LoginDraw,
    DoubleAlert,
    DoublePrompt,
    StaleFront,
    WalkRunnerDown,
    LinkNotSent,
    LinkOtherApp,
    LinkAskedLate,
}

// QaReN's own Android runner build, which ends before a mocked app is attached: what the CLI says of it
// and advises. The core's words name paths, times and build steps, so none of them are shown.
pub(crate) fn mock_build_refusal(code: &str) -> Option<(&'static str, &'static str)> {
    match code {
        "ANDROID_RUNNER_BUILD_FAILED" => Some((
            "QaReN could not build its own Android runner before attaching to the app.",
            "Check JDK 17 (JAVA_HOME or PATH) and Android SDK (ANDROID_HOME), then rerun. Neither app nor plan caused this.",
        )),
        "ANDROID_RUNNER_BUILD_TIMEOUT" => Some((
            "QaReN stopped its Android runner build at the time limit before attaching to the app.",
            "Retry once to reuse cached work. For a repeated 600 s ceiling report code and run ID; for a walk reserve increase QAREN_WALK_SECONDS or reduce deadlines.attach_seconds. Neither app nor plan caused this.",
        )),
        _ => None,
    }
}

// A core refusal about the step's target on screen: the app showed something other than the plan expects.
pub fn target_class_refusal(core_code: &str) -> bool {
    core_code.starts_with("TARGET_") || core_code == "PRESS_NOT_REGISTERED"
}

impl FailureCode {
    // Refusals exit 4 rather than claiming an app failure.
    pub fn is_refusal(&self) -> bool {
        matches!(
            self,
            FailureCode::SimulatorInventoryUnavailable
                | FailureCode::CandidateUnavailable
                | FailureCode::DepsNotPrewarmed
                | FailureCode::ManifestNotWarm
                | FailureCode::MetroBindIpv6Only
                | FailureCode::WatchmanVolumeStalled
                | FailureCode::PnpmProcessGroupUnsupported
                | FailureCode::PnpmProbeTimedOut
                | FailureCode::PrivateTerminalUnavailable
                | FailureCode::DeviceClaimContended
                | FailureCode::DeviceUnavailable
                | FailureCode::DeviceNotBooted
                | FailureCode::LaneNotWarm
                | FailureCode::BuildContended
                | FailureCode::HostUnderPressure
                | FailureCode::OwnershipUnproven
                | FailureCode::HandoffNotPending
                | FailureCode::HandoffEvidenceMissing
                | FailureCode::HandoffEvidenceAmbiguous
                | FailureCode::HandoffEvidenceMismatch
                | FailureCode::DeviceBusy
                | FailureCode::RunCancelled
                | FailureCode::DevClientSchemeRequired
                | FailureCode::IosBuildCapabilityUnavailable
                | FailureCode::FreshInstallAdmissionUnknown
                | FailureCode::AppPresenceUnknown
                | FailureCode::PlanInputMissing
                | FailureCode::FixtureEnvOutsideTestApp
                | FailureCode::MachineNameInvalid
                | FailureCode::PlanUnparseable
                | FailureCode::NodeUnsupported
                | FailureCode::DiskBudgetExceeded
                | FailureCode::PlatformUnsupported
                | FailureCode::MetroOriginMismatch
                | FailureCode::PressNotRegistered
                | FailureCode::DevTargetMissing
                | FailureCode::BundleLoadFailed
                | FailureCode::CoreRefused
                | FailureCode::BlockStartMissing
                | FailureCode::DevRedbox
                | FailureCode::RequestFaultCountUnknown
                | FailureCode::RequestFaultLapsed
                | FailureCode::RequestFaultFetchUnknown
                | FailureCode::RequestFixtureInvalid
                | FailureCode::JevUnreachable
                | FailureCode::JevAuthFailed
                | FailureCode::JevRequestInvalid
                | FailureCode::GithubAuthUnavailable
                | FailureCode::PrHeadMoved
                | FailureCode::InstalledAppUnsupported
                | FailureCode::InstalledAppMissing
                | FailureCode::InstalledAppNotStandalone
                | FailureCode::InstalledAppVersionMismatch
                | FailureCode::ContinuationUnproven
                | FailureCode::NativeBuildRequired
                | FailureCode::AppFileUnsuitable
                | FailureCode::ContinuationInputsMissing
                | FailureCode::ContinuationInputsChanged
                | FailureCode::IosDeviceNotFound
                | FailureCode::IosDeviceStateUnknown
                | FailureCode::IosDeviceUnpaired
                | FailureCode::IosDeviceUnavailable
                | FailureCode::IosDeveloperModeOff
                | FailureCode::IosDeviceLocked
                | FailureCode::IosRunnerSigningFailed
                | FailureCode::IosAppProcessUnproven
                | FailureCode::IosOwnerPromptPresent
                | FailureCode::PlanNotNavigationOnly
                | FailureCode::NavigationOnlyDialog
                | FailureCode::InteractionPolicyViolation
                | FailureCode::MockScenarioUnsupported
                | FailureCode::MockProtocolUnavailable
                | FailureCode::MockRequestFaultConflict
                | FailureCode::MockScenarioProcessUnproven
                | FailureCode::MockScenarioUnconfirmed
                | FailureCode::MockScenarioLost
                | FailureCode::PackageManagerUnsupported
                | FailureCode::RegistryAuthNotListed
                | FailureCode::RegistryAuthWithheld
                | FailureCode::PnpmLaunchUnsupported
                | FailureCode::PnpmNodePinUnusable
        )
    }
}

// The last observed screen of a target-class step failure, as the core projected it under its privacy rules.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScreenNow {
    pub age_ms: u64,
    pub after_dispatch: bool,
    pub front: String,
    pub coverage: String,
    pub controls: Vec<ScreenControl>,
    pub counts: ControlCounts,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ScreenControl {
    pub role: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<OutputText>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<OutputText>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub primary: bool,
    pub enabled: bool,
    pub hittable: bool,
    pub offscreen: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ControlCounts {
    pub controls: u64,
    pub enabled: u64,
    pub hidden: u64,
}

// An earlier run that failed the same way on the same app, recorded revision and plan.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Repeat {
    pub previous_run_id: String,
    pub count: u64,
    pub same_recorded_revision: bool,
    // A same-subject run that passed after the repeated failure: a re-run can meet a different screen.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub passed_since: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Failure {
    pub phase: String,
    pub code: FailureCode,
    pub detail: OutputText,
    #[serde(
        default,
        deserialize_with = "deserialize_evidence",
        skip_serializing_if = "Vec::is_empty"
    )]
    pub evidence: Vec<OutputText>,
    // Where a kept process log is, never its lines.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub log: Option<LogPointer>,
    pub next_action: OutputText,
    // Failed or refused walk steps: the line and, for a target-class failure, its miss reason and screen.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub step: Option<u64>,
    // A step's miss reason, or the cause of a device refusal (`usb-unauthorized`, `device-locked`, ...).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subreason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub screen: Option<ScreenNow>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub suggestion: Option<OutputText>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repeat: Option<Repeat>,
    // Boxed so every Result<_, Failure> keeps its size.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recovery: Option<Box<FailureRecovery>>,
    // What ran out when a native build step was stopped for time.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<Box<LimitFacts>>,
    // The walker's typed cause of a failed step; it selects the words of an uncertain outcome.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub step_cause: Option<crate::core::StepCause>,
    // A refusal after the walk reached the app: how far it got, so the verdict never hides a changed app.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub progress: Option<crate::core::WalkProgress>,
    // Value-free facts of the app alert a step could not answer or close.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_alert: Option<AppAlertFacts>,
}

// Kinds, counts and gap words only, never a label, message or frame.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AppAlertFacts {
    pub kind: AppAlertKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub actions: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stack: Option<u64>,
    #[serde(default, deserialize_with = "known_alert_gaps")]
    pub missing: Vec<AppAlertGap>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum AppAlertKind {
    Alert,
    ActionSheet,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum AppAlertGap {
    Front,
    SingleAction,
    Acknowledgement,
    Outcome,
}

// A newer core's gap word is dropped, never a reason to refuse the ledger.
fn known_alert_gaps<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> Result<Vec<AppAlertGap>, D::Error> {
    let words: Vec<serde_json::Value> = serde::Deserialize::deserialize(d)?;
    Ok(words
        .into_iter()
        .filter_map(|word| serde_json::from_value(word).ok())
        .collect())
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LogPointer {
    pub file: OutputText,
    // The file's size when the failure was built; absent when it could not be read.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bytes: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LimitEnd {
    NoProgress,
    Window,
    CommandLimit,
}

// Fixed words and numbers only: never output, paths or values.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LimitFacts {
    pub phase: String,
    pub setting: String,
    pub limit_s: u64,
    pub window_s: u64,
    // Absent for prebuild, which has no progress rule.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub idle_s: Option<u64>,
    pub elapsed_s: u64,
    pub ended_by: LimitEnd,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_progress_age_s: Option<u64>,
    // Absent when no setting can help: the window was already the 7200 s maximum.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_limit_s: Option<u64>,
    // The limit was raised from this machine's earlier builds.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub learned: bool,
    // An npm app's manager, so the remedy names its own Expo CLI; absent for pnpm, whose facts keep their earlier
    // shape.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub manager: Option<crate::package_manager::Manager>,
}

impl LimitFacts {
    // What to do once the run's own cleanup has succeeded; never names a value that is not there.
    pub fn remedy(&self) -> String {
        match (self.ended_by, self.next_limit_s) {
            (LimitEnd::Window, Some(next)) => {
                format!("set deadlines.build_seconds to {next}, then run again")
            }
            (LimitEnd::Window, None) if self.phase == "expo_run_android" => format!("the window was already 7200 s and a higher deadlines.build_seconds cannot extend it: readiness was not confirmed within two hours on this machine; after cleanup, read the last lines of the build log for the step it stood on (when the log is withheld, run `{}` in the project yourself), fix that, then run again", match self.manager {
                None | Some(crate::package_manager::Manager::Pnpm) => "pnpm exec expo run:android",
                Some(crate::package_manager::Manager::Npm) => "node node_modules/expo/bin/cli run:android",
            }),
            (LimitEnd::Window, None) => "the build window was already 7200 s, so no setting helps: build the app with the project's own tools and hand QaReN the built app".into(),
            _ => "run again".into(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum FailureRecovery {
    Build(Recovery),
    Press(PressRecovery),
    Admission(AdmissionRecovery),
}

impl FailureRecovery {
    pub fn with_own_cleanup(self, run_id: &str) -> Self {
        match self {
            Self::Build(recovery) => Self::Build(recovery.with_own_cleanup(run_id)),
            Self::Press(recovery) => Self::Press(recovery),
            Self::Admission(recovery) => Self::Admission(recovery),
        }
    }
}

fn deserialize_evidence<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Vec<OutputText>, D::Error> {
    Vec::<String>::deserialize(deserializer).map(|notes| {
        notes
            .iter()
            .filter_map(|note| crate::core::AdmissionSummary::from_note(note))
            .map(|summary| OutputText::from_admission(&summary))
            .collect()
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RecoveryReason {
    BudgetExhausted,
    BuildBudgetExhausted,
    BuildProcessFailed,
    BuildTimeLimit,
    OwnershipUnresolved,
    PersistenceFailed,
    IdentityUnavailable,
    ForeignAdmissionUnresolved,
    CandidateDrifted,
    RunCancelled,
    GracefulPending,
    IdentityMismatch,
    IdentityUnknown,
    CommandIneligible,
    LeaseUnproven,
    OwnerUnproven,
    CoreUnproven,
    InventoryUnknown,
    DriverSurvived,
    GroupRemaining,
    HostRemaining,
    HostCleanupFailed,
    DriverExited,
    StorageFailed,
    PreviousPlanPress,
    DuplicateWaitTarget,
    ActionOutcomeUncertain,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RecoveryAction {
    WaitForHolder,
    #[serde(rename = "wait-owner")]
    WaitForOwner,
    CleanupSelf,
    RestoreStorage,
    RestoreProcessObservation,
    None,
    RetryCleanupAfterExit,
    CleanupOwnedRunner,
    RequestExactSimulatorShutdown,
    NativeRebuildNotApplicable,
    CleanupThenFreshPrepare,
    RetainAndReport,
    RepairRecordStorage,
    InspectLastObservedScreen,
    Rerun,
    CheckActionEffect,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RecoveryRung {
    pub rung: u8,
    pub applicable: bool,
    pub destroys_state: bool,
    pub requires_user_ok: bool,
    pub instruction: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub action: Option<RecoveryAction>,
}

// Foreign admission uses L0-L5; other recovery reasons retain their 1-based rungs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Recovery {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key: Option<String>,
    pub reason: RecoveryReason,
    pub next_rung: Option<u8>,
    pub action: RecoveryAction,
    pub automatic: bool,
    pub destroys_state: bool,
    pub requires_user_ok: bool,
    #[serde(default)]
    pub own_cleanup_required: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub own_run_id: Option<String>,
    pub ladder: Vec<RecoveryRung>,
}

const CANNOT_HELP: &str = "cannot help";

// After a step ended ACTION_OUTCOME_UNCERTAIN: fixed texts only, so nothing from the app or the plan reaches them.
pub(crate) const UNCERTAIN_REVIEW: &str = "review any available evidence without repeating the action, starting with this run's report.";
pub(crate) const UNCERTAIN_STOP: &str = "If you cannot establish whether the action took effect, leave the outcome unresolved and stop.";
pub(crate) const UNCERTAIN_RETAIN: &str = "leave the process, device and lease untouched. Report the recorded runner cleanup reason to the run or device owner.";
// A settled runner ladder's rungs that are not selected: descriptions, never instructions.
const RUNNER_NOT_SELECTED: [&str; 5] = [
    "not selected: a cleanup retry after the recorded driver exits",
    "not selected: an immediate cleanup of this run's runner",
    "not selected: a shutdown of this run's simulator",
    "not selected: a native rebuild, which cannot clear a surviving runner process",
    "not selected: cleanup and a fresh qaren prepare; a new qaren check or qaren pr starts the plan from its first step and can repeat an action that already took effect",
];

// The fixed words for the reason of a step that ended ACTION_OUTCOME_UNCERTAIN; None for any other subreason.
pub(crate) fn uncertain_words(subreason: &str) -> Option<&'static str> {
    Some(match subreason {
        "keyboard-visible" => "The device runner refused the tap because of the on-screen keyboard",
        "alert-blocked" => "An app alert was open over the gesture point and the device runner did not perform the drag",
        "dispatch-unconfirmed" => "QaReN could not confirm the outcome of the action",
        "context-unverified" => "QaReN could no longer validate the dispatch context after the action was authorized",
        "deadline-expired" => "The time allowed for the action ran out after it was authorized",
        "scroll-unverified" => "A scroll towards the target was not confirmed and the capture after it could not be used",
        "press-retry-screen-changed" => "The screen changed without proving the planned transition",
        "press-retry-target-changed" => "The original target changed without proving the planned transition",
        "press-retry-no-effect" => "No effect was observed within the window",
        "press-retry-keyboard-closed" => "Only the keyboard closed, because the scroll view around the control takes the first touch while it is open",
        "press-retry-evidence-unavailable" => "The observation window did not provide enough evidence",
        "unknown" => "QaReN recorded no classified reason for the uncertain outcome",
        _ => return None,
    })
}

// The plan edit an uncertain Tap's typed facts prove right, in front of the review; the ledger's own words never are.
pub(crate) fn uncertain_plan_edit(
    subreason: &str,
    cause: Option<crate::core::StepCause>,
) -> String {
    use crate::core::StepCause::{KeyboardClosedFirst, SavedLoginKeyboardClosedFirst};
    let edit = match (subreason, cause) {
        ("press-retry-keyboard-closed", _) =>
            "before this line, add a Tap on plain text in the same scroll view, such as a heading. For this run, ",
        (_, Some(KeyboardClosedFirst | SavedLoginKeyboardClosedFirst)) =>
            "if this line only closes the keyboard, delete it, or replace it with a Tap on plain text in the same scroll view, such as a heading, when the next step needs the keyboard closed. For this run, ",
        _ => return String::new(),
    };
    in_saved_login(cause, edit)
}

// Advice about a line of the saved login block says so: the failure's step is the plan line the login ran for.
pub(crate) fn in_saved_login(cause: Option<crate::core::StepCause>, advice: &str) -> String {
    use crate::core::StepCause::{SavedLogin, SavedLoginKeyboardClosedFirst};
    match cause {
        Some(SavedLogin | SavedLoginKeyboardClosedFirst) => format!("in the saved login block: {advice}"),
        _ => advice.to_string(),
    }
}

// The words for an uncertain step, in Hide the keyboard's own terms when the walker typed it so.
pub(crate) fn uncertain_words_for(
    subreason: &str,
    cause: Option<crate::core::StepCause>,
) -> Option<&'static str> {
    if cause == Some(crate::core::StepCause::KeyboardHide) {
        return Some(match subreason {
            "keyboard-visible" => "Hide the keyboard may have acted, and the keyboard was still shown afterwards",
            "deadline-expired" => "Hide the keyboard may have acted, and the time allowed ran out before the keyboard was proven hidden",
            "context-unverified" => "Hide the keyboard may have acted, and QaReN could no longer prove the same app in front afterwards",
            "app-process-changed" => "Hide the keyboard may have acted, and the original app process changed or stopped",
            _ => return uncertain_words(subreason),
        });
    }
    uncertain_words(subreason)
}

impl From<RecoveryReason> for Recovery {
    fn from(reason: RecoveryReason) -> Self {
        use RecoveryReason::*;
        let cleanup = "run qaren cleanup <own-run-id> --json, then prepare again";
        let (retry, rebuild, last): (&str, Option<&str>, &str) = match reason {
            BudgetExhausted => (
                "wait for the holding run, or re-run once later",
                None,
                "only if the holder is proven dead: run its qaren cleanup from its own home (its resources only), then prepare again",
            ),
            BuildBudgetExhausted | BuildProcessFailed => (
                "do not repeat a build that exhausted its budget or failed to compile",
                Some("rebuild only after correcting the reported build prerequisite"),
                cleanup,
            ),
            OwnershipUnresolved | PersistenceFailed => (
                "re-observe only within the remaining budget",
                None,
                "restore writable run storage and process observation, then run qaren cleanup <own-run-id> --json and prepare again; keep unproven resources",
            ),
            IdentityUnavailable => (
                "restore process identity observation, then re-run",
                None,
                cleanup,
            ),
            CandidateDrifted => (
                "do not rebuild an unstable candidate",
                Some("rebuild only after a stable candidate is selected"),
                "run qaren cleanup <own-run-id> --json, then prepare again on a stable checkout",
            ),
            RunCancelled => ("re-run when ready; nothing resumes automatically", None, cleanup),
            ForeignAdmissionUnresolved => return Self::foreign_admission(),
            PreviousPlanPress => return Self::previous_plan_press(),
            DuplicateWaitTarget => return Self::duplicate_wait_target(),
            ActionOutcomeUncertain => return Self::action_uncertain(None),
            BuildTimeLimit => return Self::build_time_limit("run again"),
            _ => return Self::ios_runner(reason, "<run-id>", false, false, false),
        };
        let first_applicable = matches!(reason, BudgetExhausted | IdentityUnavailable);
        let ladder = vec![
            RecoveryRung::step(1, first_applicable, false, retry),
            RecoveryRung::step(2, false, false, CANNOT_HELP),
            RecoveryRung::step(3, false, false, CANNOT_HELP),
            RecoveryRung::step(4, rebuild.is_some(), true, rebuild.unwrap_or(CANNOT_HELP)),
            RecoveryRung::step(5, reason != RunCancelled, true, last),
        ];
        let (next_rung, action) = match reason {
            BudgetExhausted => (Some(1), RecoveryAction::WaitForHolder),
            IdentityUnavailable => (Some(1), RecoveryAction::RestoreProcessObservation),
            ForeignAdmissionUnresolved => unreachable!("foreign admission has a dedicated ladder"),
            OwnershipUnresolved | PersistenceFailed => (Some(5), RecoveryAction::RestoreStorage),
            BuildBudgetExhausted | BuildProcessFailed | CandidateDrifted => {
                (Some(5), RecoveryAction::CleanupSelf)
            }
            RunCancelled => (None, RecoveryAction::None),
            _ => unreachable!("runner recovery returned above"),
        };
        let destructive = next_rung == Some(5);
        Recovery {
            key: None,
            reason,
            next_rung,
            action,
            automatic: false,
            destroys_state: destructive,
            requires_user_ok: destructive,
            own_cleanup_required: false,
            own_run_id: None,
            ladder,
        }
    }
}

fn repair_storage_step(run_id: &str) -> String {
    format!("Check that this run's record storage is writable, restore it if needed, then rerun qaren cleanup {run_id} --json once; do not remove its lease manually.")
}

impl Recovery {
    pub fn new(recovery: impl Into<Self>) -> Self {
        recovery.into()
    }

    pub fn ios_runner(
        reason: RecoveryReason,
        run_id: &str,
        destroys_state: bool,
        needs_user_ok: bool,
        borrowed: bool,
    ) -> Self {
        use RecoveryAction::*;
        let shutdown = reason == RecoveryReason::HostCleanupFailed;
        let storage = reason == RecoveryReason::StorageFailed;
        let instructions = [
            if storage {
                repair_storage_step(run_id)
            } else {
                format!("After the recorded driver exits, run qaren cleanup {run_id} --json once; if it remains live, continue to runner recovery.")
            },
            format!("Run qaren cleanup {run_id} --json; it can stop this run's proven runner driver and matching simulator hosts. If cleanup refuses, follow its next_action."),
            format!("Request shutdown of only this run's simulator, then run qaren cleanup {run_id} --json; obtain user approval first if the simulator is lent.{}", if shutdown { "" } else { " This step is unavailable: there is no supported standalone shutdown command." }),
            "Do not rebuild native code to clear a surviving runner process.".into(),
            format!("After owned resources are proven absent, run qaren cleanup {run_id} --json, then a fresh qaren prepare for the scenario; if cleanup still refuses, stop and report retained resources."),
        ];
        let (next_rung, action) = match reason {
            RecoveryReason::HostCleanupFailed => (Some(3), RequestExactSimulatorShutdown),
            RecoveryReason::GracefulPending => (Some(2), CleanupOwnedRunner),
            RecoveryReason::DriverExited => (Some(1), RetryCleanupAfterExit),
            RecoveryReason::StorageFailed => (Some(1), RepairRecordStorage),
            _ => (Option::None, RetainAndReport),
        };
        let actions = [
            if storage {
                RepairRecordStorage
            } else {
                RetryCleanupAfterExit
            },
            CleanupOwnedRunner,
            RequestExactSimulatorShutdown,
            NativeRebuildNotApplicable,
            CleanupThenFreshPrepare,
        ];
        let ladder = instructions
            .into_iter()
            .enumerate()
            .map(|(i, instruction)| {
                let rung = i as u8 + 1;
                let applicable = next_rung == Some(rung);
                RecoveryRung {
                    rung,
                    applicable,
                    instruction,
                    action: Some(actions[i]),
                    destroys_state: matches!(rung, 3 | 5)
                        || (destroys_state && matches!(rung, 1 | 2)),
                    requires_user_ok: rung == 5
                        || (rung == 3 && borrowed)
                        || (needs_user_ok && matches!(rung, 1 | 2)),
                }
            })
            .collect();
        Self {
            key: Some("ios_runner_cleanup".into()),
            reason,
            next_rung,
            action,
            automatic: false,
            destroys_state: shutdown || (next_rung.is_some() && destroys_state),
            requires_user_ok: (shutdown && borrowed) || (next_rung.is_some() && needs_user_ok),
            own_cleanup_required: true,
            own_run_id: Option::None,
            ladder,
        }
    }

    pub fn runner_next_action(&self, run_id: &str) -> String {
        match self.action {
            RecoveryAction::RepairRecordStorage => repair_storage_step(run_id),
            RecoveryAction::RetainAndReport => "Leave the process, device and lease untouched; report the missing ownership proof and request the owning run or device owner to resolve it.".into(),
            _ => self.next_rung.and_then(|rung| self.ladder.iter().find(|step| step.rung == rung))
                .map(|step| step.instruction.clone()).unwrap_or_default(),
        }
    }

    // A build stopped for time broke nothing: after its own cleanup, running again is safe.
    pub fn build_time_limit(remedy: &str) -> Self {
        let first = format!("after `qaren cleanup <own-run-id> --json` has succeeded: {remedy}");
        let mut rerun = RecoveryRung::step(1, true, false, &first);
        rerun.action = Some(RecoveryAction::Rerun);
        Self {
            key: None,
            reason: RecoveryReason::BuildTimeLimit,
            next_rung: Some(1),
            action: RecoveryAction::Rerun,
            automatic: false,
            destroys_state: false,
            requires_user_ok: false,
            own_cleanup_required: false,
            own_run_id: None,
            ladder: vec![
                rerun,
                RecoveryRung::step(2, false, false, CANNOT_HELP),
                RecoveryRung::step(3, false, false, CANNOT_HELP),
                RecoveryRung::step(4, false, false, CANNOT_HELP),
                RecoveryRung::step(
                    5,
                    true,
                    true,
                    "run qaren cleanup <own-run-id> --json, then prepare again",
                ),
            ],
        }
    }

    fn inspect_last_screen(reason: RecoveryReason, ladder: Vec<RecoveryRung>) -> Self {
        Self {
            key: None,
            reason,
            next_rung: None,
            action: RecoveryAction::InspectLastObservedScreen,
            automatic: false,
            destroys_state: false,
            requires_user_ok: false,
            own_cleanup_required: false,
            own_run_id: None,
            ladder,
        }
    }

    // A screen observed after the plan's own press: inspect it first; no reset is indicated.
    fn previous_plan_press() -> Self {
        Self::inspect_last_screen(
            RecoveryReason::PreviousPlanPress,
            vec![
                RecoveryRung::step(1, false, false, "inspect the last observed screen before retrying"),
                RecoveryRung::step(2, false, false, "no restart of the app, Metro or the runner is indicated by this observation"),
                RecoveryRung::step(3, false, false, "no device restart is indicated by this observation"),
                RecoveryRung::step(4, false, false, "no native rebuild is indicated by this observation"),
                RecoveryRung::step(5, false, false, "no cleanup or fresh prepare is indicated by this observation"),
            ],
        )
    }

    fn duplicate_wait_target() -> Self {
        Self::inspect_last_screen(
            RecoveryReason::DuplicateWaitTarget,
            vec![
                RecoveryRung::step(1, false, false, "choose a unique target before re-running the plan"),
                RecoveryRung::step(2, false, false, "restarting the app, Metro or the runner cannot disambiguate a shared identifier"),
                RecoveryRung::step(3, false, false, "no device restart is indicated by the shared identifier"),
                RecoveryRung::step(4, false, false, "no native rebuild is indicated by the shared identifier"),
                RecoveryRung::step(5, false, false, "the shared identifier does not call for cleanup and a fresh prepare"),
            ],
        )
    }

    // An uncertain step selects no rung; the review is the action. `owed_by` names the run when it still owes its own cleanup.
    pub fn action_uncertain(owed_by: Option<&str>) -> Self {
        let last = if owed_by.is_some() {
            "this failure reason alone does not select cleanup and a fresh qaren prepare; the cleanup this run owes is a separate obligation, named in next_action"
        } else {
            "this failure reason alone does not select cleanup and a fresh qaren prepare; this run's teardown was clean"
        };
        Self {
            key: None,
            reason: RecoveryReason::ActionOutcomeUncertain,
            next_rung: None,
            action: RecoveryAction::CheckActionEffect,
            automatic: false,
            destroys_state: false,
            requires_user_ok: false,
            own_cleanup_required: owed_by.is_some(),
            own_run_id: owed_by.map(str::to_string),
            ladder: vec![
                RecoveryRung::step(1, false, false, "a retry is not selected: a new qaren check or qaren pr starts the plan from its first step and can repeat an action that already took effect"),
                RecoveryRung::step(2, false, false, "this failure reason alone does not select a restart of the app, Metro or the runner"),
                RecoveryRung::step(3, false, false, "this failure reason alone does not select a device restart"),
                RecoveryRung::step(4, false, false, "this failure reason alone does not select a native rebuild"),
                RecoveryRung::step(5, false, false, last),
            ],
        }
    }

    // A runner recovery settled for an uncertain step: its reason and selection stay; the selected rung (if any)
    // is the only instruction and carries the object's flags; every other rung only says it is not selected.
    pub fn uncertain_runner(reason: RecoveryReason, selected: Option<RecoveryRung>, run_id: &str) -> Self {
        let ladder = (1..=5u8)
            .map(|rung| match &selected {
                Some(step) if step.rung == rung => step.clone(),
                _ => RecoveryRung::step(rung, false, false, RUNNER_NOT_SELECTED[usize::from(rung) - 1]),
            })
            .collect();
        Self {
            key: Some("ios_runner_cleanup".into()),
            reason,
            next_rung: selected.as_ref().map(|step| step.rung),
            action: selected
                .as_ref()
                .and_then(|step| step.action)
                .unwrap_or(RecoveryAction::RetainAndReport),
            automatic: false,
            destroys_state: selected.as_ref().is_some_and(|step| step.destroys_state),
            requires_user_ok: selected.as_ref().is_some_and(|step| step.requires_user_ok),
            own_cleanup_required: true,
            own_run_id: selected.as_ref().map(|_| run_id.to_string()),
            ladder,
        }
    }

    fn foreign_admission() -> Self {
        Self {
            key: None,
            reason: RecoveryReason::ForeignAdmissionUnresolved,
            next_rung: Some(0),
            action: RecoveryAction::WaitForOwner,
            automatic: false,
            destroys_state: false,
            requires_user_ok: false,
            own_cleanup_required: false,
            own_run_id: None,
            ladder: vec![
                RecoveryRung::step(0, true, false, "bounded re-probe exhausted or ineligible; wait for the foreign process owner to finish, then re-run; do not signal or adopt it"),
                RecoveryRung::step(1, false, false, "restarting this run's app, Metro or runner cannot prove a foreign process clear"),
                RecoveryRung::step(2, false, false, "restarting the selected device cannot resolve foreign process identity"),
                RecoveryRung::step(3, false, false, "rebuilding native code cannot resolve foreign process identity"),
                RecoveryRung::step(4, false, false, "own cleanup cannot clear foreign state"),
                RecoveryRung::step(5, true, true, "only after foreign state is independently clear: qaren cleanup <own-run-id> --json; require every owned leg resolved, then qaren prepare <scenario> --device <device> --json and clean that recovery run before retrying; a fresh install needs separate authorization and user approval for app-data loss"),
            ],
        }
    }

    // A run that still owns resources must clean them up itself; a cancelled run's next step becomes that cleanup.
    pub fn with_own_cleanup(mut self, run_id: &str) -> Self {
        self.own_cleanup_required = true;
        self.own_run_id = Some(run_id.to_string());
        if self.reason == RecoveryReason::RunCancelled {
            self.next_rung = Some(5);
            self.action = RecoveryAction::CleanupSelf;
            self.destroys_state = true;
            self.requires_user_ok = true;
            if let Some(last) = self.ladder.last_mut() {
                *last = RecoveryRung::step(5, true, true, &last.instruction);
            }
        }
        self
    }
}

impl RecoveryRung {
    fn step(rung: u8, applicable: bool, destroys_state: bool, instruction: &str) -> Self {
        RecoveryRung {
            rung,
            applicable,
            destroys_state: applicable && destroys_state,
            requires_user_ok: applicable && destroys_state,
            instruction: instruction.to_string(),
            action: None,
        }
    }
}

impl Failure {
    pub fn new(
        phase: &str,
        code: FailureCode,
        detail: impl Into<String>,
        next_action: impl Into<String>,
    ) -> Self {
        Failure {
            phase: phase.to_string(),
            code,
            detail: OutputText::from_output(&detail.into()),
            evidence: Vec::new(),
            log: None,
            next_action: OutputText::from_output(&next_action.into()),
            step: None,
            subreason: None,
            screen: None,
            suggestion: None,
            repeat: None,
            recovery: None,
            limit: None,
            step_cause: None,
            progress: None,
            app_alert: None,
        }
    }

    // The progress sentence closes the detail, so a reader of the detail alone still learns it.
    pub fn with_walk_progress(mut self, progress: crate::core::WalkProgress) -> Self {
        let detail = self.detail.as_str().trim_end();
        let stop = if detail.ends_with(['.', '!', '?']) {
            ""
        } else {
            "."
        };
        self.detail =
            OutputText::from_output(&format!("{detail}{stop} {}", progress.sentence()));
        self.progress = Some(progress);
        self
    }

    // A cut for time: its facts and the re-run recovery travel together.
    pub fn with_limit(mut self, facts: LimitFacts) -> Self {
        self.recovery = Some(Box::new(FailureRecovery::Build(
            Recovery::build_time_limit(&facts.remedy()),
        )));
        self.limit = Some(Box::new(facts));
        self
    }

    pub fn with_recovery(mut self, reason: impl Into<Recovery>) -> Self {
        self.recovery = Some(Box::new(FailureRecovery::Build(Recovery::new(reason))));
        self
    }

    pub fn build_recovery(&self) -> Option<&Recovery> {
        match self.recovery.as_deref() {
            Some(FailureRecovery::Build(recovery)) => Some(recovery),
            _ => None,
        }
    }

    pub fn with_admission_recovery(
        mut self,
        cause: AdmissionCause,
        facts: Option<AdmissionFacts>,
    ) -> Self {
        self.next_action = OutputText::from_output(cause.action().1);
        self.recovery = Some(Box::new(FailureRecovery::Admission(
            AdmissionRecovery::new(cause, facts),
        )));
        self
    }

    pub fn core_refusal_next_action(code: &str) -> &'static str {
        match code {
            "KEYBOARD_ENTER_UNAVAILABLE" | "KEYBOARD_PLATFORM_UNSUPPORTED" => {
                "Tap the app's own submit control."
            }
            "REQUEST_FAULT_PLATFORM_UNSUPPORTED" =>
                "run the plan on an iOS simulator, or remove its request fault steps",
            "REQUEST_FAULT_UNAVAILABLE" =>
                "run the plan against a development build with Metro (not --installed-app), or remove its request fault steps; if a development build refused, re-run once and report the code with the run id if it repeats",
            "REQUEST_FAULT_COUNT_UNKNOWN" =>
                "re-run the plan and keep the app from reloading during the walk (saving its source or reloading Metro restarts its JavaScript) and its debugger connection open until the walk ends; QaReN stops rather than guess how many requests a next request fault rule shaped",
            "REQUEST_FAULT_FETCH_UNKNOWN" =>
                "a request that a request fault rule matched, or may have matched, went through the app's own fetch wrapper (such as a mock or monitoring layer in place of the global fetch) without its fault and may have taken effect (a save may have been stored); check the app's data for such a change before you re-run, then turn that wrapper off in the development build, send the request with XMLHttpRequest, or remove the step; QaReN cannot tell which fetch the wrapper forwards to and stops rather than shape the request by a guess",
            "REQUEST_FAULT_LAPSED" =>
                "QaReN could not renew its request fault rules for over 8 seconds, so any request the app made then went out without its fault and may have taken effect (a save may have been stored); check the app's data for such a change before you re-run, then re-run with the app in the foreground, Metro running and its debugger connection steady until the walk ends",
            "DEV_MENU_HIDE_UNVERIFIED_READ_FAILED" | "DEV_MENU_HIDE_UNVERIFIED_EVALUATE_TIMEOUT" =>
                "re-run once without --fresh-install or --restart-device; if build work is active, wait for it to finish first",
            "DEV_MENU_HIDE_UNVERIFIED_NOT_HIDDEN" | "DEV_MENU_HIDE_UNVERIFIED_EVALUATE_FAILED" =>
                "re-run once without --fresh-install; if it persists, report the value-free refusal",
            "DEV_MENU_HIDE_UNVERIFIED_NO_HIDE_METHOD" =>
                "re-run once without --fresh-install or --restart-device; if it refuses again, open the app's dev menu on this install and switch the tools button off (it stays off), then re-run",
            // A development error overlay: the cause decides whether a restart may help.
            "DEV_REDBOX_REPEATED"
            | "DEV_REDBOX_DISMISS_FAILED"
            | "DEV_REDBOX_NO_SAFE_DISMISS"
            | "DEV_REDBOX_CLEARANCE_UNPROVEN" => "restart_app_from_plan_start",
            "DEV_REDBOX_ACTION_UNCERTAIN" => "inspect_app_error_before_rerun",
            // Replacement could not complete; manual removal requires the user's device coordination.
            "RUNNER_INSTALL_BLOCKED" =>
                "QaReN could not replace its own runner apps on the device (adb's reason is in the detail); only if nothing else is using the device, remove them with `adb -s <serial> uninstall dev.lykhoyda.qaren.androidrunner` and the same for `dev.lykhoyda.qaren.androidrunner.test`, then re-run",
            // The packaged runner pair is the only one an installed runtime may install.
            "ANDROID_RUNNER_ARTIFACT_UNAVAILABLE" =>
                "this QaReN runtime's packaged Android runner apps are missing or changed, and QaReN does not rebuild them; reinstall this QaReN release, or extract the verified tarball again into a new directory, then re-run. Do not edit or replace the APK files or their recorded hashes",
            // A source build or checkout builds QaReN's own runner before the attach clock; the app is not involved.
            "ANDROID_RUNNER_BUILD_FAILED" =>
                "QaReN could not build its own Android runner from source; Gradle's reason is in the detail. Check that a JDK 17 is installed (JAVA_HOME or PATH) and that the Android SDK is found (ANDROID_HOME), then re-run. The app and plan are not the cause",
            "ANDROID_RUNNER_BUILD_TIMEOUT" =>
                "QaReN's own Android runner build stopped at its bound before the app was attached; the detail names the bound, the time spent and the last Gradle step. Re-run once: Gradle keeps what it downloaded and compiled, so the next build is shorter. If it stops again at the 600 s ceiling, report the code with the run id. If it stopped at the walk reserve, give the run the walk budget the detail suggests (QAREN_WALK_SECONDS), or lower deadlines.attach_seconds in .qaren/config.yaml. The app and plan are not the cause",
            // The device's own memory, never the host's: the emulator's size is the user's to change.
            "ANDROID_DEVICE_LOW_MEMORY" =>
                "give the Android device more memory, then re-run: start the emulator with -memory 8192, or set hw.ramSize=8192 in its AVD's config.ini and cold boot it (a large development build can need 8 GB); on a phone, close other apps first. More memory on the machine running QaReN does not help",
            // The device's own prompt: QaReN answers "Don't send" only; the detail says why it did not.
            "ANDROID_PLAY_PROTECT_PROMPT" =>
                "QaReN answers the Google Play Protect prompt that holds its runner install with \"Don't send\" only, and the detail says why it did not this time; re-run once; if it refuses again, report the code with the run id. QaReN never sends the app, presses no other control and changes no Play Protect setting",
            "ANDROID_WALK_PLAY_PROTECT_IN_FRONT" =>
                "Run qaren check again once the app can stay in front and repeating earlier steps is safe. If it recurs, report the code and run id.",
            // Android's own dialog about a stuck process; core_refusal_next_action_for tells the app's own apart.
            "ANDROID_WALK_NOT_RESPONDING_IN_FRONT" =>
                "Android's own \"isn't responding\" dialog is in front of the app, and QaReN never answers it. Press Wait on the device, in every such dialog, and check that none comes back; then run again. If one comes back on an emulator, stop other heavy work on the computer or restart the emulator first.",
            "ANDROID_WALK_SYSTEM_DIALOG_IN_FRONT" =>
                "Resolve the system dialog on the device. Run again when the app is in front.",
            "ANDROID_WALK_OTHER_APP_IN_FRONT" =>
                "Bring the app under test to the front, then run again.",
            "ANDROID_WALK_LAUNCHER_IN_FRONT" =>
                "Open the app under test from the Android launcher, then run again.",
            "ANDROID_APP_NOT_READY" =>
                "QaReN opened the app and kept trying to read it, but its screen never became readable. QaReN's runner is not the cause. Look at the device: if the app is still starting, wait until its first screen is up, then run again; on an emulator that has just started, stop other heavy work on the computer first. If the app stays stuck there, look for what blocks its main thread while it starts.",
            // AI-523: the code carries the cause, so the ladder holds when a private run withholds the message.
            "RN_FAST_RUNNER_START_TIMEOUT" =>
                "QaReN's own iOS runner did not finish starting in this run, after one restart when the attach budget had room for it; the app and the plan are not the cause. Next rungs, in order: re-run once (the new run starts the runner fresh; if the interrupted start is still exiting, the new run finishes this run's cleanup first or reports DEVICE_BUSY until it has exited); if it repeats on a busy machine, raise deadlines.attach_seconds in .qaren/config.yaml (the user's setting) so a slow start keeps more time; if it repeats on an idle machine or after that, restart the simulator (this ends the app's session and any unsaved app state, so ask the user first); rebuilding the app does not help a slow runner start; then run qaren cleanup with this run's id and a fresh qaren prepare (this also restarts the app; ask the user first)",
            "INSTALLED_APP_OPEN_TIMEOUT" =>
                "re-run once: a first start on a device builds or downloads QaReN's runner, and a later start is faster; if it repeats, report the code with the run id",
            "INSTALLED_APP_PROCESS_UNPROVEN" =>
                "start the app by hand on the device and check that it stays open, then re-run: installed-app mode needs the launched app to keep running",
            "INSTALLED_APP_BIND_FAILED" | "INSTALLED_APP_READ_FAILED" =>
                "re-run once; if it repeats, report the code with the run id: QaReN's runner could not read the installed app",
            "IOS_RUNNER_SIGNING_FAILED" =>
                "check that Xcode is signed in to an account in the team passed with --team or ios.device.team, and that the team may provision this iPhone, then re-run",
            "IOS_OWNER_PROMPT_PRESENT" =>
                "a system prompt is open on the iPhone and QaReN never answers one; answer it on the phone yourself, then re-run",
            "PLAN_NOT_NAVIGATION_ONLY" =>
                "remove the plan lines navigation-only mode does not run, then re-run",
            "NAVIGATION_ONLY_DIALOG" =>
                "answer the dialog on the device by hand, then re-run",
            "SYSTEM_ALERT_UNREADABLE" =>
                "the touch the prompt stopped was not sent, but earlier touches may have changed the app; look at the prompt on the simulator, answer it there, then re-run; if it repeats, report the code with the run id",
            "INTERACTION_POLICY_VIOLATION" =>
                "report the code and run ID; this is a QaReN defect",
            "NATIVE_SNAPSHOT_INCOMPLETE" =>
                "QaReN could not prove it read the whole screen. Report the run id with the available snapshot detail.",
            // Authored Hide the keyboard: each refusal is decided before anything was sent.
            "KEYBOARD_RUNNER_PAIR_REQUIRED" =>
                "Hide the keyboard needs the QaReN Android runner apps that ship with this QaReN version; an older or different runner pair is never used for it. Install this QaReN release's own runner apps on the device, then re-run.",
            // A Double tap line: nothing was sent when it is unsupported; one tap may have landed when unconfirmed.
            // Android's own refusal is chosen by its fixed message in core_refusal_next_action_for.
            "DOUBLE_TAP_UNSUPPORTED" =>
                "Nothing was tapped. Double tap needs an app control QaReN can locate on screen by its testID or label; a keyboard key or a text-only target cannot be double-tapped. Point the line at the app's own control, then re-run.",
            "DOUBLE_TAP_UNCONFIRMED" =>
                "QaReN's runner did not confirm both taps of the double tap, so the app may have received one tap. Re-run once the app is back in its starting state; if it repeats, report the code with the run id.",
            // An Open link line. The not-sent, other-app and asked-late cases are chosen by their fixed messages in core_refusal_next_action_for.
            "LINK_SCHEME_NOT_REGISTERED" =>
                "Nothing was sent. Check the link's scheme in the plan line; if it is right, build and install a version of the app that registers this scheme, then re-run.",
            "LINK_SCHEME_UNREADABLE" =>
                "Nothing was sent. Check that the simulator or device is still running with the app installed, then re-run once; if it repeats, report the code with the run id.",
            "LINK_WARM_UNSUPPORTED" =>
                "Nothing was sent. Use an iOS development build on Expo SDK 56 or newer with its packages installed, or test an installed release build with --installed-app.",
            "LINK_NOT_DELIVERED" =>
                "Close anything in front of the app, bring the app back to the plan's starting state, then re-run. If it repeats, open the link by hand on the same device to see what comes in front.",
            "KEYBOARD_HIDE_UNAVAILABLE" =>
                "Nothing was sent. Make sure the app under test is in front with its keyboard open and nothing above it, then re-run. If it repeats, tap a control in the app that closes the keyboard.",
            // A Sign or Draw on line: strokes already sent are never sent again.
            "DRAW_NOT_REGISTERED" =>
                "Every stroke reached the drawing area but no ink appeared. Check that the area accepts drawing by touch, then re-run.",
            "DRAW_SURFACE_CHANGED" =>
                "The drawing area changed while QaReN drew, so it sent no more strokes. Make sure the area is open and settled before the line, then re-run.",
            "DRAW_AREA_TOO_SMALL" =>
                "Nothing was sent. Name a drawing area with at least 40x20 points free of controls and the screen edges, then re-run.",
            "DRAW_PROOF_UNAVAILABLE" =>
                "QaReN could not picture the drawing area, so the ink is unproven; the app is not the cause. Re-run once; if it repeats, report the code with the run id.",
            "DRAW_NOT_PROVEN" =>
                "Screenshots are withheld in this run, so the drawing needs a later step to prove it. Follow the line with a step that only works once it is drawn, such as Tap \"Continue\" or a check, then re-run.",
            _ => "resolve the refusal, then re-run",
        }
    }

    // A Sign or Draw on refusal whose value-free subreason names a more exact next step. `hide_runs`: Hide the keyboard
    // runs only on Android with the debugger connection, so nowhere else may a step be told to hide it. Nor may one of a
    // saved login block, which QaReN no longer replays once it holds that line.
    pub fn draw_refusal_next_action(
        code: &str,
        seen: Option<&crate::core::LedgerFailure>,
        hide_runs: bool,
    ) -> Option<&'static str> {
        let seen = seen?;
        let hide_runs = hide_runs && seen.cause != Some(crate::core::StepCause::SavedLogin);
        match (code, seen.subreason.as_deref()?) {
            ("DRAW_SURFACE_CHANGED", "front-changed") => Some(
                "Another view came in front of the drawing area while QaReN drew, so it sent no more strokes. Add a step that opens the drawing area and waits for it before the line, then re-run.",
            ),
            ("DRAW_SURFACE_CHANGED", "surface-moved") => Some(
                "The drawing area moved while QaReN drew, so it sent no more strokes. Add a step that waits for the screen to settle before the line, then re-run.",
            ),
            ("DRAW_SURFACE_CHANGED", "blocker-on-path") => Some(
                "Another view, a control, a prompt or the keyboard came over the remaining strokes while QaReN drew, so it sent no more strokes. Add a step that waits for the area's prompt to settle or clears what covers the area before the line, or name a drawing area without controls inside it, then re-run.",
            ),
            ("DRAW_SURFACE_CHANGED", "cover-unproven") => Some(
                "QaReN could no longer prove that nothing lies over the drawing area, so it sent no more strokes. Close any sheet, message or overlay over the area, give the area a testID of its own, or run a development build of the app, then re-run.",
            ),
            ("DRAW_AREA_TOO_SMALL", "cover-unproven") => Some(
                "Nothing was sent: QaReN could not prove that nothing lies over the drawing area. Close any sheet, message or overlay over the area, give the area a testID of its own, or run a development build of the app, then re-run.",
            ),
            ("DRAW_PROOF_UNAVAILABLE", "layout-unread") => Some(
                "QaReN could not read from React what lies over the drawing area, so it sent no more strokes; the app is not the cause. Re-run once; if it repeats, report the code with the run id.",
            ),
            ("DRAW_PROOF_UNAVAILABLE", "contents-moved") => Some(
                "The keyboard, a prompt or other contents of the drawing area moved or came into view over the drawn part after the strokes, so its pictures cannot prove ink. Add a step that waits for the area to settle before the line, or name an area the keyboard does not cover, then re-run.",
            ),
            ("DRAW_AREA_TOO_SMALL", "keyboard") if hide_runs => Some(
                "Nothing was sent: the keyboard covers too much of the drawing area. Add a step that hides the keyboard before the line, then re-run.",
            ),
            ("DRAW_AREA_TOO_SMALL", "keyboard") => Some(
                "Nothing was sent: the keyboard covers too much of the drawing area. If the area is ready and the order still tests the same thing, move the drawing and its check before the keyboard opens. Otherwise, before the line, tap a control QaReN can press with the keyboard open to close it, or tap plain text if that closes it in your app. Then re-run.",
            ),
            ("DRAW_AREA_TOO_SMALL", "keyboard-and-others") => Some(
                "Nothing was sent: the keyboard covers the drawing area. If the area is ready and the order still tests the same thing, move the drawing and its check before the keyboard opens. Otherwise, before the line, tap a control QaReN can press with the keyboard open to close it, or tap plain text if that closes it in your app. Then re-run. If the area is still too small, remove what else the refusal names or name a larger area.",
            ),
            ("DRAW_AREA_TOO_SMALL", "keyboard-unplaced") => Some(
                "Nothing was sent: the keyboard is open, and QaReN cannot tell which part of the screen it covers. If the area is ready and the order still tests the same thing, move the drawing and its check before the keyboard opens. Otherwise, before the line, tap a control QaReN can press with the keyboard open to close it, or tap plain text if that closes it in your app. Then re-run.",
            ),
            _ => None,
        }
    }

    // A Hide the keyboard line's refusal, chosen by the walker's typed step cause: these codes are
    // shared with other steps, whose own advice stays as it is.
    pub fn keyboard_hide_refusal_next_action(code: &str, message: &str) -> &'static str {
        match code {
            "KEYBOARD_PLATFORM_UNSUPPORTED" =>
                "Hide the keyboard runs on Android only. On iOS, tap a control QaReN can press with the keyboard open to close it, or tap plain text, such as a heading, if that closes it in your app.",
            "ACTION_CONTEXT_CHANGED" =>
                "Nothing was sent. Bring the app under test to the front on the same device, then re-run.",
            _ => Self::core_refusal_next_action_for(code, message),
        }
    }

    pub fn android_installed_open_next_action(code: &str, android: bool) -> Option<&'static str> {
        (android && code == "INSTALLED_APP_OPEN_TIMEOUT")
            .then_some(INSTALLED_APP_ANDROID_OPEN_TIMEOUT_NEXT)
    }

    pub fn play_protect_opt_out_next_action(code: &str) -> Option<&'static str> {
        match code {
            "ANDROID_PLAY_PROTECT_PROMPT" => Some("Auto-decline is disabled. Resolve the Google Play Protect prompt on the device, then run qaren check again."),
            "ANDROID_WALK_PLAY_PROTECT_IN_FRONT" => Some("Auto-decline is disabled. Resolve the Google Play Protect prompt on the device. Run qaren check again only when the app can stay in front and repeating earlier steps is safe."),
            _ => None,
        }
    }

    // QaReN's own runner, never the app or the plan: the next rung after a run's own walk-time
    // restart, without overriding open-time runner-start refusals that share these codes.
    pub fn core_refusal_next_action_for(code: &str, message: &str) -> &'static str {
        // The core's LOGIN_DRAW_NOT_PROVEN prefix: the drawing is in the saved login block.
        if code == "DRAW_NOT_PROVEN" && message.starts_with("in the saved login block, line ") {
            return LOGIN_DRAW_NOT_PROVEN_NEXT;
        }
        if code == "LINK_NOT_DELIVERED" && message.contains(LINK_NOT_SENT_REASON) {
            return LINK_NOT_SENT_NEXT;
        }
        if code == "LINK_NOT_DELIVERED" && message.contains(LINK_OTHER_APP_REASON) {
            return LINK_OTHER_APP_NEXT;
        }
        if code == "LINK_NOT_DELIVERED" && message.contains(LINK_ASKED_LATE_REASON) {
            return LINK_ASKED_LATE_NEXT;
        }
        if code == "REQUEST_FAULT_FETCH_UNKNOWN" && message.contains(REQUEST_FAULT_OPTIONS_REASON) {
            return REQUEST_FAULT_OPTIONS_NEXT;
        }
        if code == "REQUEST_FAULT_UNAVAILABLE" {
            let late = |(reason, _): &&(&str, &str)| message.contains(reason);
            if let Some((_, next)) = REQUEST_FAULT_LATE_NEXT.iter().find(late) {
                return next;
            }
        }
        if code == "CDP_NOT_CONNECTED"
            && FAST_REFRESH_RELOAD_REASONS
                .iter()
                .any(|reason| message.starts_with(reason))
        {
            return FAST_REFRESH_RELOAD_NEXT;
        }
        if code == "CDP_NOT_CONNECTED" && message.starts_with(FAST_REFRESH_LOST_REASON) {
            return FAST_REFRESH_LOST_NEXT;
        }
        if code == "DOUBLE_TAP_UNSUPPORTED" && message == DOUBLE_TAP_ANDROID_REFUSAL {
            return DOUBLE_TAP_ANDROID_NEXT;
        }
        if code == "DOUBLE_TAP_UNSUPPORTED" && message == DOUBLE_TAP_APP_ALERT_REFUSAL {
            return DOUBLE_TAP_APP_ALERT_NEXT;
        }
        if code == "DOUBLE_TAP_UNSUPPORTED" && message == DOUBLE_TAP_SYSTEM_PROMPT_REFUSAL {
            return DOUBLE_TAP_SYSTEM_PROMPT_NEXT;
        }
        if code == "ANDROID_WALK_NOT_RESPONDING_IN_FRONT"
            && message.contains("process: app-under-test")
        {
            return APP_NOT_RESPONDING_NEXT;
        }
        if let Some(next) = message
            .contains("auto-decline: disabled")
            .then(|| Self::play_protect_opt_out_next_action(code))
            .flatten()
        {
            return next;
        }
        // The runner on the device predates the in-front check at its input, so nothing was sent.
        if (code == "RUNNER_COMMANDS_STALE"
            && message.starts_with(
                "RUNNER_COMMANDS_STALE: the active Android runner cannot check that the app is in front",
            ))
            || message.ends_with("; hold: runner-stale")
        {
            return RUNNER_STALE_NEXT;
        }
        if message.starts_with(
            "QaReN's own device runner stopped answering before this step sent anything",
        ) {
            Self::runner_down_next_action(code)
        } else {
            Self::core_refusal_next_action(code)
        }
    }

    fn runner_down_next_action(code: &str) -> &'static str {
        match code {
            "RN_FAST_RUNNER_DOWN" =>
                "QaReN's own iOS runner was not answering when the run needed it and QaReN could not bring it back within this run; the app and the plan are not the cause. Next rungs, in order: re-run once (a new run starts a fresh runner and keeps the app); if it repeats on this simulator, restart the simulator (this ends the app's session and any unsaved app state, so ask the user first); rebuilding the app does not help a runner that stops answering; then run qaren cleanup with this run's id and a fresh qaren prepare (this also restarts the app; ask the user first)",
            "RN_ANDROID_RUNNER_DOWN" =>
                "QaReN's own Android runner was not answering when the run needed it and QaReN could not bring it back within this run; the app and the plan are not the cause. Next rungs, in order: re-run once (a new run starts a fresh runner and keeps the app); if it repeats on this emulator or device, restart it (this ends the app's session and any unsaved app state, so ask the user first); rebuilding the app does not help a runner that stops answering; then run qaren cleanup with this run's id and a fresh qaren prepare (this also restarts the app; ask the user first)",
            _ => Self::core_refusal_next_action(code),
        }
    }

    // A mocked walk's advice, from typed facts alone: the child's text is never matched.
    pub(crate) fn mock_refusal_next_action(
        code: &str,
        remedy: Option<MockRemedy>,
        android: bool,
        play_protect_auto_decline: Option<bool>,
        seen: Option<&crate::core::LedgerFailure>,
    ) -> &'static str {
        if let Some((_, _, next)) = crate::mock_scenario::refusal(code) {
            return next;
        }
        if let Some((_, next)) = mock_build_refusal(code) {
            return next;
        }
        match remedy {
            Some(MockRemedy::LoginDraw) => return LOGIN_DRAW_NOT_PROVEN_NEXT,
            Some(MockRemedy::DoubleAlert) => return DOUBLE_TAP_APP_ALERT_NEXT,
            Some(MockRemedy::DoublePrompt) => return DOUBLE_TAP_SYSTEM_PROMPT_NEXT,
            Some(MockRemedy::StaleFront) => return RUNNER_STALE_NEXT,
            Some(MockRemedy::WalkRunnerDown) => return Self::runner_down_next_action(code),
            Some(MockRemedy::LinkNotSent) => return LINK_NOT_SENT_NEXT,
            Some(MockRemedy::LinkOtherApp) => return LINK_OTHER_APP_NEXT,
            Some(MockRemedy::LinkAskedLate) => return LINK_ASKED_LATE_NEXT,
            None => {}
        }
        match code {
            "ANDROID_WALK_NOT_RESPONDING_IN_FRONT" => return MOCK_NOT_RESPONDING_NEXT,
            "CDP_NOT_CONNECTED" => return MOCK_NOT_CONNECTED_NEXT,
            "RUNNER_COMMANDS_STALE" if android => return RUNNER_STALE_NEXT,
            "DOUBLE_TAP_UNSUPPORTED" if android => return DOUBLE_TAP_ANDROID_NEXT,
            _ => {}
        }
        if seen.and_then(|seen| seen.cause) == Some(crate::core::StepCause::KeyboardHide) {
            return Self::keyboard_hide_refusal_next_action(code, "");
        }
        (play_protect_auto_decline == Some(false))
            .then(|| Self::play_protect_opt_out_next_action(code))
            .flatten()
            .or_else(|| Self::draw_refusal_next_action(code, seen, android))
            .unwrap_or_else(|| Self::core_refusal_next_action(code))
    }

    // The subreason of a runner the device's low-memory killer stopped; host load does not explain it.
    pub const DEVICE_LOW_MEMORY: &'static str = "device-low-memory";

    // A core refusal that is a device cause carries it as a machine-readable subreason.
    pub fn core_refusal_subreason(code: &str) -> Option<String> {
        match code {
            "RUNNER_INSTALL_BLOCKED" => Some("runner-install-blocked".to_string()),
            "ANDROID_RUNNER_ARTIFACT_UNAVAILABLE" => Some("runner-artifact-unavailable".to_string()),
            "ANDROID_PLAY_PROTECT_PROMPT" => Some("play-protect-prompt".to_string()),
            "ANDROID_DEVICE_LOW_MEMORY" => Some(Self::DEVICE_LOW_MEMORY.to_string()),
            "ANDROID_WALK_PLAY_PROTECT_IN_FRONT" => Some("play-protect-prompt".to_string()),
            "ANDROID_WALK_NOT_RESPONDING_IN_FRONT" => Some("not-responding-dialog".to_string()),
            "ANDROID_WALK_SYSTEM_DIALOG_IN_FRONT" => Some("system-dialog".to_string()),
            "ANDROID_WALK_OTHER_APP_IN_FRONT" => Some("other-app".to_string()),
            "ANDROID_WALK_LAUNCHER_IN_FRONT" => Some("launcher".to_string()),
            "ANDROID_APP_NOT_READY" => Some("app-not-ready".to_string()),
            _ => None,
        }
    }

    // The candidate could not be read; nothing is known to have changed, so no recovery ladder applies.
    pub fn candidate_unavailable(phase: &str) -> Self {
        Failure::new(
            phase,
            FailureCode::CandidateUnavailable,
            "the candidate could not be read (git reports not a repository, or the path is missing); nothing is known to have changed",
            "check that the candidate's volume or path is available again, then re-run; QaReN does not recreate or move the candidate",
        )
    }

    pub fn cancelled(phase: &str, reason: &str) -> Self {
        Failure::new(
            phase,
            FailureCode::RunCancelled,
            format!("the run was cancelled: {reason}"),
            "re-run when ready; teardown released what it could prove, and the cleanup map names anything retained",
        )
    }

    // Built under the creating run's redaction scope, so declared values in the path are masked.
    pub fn with_log(mut self, file: &std::path::Path) -> Self {
        self.log = Some(LogPointer {
            file: OutputText::from_output(&file.display().to_string()),
            bytes: std::fs::metadata(file).ok().map(|meta| meta.len()),
        });
        self
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PressRecovery {
    pub next_rung: Option<u8>,
    pub action: PressRecoveryAction,
    pub destroys_state: bool,
    pub requires_user_ok: bool,
    pub ladder: Vec<PressRecoveryRung>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PressRecoveryAction {
    RerunThenAskAppTeamExposeSelectionInRowList,
    ReprepareAfterCaptureRecovery,
    RerunWhenReady,
    HeldPress,
    RestartAppMetroRunner,
    RestartDevice,
    RebuildNative,
    CleanupAndFreshPrepare,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PressRecoveryStatus {
    Skipped,
    Available,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PressRecoveryReason {
    RetrySafeSemanticsUnavailable,
    AppSelectionContractUnchanged,
    CaptureRecoveryOwnResourcesOnly,
    ReadbackExhausted,
    Cancelled,
    NotApplicable,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PressRecoveryRung {
    pub rung: u8,
    pub action: PressRecoveryAction,
    pub status: PressRecoveryStatus,
    pub reason: PressRecoveryReason,
    pub destroys_state: bool,
    pub requires_user_ok: bool,
}

impl Failure {
    pub fn with_press_recovery(mut self, code: &str) -> Self {
        use PressRecoveryAction::*;
        use PressRecoveryReason::*;
        use PressRecoveryStatus::*;
        let capture = code == "NATIVE_CAPTURE_UNAVAILABLE";
        let selection = code == "PRESS_NOT_REGISTERED";
        let action = if selection {
            RerunThenAskAppTeamExposeSelectionInRowList
        } else if capture {
            ReprepareAfterCaptureRecovery
        } else {
            RerunWhenReady
        };
        self.next_action = OutputText::from_output(match action {
            RerunThenAskAppTeamExposeSelectionInRowList => {
                "rerun_then_ask_app_team_expose_selection_in_row_list"
            }
            ReprepareAfterCaptureRecovery => "reprepare_after_capture_recovery",
            _ => "rerun_when_ready",
        });
        self.recovery = Some(Box::new(FailureRecovery::Press(PressRecovery {
            next_rung: if capture { Some(2) } else { None },
            action,
            destroys_state: capture,
            requires_user_ok: capture,
            ladder: [
                HeldPress,
                RestartAppMetroRunner,
                RestartDevice,
                RebuildNative,
                CleanupAndFreshPrepare,
            ]
            .into_iter()
            .enumerate()
            .map(|(index, action)| PressRecoveryRung {
                rung: index as u8 + 1,
                action,
                status: if capture && index > 0 {
                    Available
                } else {
                    Skipped
                },
                reason: if index == 0 {
                    if selection || capture {
                        RetrySafeSemanticsUnavailable
                    } else if code == "RUN_CANCELLED" {
                        Cancelled
                    } else {
                        ReadbackExhausted
                    }
                } else if capture {
                    CaptureRecoveryOwnResourcesOnly
                } else if selection {
                    AppSelectionContractUnchanged
                } else {
                    NotApplicable
                },
                destroys_state: index > 0,
                requires_user_ok: index > 0,
            })
            .collect(),
        })));
        self
    }
}

#[cfg(test)]
mod log_pointer_tests {
    use super::*;

    #[test]
    fn a_log_pointer_carries_the_file_and_its_size_when_readable() {
        let dir = std::env::temp_dir().join(format!("qaren-log-pointer-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let log = dir.join("metro.log");
        std::fs::write(&log, "bundling\nready\n").unwrap();
        let failure = Failure::new("build", FailureCode::BuildFailed, "metro exited", "inspect")
            .with_log(&log);
        let pointer = failure.log.as_ref().unwrap();
        assert_eq!(pointer.file, log.display().to_string());
        assert_eq!(pointer.bytes, Some(std::fs::metadata(&log).unwrap().len()));
        assert!(failure.evidence.is_empty());

        let missing = dir.join("absent.log");
        let failure = Failure::new("build", FailureCode::BuildFailed, "metro exited", "inspect")
            .with_log(&missing);
        let json = serde_json::to_value(&failure).unwrap();
        assert!(json["log"].get("bytes").is_none(), "{json}");
        assert_eq!(json["log"]["file"], missing.display().to_string());
        std::fs::remove_dir_all(dir).unwrap();
    }
}

#[cfg(test)]
mod keyboard_hide_next_action_tests {
    use super::*;

    #[test]
    fn a_login_draw_refusal_points_at_the_login_block() {
        let plain = Failure::core_refusal_next_action_for("DRAW_NOT_PROVEN", "any detail");
        let login = Failure::core_refusal_next_action_for(
            "DRAW_NOT_PROVEN",
            "in the saved login block, line 2: the block ended before a step of its own proved the unverified draw on this line",
        );
        assert_eq!(login, LOGIN_DRAW_NOT_PROVEN_NEXT);
        assert_ne!(login, plain);
        assert!(login.contains("login block"));
        // A later step of the block refused: its line leads, and the reason names the drawing's.
        let later = Failure::core_refusal_next_action_for(
            "DRAW_NOT_PROVEN",
            "in the saved login block, line 2: this step passed without its own proof, so it cannot prove the unverified draw on line 1",
        );
        assert_eq!(later, LOGIN_DRAW_NOT_PROVEN_NEXT);
        assert!(later.contains("the drawing's line when a later step refused"));
        assert_eq!(
            Failure::core_refusal_next_action_for(
                "DRAW_NOT_REGISTERED",
                "in the saved login block, line 2: anything"
            ),
            Failure::core_refusal_next_action("DRAW_NOT_REGISTERED")
        );
    }

    #[test]
    fn an_unproven_fast_refresh_reload_gets_its_own_next_action() {
        for message in [
            "the Fast Refresh reload was not proven finished within 119998 ms; the app did not answer the setting that starts it",
            "the running bundle could not be marked before Fast Refresh was turned off (no answer)",
        ] {
            assert_eq!(
                Failure::core_refusal_next_action_for("CDP_NOT_CONNECTED", message),
                FAST_REFRESH_RELOAD_NEXT
            );
        }
        assert_eq!(
            Failure::core_refusal_next_action_for(
                "CDP_NOT_CONNECTED",
                "the app never took the Fast Refresh setting: it did not answer 2 requests and kept running without reloading",
            ),
            FAST_REFRESH_LOST_NEXT
        );
        assert_eq!(
            Failure::core_refusal_next_action_for("CDP_NOT_CONNECTED", "no dev target answered"),
            Failure::core_refusal_next_action("CDP_NOT_CONNECTED")
        );
    }

    #[test]
    fn draw_refusals_name_their_own_next_action() {
        let generic = Failure::core_refusal_next_action("UNLISTED_CODE");
        let next_for = |code: &str, subreason: Option<&str>| {
            let seen = serde_json::json!({ "step": 1, "seen": "no room", "subreason": subreason });
            let seen: crate::core::LedgerFailure = serde_json::from_value(seen).unwrap();
            Failure::draw_refusal_next_action(code, Some(&seen), false)
        };
        for code in [
            "DRAW_NOT_REGISTERED",
            "DRAW_SURFACE_CHANGED",
            "DRAW_AREA_TOO_SMALL",
            "DRAW_PROOF_UNAVAILABLE",
            "DRAW_NOT_PROVEN",
        ] {
            let next = Failure::core_refusal_next_action(code);
            assert_ne!(next, generic, "{code}");
            assert_eq!(
                Failure::core_refusal_next_action_for(code, "any detail"),
                next
            );
            assert_eq!(next_for(code, None), None, "{code}");
            assert_eq!(Failure::core_refusal_subreason(code), None);
        }
        const CLOSE: &str = "If the area is ready and the order still tests the same thing, move the drawing and its check before the keyboard opens. Otherwise, before the line, tap a control QaReN can press with the keyboard open to close it, or tap plain text if that closes it in your app. Then re-run.";
        let mut seen = std::collections::BTreeSet::new();
        for (code, subreason, words) in [
            (
                "DRAW_SURFACE_CHANGED",
                "front-changed",
                "opens the drawing area",
            ),
            ("DRAW_SURFACE_CHANGED", "surface-moved", "settle"),
            (
                "DRAW_SURFACE_CHANGED",
                "blocker-on-path",
                "without controls",
            ),
            ("DRAW_AREA_TOO_SMALL", "keyboard", CLOSE),
            ("DRAW_AREA_TOO_SMALL", "keyboard-unplaced", CLOSE),
            ("DRAW_AREA_TOO_SMALL", "keyboard-and-others", CLOSE),
            (
                "DRAW_PROOF_UNAVAILABLE",
                "contents-moved",
                "area to settle before the line",
            ),
            (
                "DRAW_SURFACE_CHANGED",
                "cover-unproven",
                "sent no more strokes. Close any sheet, message or overlay over the area, give the area a testID of its own, or run a development build",
            ),
            (
                "DRAW_AREA_TOO_SMALL",
                "cover-unproven",
                "Close any sheet, message or overlay over the area, give the area a testID of its own, or run a development build",
            ),
            (
                "DRAW_PROOF_UNAVAILABLE",
                "layout-unread",
                "report the code with the run id",
            ),
        ] {
            let next = next_for(code, Some(subreason)).unwrap();
            assert!(next.contains(words), "{code} {subreason}: {next}");
            assert!(seen.insert(next), "{code} {subreason}");
        }
        assert_eq!(next_for("DRAW_NOT_REGISTERED", Some("keyboard")), None);
        assert_eq!(next_for("PRESS_NOT_REGISTERED", Some("keyboard")), None);
        assert!(Failure::core_refusal_next_action("DRAW_PROOF_UNAVAILABLE")
            .contains("the app is not the cause"));
    }

    #[test]
    fn keyboard_hide_refusals_name_their_own_next_action() {
        for code in ["KEYBOARD_RUNNER_PAIR_REQUIRED", "KEYBOARD_HIDE_UNAVAILABLE"] {
            let next = Failure::core_refusal_next_action(code);
            assert_ne!(next, Failure::core_refusal_next_action("UNLISTED_CODE"), "{code}");
            assert_eq!(Failure::core_refusal_next_action_for(code, "any detail"), next);
            assert_eq!(Failure::keyboard_hide_refusal_next_action(code, "any detail"), next);
            assert_eq!(Failure::core_refusal_subreason(code), None);
        }
        assert!(Failure::core_refusal_next_action("KEYBOARD_RUNNER_PAIR_REQUIRED")
            .contains("runner apps that ship with this QaReN version"));
        // Shared codes keep their own advice everywhere else; only a typed Hide line names Hide.
        assert_eq!(
            Failure::core_refusal_next_action("KEYBOARD_PLATFORM_UNSUPPORTED"),
            "Tap the app's own submit control."
        );
        assert_eq!(
            Failure::core_refusal_next_action("ACTION_CONTEXT_CHANGED"),
            Failure::core_refusal_next_action("UNLISTED_CODE")
        );
        assert!(
            Failure::keyboard_hide_refusal_next_action("KEYBOARD_PLATFORM_UNSUPPORTED", "x")
                .contains("Android only")
        );
        assert!(Failure::keyboard_hide_refusal_next_action("ACTION_CONTEXT_CHANGED", "x")
            .starts_with("Nothing was sent."));
        assert_eq!(
            Failure::keyboard_hide_refusal_next_action("DEV_REDBOX_NO_SAFE_DISMISS", "x"),
            Failure::core_refusal_next_action("DEV_REDBOX_NO_SAFE_DISMISS")
        );
    }
}

#[cfg(test)]
mod double_tap_next_action_tests {
    use super::*;

    #[test]
    fn an_ios_double_tap_refusal_never_gets_the_android_advice() {
        let android = Failure::core_refusal_next_action_for(
            "DOUBLE_TAP_UNSUPPORTED",
            DOUBLE_TAP_ANDROID_REFUSAL,
        );
        assert_eq!(android, DOUBLE_TAP_ANDROID_NEXT);
        let ios = Failure::core_refusal_next_action_for(
            "DOUBLE_TAP_UNSUPPORTED",
            "a keyboard key cannot be double-tapped; no gesture was performed.",
        );
        assert_eq!(
            ios,
            Failure::core_refusal_next_action("DOUBLE_TAP_UNSUPPORTED")
        );
        assert!(!ios.contains("Android"), "{ios}");
        let alert = Failure::core_refusal_next_action_for(
            "DOUBLE_TAP_UNSUPPORTED",
            DOUBLE_TAP_APP_ALERT_REFUSAL,
        );
        assert_eq!(alert, DOUBLE_TAP_APP_ALERT_NEXT);
        let prompt = Failure::core_refusal_next_action_for(
            "DOUBLE_TAP_UNSUPPORTED",
            DOUBLE_TAP_SYSTEM_PROMPT_REFUSAL,
        );
        assert_eq!(prompt, DOUBLE_TAP_SYSTEM_PROMPT_NEXT);
        let unconfirmed = Failure::core_refusal_next_action_for(
            "DOUBLE_TAP_UNCONFIRMED",
            DOUBLE_TAP_ANDROID_REFUSAL,
        );
        assert!(
            unconfirmed.contains("may have received one tap"),
            "{unconfirmed}"
        );
    }
}

#[cfg(test)]
mod system_prompt_next_action_tests {
    use super::*;

    // Intent: a prompt QaReN cannot answer names the prompt and the person's step, not the general advice.
    #[test]
    fn an_unreadable_prompt_claims_only_the_stopped_touch_and_says_to_answer_it_on_the_simulator() {
        assert_eq!(
            Failure::core_refusal_next_action("SYSTEM_ALERT_UNREADABLE"),
            "the touch the prompt stopped was not sent, but earlier touches may have changed the app; look at the prompt on the simulator, answer it there, then re-run; if it repeats, report the code with the run id"
        );
    }
}

#[cfg(test)]
mod runner_down_next_action_tests {
    use super::*;

    #[test]
    fn android_play_protect_decline_resume_held_by_a_stale_runner_names_the_runner_update() {
        let stale = Failure::core_refusal_next_action_for(
            "ANDROID_WALK_PLAY_PROTECT_IN_FRONT",
            "front: system-dialog (com.android.vending); reason: play-protect-prompt; hold: runner-stale",
        );
        assert!(stale.contains("update QaReN"), "{stale}");
        assert_eq!(
            Failure::core_refusal_next_action_for(
                "RUNNER_COMMANDS_STALE",
                "RUNNER_COMMANDS_STALE: the active Android runner cannot check that the app is in front at its input; re-run, and if it repeats, update or reinstall the plugin.",
            ),
            stale
        );
        for start_refusal in [
            "RUNNER_COMMANDS_STALE: qaren-ios-runner artifact lacks required commands",
            "RUNNER_COMMANDS_STALE: the active Android runner cannot tap a system dialog button by its label; re-run, and if it repeats, update or reinstall the plugin.",
        ] {
            assert_eq!(
                Failure::core_refusal_next_action_for("RUNNER_COMMANDS_STALE", start_refusal),
                "resolve the refusal, then re-run"
            );
        }
        assert_eq!(
            Failure::core_refusal_next_action_for(
                "ANDROID_WALK_PLAY_PROTECT_IN_FRONT",
                "front: system-dialog (com.android.vending); reason: play-protect-prompt; hold: not-closed",
            ),
            "Run qaren check again once the app can stay in front and repeating earlier steps is safe. If it recurs, report the code and run id."
        );
    }

    #[test]
    fn runner_down_refusals_name_qarens_runner_and_the_next_rung() {
        let walker_msg = "QaReN's own device runner stopped answering before this step sent anything, and QaReN could not bring it back; nothing was sent to the app, and neither the app nor the plan is the cause";
        for (code, device) in [
            ("RN_FAST_RUNNER_DOWN", "restart the simulator"),
            ("RN_ANDROID_RUNNER_DOWN", "restart it ("),
        ] {
            let next = Failure::core_refusal_next_action_for(code, walker_msg);
            assert!(next.starts_with("QaReN's own"), "{code}");
            assert!(
                next.contains("the app and the plan are not the cause"),
                "{code}"
            );
            assert!(next.contains("re-run once"), "{code}");
            assert!(next.contains(device), "{code}");
            assert!(next.contains("ask the user first"), "{code}");
            assert!(next.contains("rebuilding the app does not help"), "{code}");
            assert!(next.contains("qaren cleanup"), "{code}");
            assert_ne!(
                next,
                Failure::core_refusal_next_action("UNLISTED_CODE"),
                "{code}"
            );
        }
        assert_eq!(
            Failure::core_refusal_next_action_for(
                "RN_ANDROID_RUNNER_DOWN",
                "Failed to start device runner: qaren-android-runner source build failed"
            ),
            "resolve the refusal, then re-run"
        );
        assert_eq!(
            Failure::core_refusal_next_action_for(
                "RN_FAST_RUNNER_DOWN",
                "Failed to start device runner: iOS runner did not become ready"
            ),
            "resolve the refusal, then re-run"
        );
    }
}

// AI-523: a slow iOS runner start names QaReN's runner and the ladder from the code alone.
#[cfg(test)]
mod runner_start_timeout_next_action_tests {
    use super::*;

    #[test]
    fn a_runner_start_timeout_names_the_runner_and_the_ladder_without_its_message() {
        let dev = "QaReN's own iOS runner did not finish starting; the app and the plan are not the cause.";
        for message in [dev, "[private output withheld]"] {
            let next =
                Failure::core_refusal_next_action_for("RN_FAST_RUNNER_START_TIMEOUT", message);
            assert!(
                next.starts_with("QaReN's own iOS runner did not finish starting"),
                "{message}"
            );
            assert!(next.contains("the app and the plan are not the cause"));
            assert!(next.contains("DEVICE_BUSY until it has exited"));
            assert!(next.contains("the user's setting"));
            assert!(next.contains("ask the user first"));
            assert!(next.contains("rebuilding the app does not help"));
            assert!(!next.contains("RN_FAST_RUNNER_READY_TIMEOUT_MS"));
            let rungs = [
                "re-run once",
                "deadlines.attach_seconds",
                "restart the simulator",
                "qaren cleanup",
            ]
            .map(|rung| next.find(rung).unwrap_or_else(|| panic!("{rung}")));
            assert!(rungs.windows(2).all(|pair| pair[0] < pair[1]), "{rungs:?}");
        }
        assert_eq!(
            Failure::core_refusal_next_action("RN_FAST_RUNNER_DOWN"),
            "resolve the refusal, then re-run"
        );
    }
}

// AI-703: a runner recovery's selected rung carries the selected action, instruction and flags (red on the base for StorageFailed).
#[cfg(test)]
mod runner_rung_tests {
    use super::*;

    #[test]
    fn the_selected_runner_rung_matches_the_selected_action_and_instruction() {
        use RecoveryReason::*;
        let every = [
            BudgetExhausted, BuildBudgetExhausted, BuildProcessFailed, BuildTimeLimit, OwnershipUnresolved,
            PersistenceFailed, IdentityUnavailable, ForeignAdmissionUnresolved, CandidateDrifted, RunCancelled,
            GracefulPending, IdentityMismatch, IdentityUnknown, CommandIneligible, LeaseUnproven, OwnerUnproven,
            CoreUnproven, InventoryUnknown, DriverSurvived, GroupRemaining, HostRemaining, HostCleanupFailed,
            DriverExited, StorageFailed, PreviousPlanPress, DuplicateWaitTarget,
        ];
        for reason in every {
            // The arguments the runner projection passes: needs_user_ok is always false there (cleanup.rs project_runner_recovery).
            for (destroys, borrowed) in [(false, false), (true, false), (false, true), (true, true)] {
                let recovery = Recovery::ios_runner(reason, "check-1", destroys, false, borrowed);
                match recovery.next_rung {
                    Some(rung) => {
                        let step = recovery.ladder.iter().find(|s| s.rung == rung).unwrap();
                        assert!(step.applicable, "{reason:?}");
                        assert_eq!(step.action, Some(recovery.action), "{reason:?}");
                        assert_eq!(step.instruction, recovery.runner_next_action("check-1"), "{reason:?}");
                        assert_eq!(step.destroys_state, recovery.destroys_state, "{reason:?}");
                        assert_eq!(step.requires_user_ok, recovery.requires_user_ok, "{reason:?}");
                    }
                    None => assert!(recovery.ladder.iter().all(|s| !s.applicable), "{reason:?}"),
                }
                // Rung 4 no longer points the reader to the final recovery rung.
                for step in &recovery.ladder {
                    assert!(!step.instruction.contains("continue to the final recovery rung"), "{reason:?}");
                }
            }
        }
    }
}

#[cfg(test)]
mod link_next_action_tests {
    use super::*;

    // Intent of the Open link step: each refusal of an Open link line says what to change.
    #[test]
    fn each_open_link_refusal_names_its_own_next_action() {
        let next = |code: &str| Failure::core_refusal_next_action_for(code, "any detail");
        assert!(next("LINK_SCHEME_NOT_REGISTERED").contains("registers this scheme"));
        assert!(next("LINK_SCHEME_UNREADABLE").contains("app installed"));
        assert!(next("LINK_WARM_UNSUPPORTED").contains("Expo SDK 56 or newer"));
        assert!(next("LINK_NOT_DELIVERED").contains("in front of the app"));
    }

    // The message is the core's own, from packages/qaren-core/src/qa/open-link.ts.
    #[test]
    fn a_link_that_was_never_sent_asks_for_a_wait_before_the_line() {
        let source = std::fs::read_to_string(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../qaren-core/src/qa/open-link.ts"
        ))
        .unwrap();
        let message = source
            .split("LINK_NOT_SENT =")
            .nth(1)
            .and_then(|rest| rest.split('\'').nth(1))
            .unwrap();
        assert_eq!(
            Failure::core_refusal_next_action_for("LINK_NOT_DELIVERED", message),
            "put Wait for \"<text or testID of the ready screen>\" before the link line and re-run; if the app stays blank, find out why it draws nothing"
        );
    }

    // Intent: the next step works. iOS keeps the question that QaReN left alone on screen, also after
    // that app is removed, and the next run then stops at its start.
    #[test]
    fn a_question_about_another_app_asks_to_cancel_it_and_remove_that_app() {
        let source = std::fs::read_to_string(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../qaren-core/src/qa/open-link.ts"
        ))
        .unwrap();
        let message = source
            .split("LINK_PROMPT_OTHER_APP =")
            .nth(1)
            .and_then(|rest| rest.split('`').nth(1))
            .unwrap();
        let next = Failure::core_refusal_next_action_for("LINK_NOT_DELIVERED", message);
        assert!(next.contains("Press Cancel on the question"), "{next}");
        assert!(next.contains("Remove that app from the simulator"), "{next}");
    }

    // Intent: a question QaReN already closed is never answered with "close what is in front".
    #[test]
    fn a_question_that_came_after_the_link_line_asks_for_a_dialog_step() {
        let source = std::fs::read_to_string(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../qaren-core/src/qa/open-link.ts"
        ))
        .unwrap();
        let message = source
            .split("linkAskedLate =")
            .nth(1)
            .and_then(|rest| rest.split('`').nth(1))
            .unwrap();
        let next = Failure::core_refusal_next_action_for("LINK_NOT_DELIVERED", message);
        assert!(next.contains("Re-run once"), "{next}");
        assert!(
            next.contains("answer that question with a dialog step"),
            "{next}"
        );
        // One that names another app is still open here too.
        assert!(next.contains("press Cancel on it and remove that app"), "{next}");
        assert!(!next.contains("Close anything"), "{next}");
    }
}

#[cfg(test)]
mod request_fault_next_action_tests {
    use super::*;

    #[test]
    fn a_lost_request_fault_count_names_its_own_next_action() {
        let code = "REQUEST_FAULT_COUNT_UNKNOWN";
        let next = Failure::core_refusal_next_action(code);
        assert_ne!(next, Failure::core_refusal_next_action("UNLISTED_CODE"));
        assert_ne!(next, Failure::core_refusal_next_action("REQUEST_FAULT_UNAVAILABLE"));
        assert_eq!(Failure::core_refusal_next_action_for(code, "any detail"), next);
        assert!(next.contains("reloading"));
    }

    #[test]
    fn lapsed_request_fault_rules_name_their_own_next_action() {
        let code = "REQUEST_FAULT_LAPSED";
        let next = Failure::core_refusal_next_action(code);
        assert_ne!(next, Failure::core_refusal_next_action("UNLISTED_CODE"));
        assert_ne!(next, Failure::core_refusal_next_action("REQUEST_FAULT_COUNT_UNKNOWN"));
        assert_eq!(Failure::core_refusal_next_action_for(code, "any detail"), next);
        assert!(next.contains("8 seconds"));
    }

    #[test]
    fn a_request_through_an_unknown_fetch_wrapper_names_its_own_next_action() {
        let code = "REQUEST_FAULT_FETCH_UNKNOWN";
        let next = Failure::core_refusal_next_action(code);
        assert_ne!(next, Failure::core_refusal_next_action("UNLISTED_CODE"));
        assert_ne!(next, Failure::core_refusal_next_action("REQUEST_FAULT_LAPSED"));
        assert_eq!(Failure::core_refusal_next_action_for(code, "any detail"), next);
        assert!(next.contains("wrapper"));
    }

    // Intent: a refused late failure says what to change, not that the build lacks a debugger.
    #[test]
    fn a_late_failure_the_app_could_not_carry_out_names_its_own_next_action() {
        let code = "REQUEST_FAULT_UNAVAILABLE";
        for (reason, advice) in [
            ("the app's current request hooks cannot hold the late failure from line 3; reload the development app before a new run", "reload the development app"),
            ("the walk ended while the late failure from line 3 was still waiting, so the app never got it", "Wait for"),
            ("the app's JavaScript restarted, or another run took the app over, while the late failure from line 3 was held or still set, so QaReN cannot tell whether the app got it", "until the walk ends"),
            ("a request could not be given the late failure from line 3: its answer could not be made", "standard fetch"),
            ("the app's current request hooks cannot answer with the request fixture from line 3; reload the development app before a new run", "reload the development app"),
            ("a request could not be given the request fixture from line 3: it was a HEAD request, whose answer has no body; the request ended in the app, unsent", "other than HEAD"),
            ("the app did not accept the rule", "--installed-app"),
        ] {
            let next = Failure::core_refusal_next_action_for(code, reason);
            assert!(next.contains(advice), "{reason}: {next}");
        }
    }

    #[test]
    fn a_request_with_options_that_are_not_plain_data_names_its_own_next_action() {
        let code = "REQUEST_FAULT_FETCH_UNKNOWN";
        let wrapper = Failure::core_refusal_next_action(code);
        let reason = format!(
            "a request that the rule at line 4 matched, or may have matched, gave React Native's fetch its URL, method or abort signal {REQUEST_FAULT_OPTIONS_REASON}; QaReN cannot read it"
        );
        let next = Failure::core_refusal_next_action_for(code, &reason);
        assert_eq!(next, REQUEST_FAULT_OPTIONS_NEXT);
        assert_ne!(next, wrapper);
        assert!(next.contains("plain values"));
        assert_eq!(
            Failure::core_refusal_next_action_for(
                code,
                "went through a fetch function QaReN cannot identify"
            ),
            wrapper
        );
    }
}

#[cfg(test)]
mod installed_open_timeout_next_action_tests {
    use super::*;

    const IOS_OPEN_TIMEOUT_NEXT: &str = "re-run once: a first start on a device builds or downloads QaReN's runner, and a later start is faster; if it repeats, report the code with the run id";

    #[test]
    fn only_an_android_installed_open_timeout_gets_the_android_advice() {
        assert_eq!(
            Failure::android_installed_open_next_action("INSTALLED_APP_OPEN_TIMEOUT", true),
            Some(INSTALLED_APP_ANDROID_OPEN_TIMEOUT_NEXT)
        );
        assert_eq!(
            Failure::android_installed_open_next_action("INSTALLED_APP_OPEN_TIMEOUT", false),
            None
        );
        assert_eq!(
            Failure::android_installed_open_next_action("INSTALLED_APP_BIND_FAILED", true),
            None
        );
        // An iOS run keeps the advice its receipt has always given.
        assert_eq!(
            Failure::core_refusal_next_action_for(
                "INSTALLED_APP_OPEN_TIMEOUT",
                "the installed-app start did not finish within 120 s; it stopped in stage session-open",
            ),
            IOS_OPEN_TIMEOUT_NEXT
        );
    }
}
