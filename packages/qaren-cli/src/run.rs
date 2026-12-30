use crate::adapters::{android, ios};
use crate::buildplan::{BuildDecision, BuildPlan};
use crate::cancel::ensure_running;
use crate::candidate::{self, sha256_hex};
use crate::check_video::CheckVideo;
use crate::commands::cleanup::{
    cleanup_core, cleanup_process_group, release_lease_outcome, retained_lease_outcome,
    unclean_legs, Outcome,
};
use crate::commands::prepare::{self, finish_receipt, Ctx, FailureCodeStr};
use crate::config::{CheckConfig, ScreenContent};
use crate::core::{self, Budgets, CoreRequest, CoreTarget, Verdict};
use crate::events::{self, StageState};
use crate::exec::{CmdSpec, Runner};
use crate::failure::{
    Failure, FailureCode, RecoveryReason, Repeat, DOUBLE_TAP_ANDROID_NEXT,
    DOUBLE_TAP_ANDROID_REFUSAL,
};
use crate::github::{self, PrInfo};
use crate::interaction::{self, InteractionPolicy, Resolved};
use crate::ios_target::IosTarget;
use crate::lease;
use crate::mock_scenario::{self, preflight, MockConfirmation, MockScenarioName, MockSummary};
use crate::publish::PrRunRecord;
use crate::receipt::{Receipt, ReceiptResult};
use crate::reclaim;
use crate::recipes;
use crate::record::{self, VideoStatus};
use crate::redact::{MachineIdentity, OutputText};
use crate::report::{self, ReportInput, RunVideo};
use crate::request_fixtures;
use crate::required_app::RequiredApp;
use crate::runrecord::{
    capture_pid_identity, BorrowedAndroid, BorrowedDeviceResource, BorrowedEmulatorResource,
    FinalVerification, IosSimResource, Phase, PlayProtectSummary, PrWorktreeResource, Resources,
    RunRecord, TerminalResult, RUN_SCHEMA,
};
use crate::scenario::{
    is_emulator_serial, is_usb_serial, is_wireless_serial, AndroidDeviceSpec, AndroidEmulatorSpec,
    BuildSpec, CandidateSpec, DepsSpec, IosSpec, MetroSpec, Platform, Scenario, SCENARIO_SCHEMA,
};
use crate::tested_on::{self, TestedDevice};
use crate::timefmt;
use crate::worktree;
use serde_json::Value;
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

mod iphone;

pub const DEFAULT_WALK_SECONDS: u64 = 1200;
// Seven 150s judgment schedules during scroll-until, plus 150s for screen work.
pub const DEFAULT_STEP_SECONDS: u64 = 1200;
const MIN_FREE_DISK_KB: u64 = 1024 * 1024;
// One measured cold iOS build (DerivedData, Pods, CocoaPods and native caches) used about 8 GiB.
pub(crate) const CLEAN_IOS_BUILD_FREE_KB: u64 = 10 * 1024 * 1024;

// `check` borrows a simulator against the working tree at project_root.
pub struct RunRequest {
    pub project_root: PathBuf,
    pub config_path: PathBuf,
    pub plan_file: PathBuf,
    pub platform: Platform,
    // None borrows the only booted simulator; lifecycle flags require an exact UDID.
    pub device: Option<String>,
    pub boot_device: bool,
    pub restart_device: bool,
    pub shutdown_device_on_exit: bool,
    pub fresh_install: bool,
    // qaren check --installed-app: walk the app already installed on the simulator; never build, install or remove it.
    pub installed_app: bool,
    // --navigation-only: tightens an installed-app walk to listed taps, scrolls and Go back.
    pub navigation_only: bool,
    // --mock-scenario: launch the development build in this scenario, which the app itself implements.
    pub mock_scenario: Option<MockScenarioName>,
    pub runtime_dir: PathBuf,
    pub node: Option<PathBuf>,
    pub lock_root: PathBuf,
    pub runs_root: PathBuf,
    pub native_cache_root: PathBuf,
    pub android_home: Option<String>,
    pub budgets: Budgets,
    // `qaren pr`: the run happens on a detached worktree at this PR's head.
    pub pr: Option<PrTarget>,
    // qaren check --pace, in milliseconds.
    pub pace_ms: Option<u64>,
    // --hold / --no-hold; None leaves the decision to hold_on_fail.
    pub hold: Option<bool>,
    // qaren check --record: record this walk under the same rules as qaren pr.
    pub record: bool,
    // qaren check --continue-from <run-id>: walk on the app process that run left running.
    pub continuation: Option<crate::continuation::Request>,
    // --team: the Apple development team that signs QaReN's runner on a physical iPhone.
    pub team: Option<String>,
    // qaren check --dry-run: stop before the first device read.
    pub dry_run: bool,
    // The system this check runs on (std::env::consts::OS); iOS checks need macOS.
    pub host_os: &'static str,
    // qaren check --no-build: refuse NATIVE_BUILD_REQUIRED when the build decision is not Reuse.
    pub no_build: bool,
    // qaren check --app <path.apk>: install a verified copy of this development APK instead of building one.
    pub app_file: Option<PathBuf>,
}

const HOLD_REASON: &str = "retained for inspection";

// Whether a failed iOS walk keeps Metro, the simulator and the device lease instead of tearing down.
pub fn hold_on_fail(
    explicit: Option<bool>,
    env: impl Fn(&str) -> Option<String>,
    platform: Platform,
    pr: bool,
    shutdown_on_exit: bool,
    plan: &str,
) -> bool {
    if pr || platform != Platform::Ios {
        return false;
    }
    if let Some(explicit) = explicit {
        return explicit;
    }
    // A plan that declares its own cleanup, or an asked-for exit shutdown, expects teardown; unattended CI has nobody to inspect.
    // shortcut: a line scan also matches a heading inside a code fence; use the plan parser once plans gain a Cleanup section.
    let declares_cleanup = plan.lines().any(|line| {
        line.trim()
            .strip_prefix("##")
            .filter(|rest| !rest.starts_with('#'))
            .is_some_and(|rest| {
                rest.trim()
                    .trim_end_matches('#')
                    .trim()
                    .eq_ignore_ascii_case("cleanup")
            })
    });
    if env("CI").is_some_and(|ci| !ci.is_empty()) || declares_cleanup || shutdown_on_exit {
        return false;
    }
    env("QAREN_HOLD_ON_FAIL").as_deref() != Some("0")
}

// The core runtime: QAREN_RUNTIME, else the installed <exe>/../runtime, else the source checkout.
pub fn default_runtime_dir() -> PathBuf {
    runtime_dir_from(
        std::env::var_os("QAREN_RUNTIME"),
        std::env::current_exe().ok(),
    )
}

pub fn runtime_dir_from(explicit: Option<std::ffi::OsString>, exe: Option<PathBuf>) -> PathBuf {
    if let Some(explicit) = explicit.filter(|value| !value.is_empty()) {
        return PathBuf::from(explicit);
    }
    // macOS current_exe() returns a PATH symlink itself, not the installed binary.
    let exe = exe.map(|exe| exe.canonicalize().unwrap_or(exe));
    let Some(bin_dir) = exe.as_deref().and_then(|exe| exe.parent()) else {
        return PathBuf::from("packages/qaren-core/dist");
    };
    let installed = bin_dir.join("../runtime");
    if installed.join("qa").join("walk.js").is_file() {
        return installed.canonicalize().unwrap_or(installed);
    }
    let checkout = bin_dir.join("../../../qaren-core/dist");
    checkout.canonicalize().unwrap_or(checkout)
}

pub fn resolve_node_for_record(record: &RunRecord) -> PathBuf {
    std::env::var_os("QAREN_NODE")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(|| {
            CheckConfig::load(&record.scenario_path)
                .ok()
                .and_then(|(cfg, _)| cfg.node_path)
                .map(PathBuf::from)
        })
        .unwrap_or_else(|| PathBuf::from("node"))
}

pub struct PrTarget {
    pub target: String,
    // The only head commit this run may test.
    pub commit: Option<String>,
}

struct PrState {
    info: PrInfo,
    repo_root: PathBuf,
    // Both are relative to the repository: where the run's commands start, and the folder of the app whose config is
    // selected. They differ when --config names an app below the folder the run started in.
    project_rel: String,
    app_rel: String,
    // Why its npm install receives none of the listed registry variables.
    withheld: Option<worktree::Outside>,
}

pub(crate) struct Device {
    pub(crate) id: String,
    // The AVD name of an emulator, the sanitized model of a phone, the simulator name on iOS.
    pub(crate) name: String,
    ios: Option<IosTarget>,
    pub(crate) android: Option<BorrowedAndroid>,
    needs_boot: bool,
    // Wall-clock time the inventory showed the simulator Booted.
    booted_at_ms: Option<u64>,
    // The receipt outcome of the selection's lock read: how long it waited, or that it could not tell.
    lock_note: Option<(String, String)>,
}

// The stderr notice for a config without a `video` key (dev mode); an explicit policy prints none.
fn video_policy_notice(policy: record::VideoPolicy, config_path: &Path) -> Option<String> {
    (policy == record::VideoPolicy::DefaultNonStrict).then(|| {
        crate::redact::redact_secrets(&format!(
            "▸ video policy not declared in {}: dev-mode (non-strict) rules apply; declare video: strict for privacy mode",
            config_path.display()
        ))
    })
}

fn platform_str(platform: Platform) -> &'static str {
    match platform {
        Platform::Ios => "ios",
        Platform::Android => "android",
    }
}

/// iOS checks drive Xcode's simulator and device tools, which exist only on macOS. A check on any
/// other host is refused after the plan checks a dry run also makes and before it borrows a
/// device, so a config or plan error still reads as itself.
pub fn refuse_ios_off_macos(host_os: &str, platform: Platform) -> Result<(), Failure> {
    if platform != Platform::Ios || host_os == "macos" {
        return Ok(());
    }
    Err(Failure::new(
        "preflight",
        FailureCode::PlatformUnsupported,
        format!("iOS checks need Xcode on a Mac; this host runs {host_os}"),
        "run iOS checks on a Mac, or pass --platform android",
    ))
}

pub fn validate_boot_device(
    platform: Platform,
    device: Option<&str>,
    boot_device: bool,
    restart_device: bool,
    shutdown_device_on_exit: bool,
) -> Result<(), Failure> {
    if !boot_device && !restart_device && !shutdown_device_on_exit {
        return Ok(());
    }
    for (enabled, flag) in [
        (boot_device, "--boot-device"),
        (restart_device, "--restart-device"),
        (shutdown_device_on_exit, "--shutdown-device-on-exit"),
    ] {
        if !enabled {
            continue;
        }
        if platform != Platform::Ios {
            return Err(Failure::new(
                "device",
                FailureCode::PlatformUnsupported,
                format!("{flag} is only valid for check on iOS"),
                "use --platform ios with an explicit --device UUID",
            ));
        }
    }
    if boot_device && restart_device {
        return Err(Failure::new(
            "device",
            FailureCode::DeviceUnavailable,
            "--boot-device and --restart-device are redundant; --restart-device already boots the selected simulator",
            "pass --restart-device without --boot-device, or pass --boot-device alone",
        ));
    }
    for (enabled, flag) in [
        (boot_device, "--boot-device"),
        (restart_device, "--restart-device"),
        (shutdown_device_on_exit, "--shutdown-device-on-exit"),
    ] {
        if enabled && device.and_then(ios::canonical_udid).is_none() {
            return Err(Failure::new(
                "device",
                FailureCode::DeviceUnavailable,
                format!("{flag} requires --device with an exact iOS simulator UUID"),
                "pass the selected simulator UUID, not a name or booted alias",
            ));
        }
    }
    Ok(())
}

pub fn run(runner: &mut dyn Runner, req: &RunRequest) -> Receipt {
    let inputs = crate::redact::capture_input_scope()
        .unwrap_or_else(|| std::sync::Arc::new(crate::redact::InputValues::capture()));
    let _scope = req.dry_run.then(crate::redact::DryRunScope::enter);
    crate::redact::with_input_scope(inputs, || run_scoped(runner, req))
}

fn run_scoped(runner: &mut dyn Runner, req: &RunRequest) -> Receipt {
    let started_ms = runner.now_epoch_ms();
    crate::package_manager::restrict_from_config(runner, &req.config_path, &req.project_root);
    let os = runner.host_os();
    let host_start = crate::host_capacity::sample(runner, os);
    let machine = tested_on::machine_name(&*runner, &MachineIdentity::current());
    let named = machine.as_ref().ok().cloned().flatten();
    // A refused name stops no process either.
    let helpers =
        crate::device_helpers::stop_orphans(runner, os, !req.dry_run && machine.is_ok());
    let mut preflight_jev = None;
    let mut preflight_play_protect = None;
    // A PR worktree created before the run record owns it; removed here if the run never got that far.
    let mut unowned_worktree = None;
    // The port of an adb server this run started; every receipt says so, refusals included.
    let mut adb_server_started = None;
    // Known once the config is read; every later receipt states it, refusals included.
    let mut interaction = None;
    let mut receipt = match run_inner(
        runner,
        req,
        started_ms,
        machine,
        &mut preflight_jev,
        &mut preflight_play_protect,
        &mut unowned_worktree,
        &mut adb_server_started,
        &mut interaction,
    ) {
        Ok(receipt) => receipt,
        Err(failure) => {
            let failure = ensure_running(runner, &failure.phase)
                .err()
                .unwrap_or(failure);
            events::close_running(StageState::Failed, Some(&failure.code_str()), &[]);
            let result = if failure.code.is_refusal() {
                ReceiptResult::Refused
            } else {
                ReceiptResult::Failed
            };
            let mut receipt = Receipt::new(
                verb(req),
                "none",
                result,
                &failure.phase.clone(),
                timefmt::iso8601_utc(runner.now_epoch_ms()),
            )
            .with_mock(req.mock_scenario.clone().map(MockSummary::requested));
            receipt.next_action = failure.next_action.to_string();
            receipt.failure = Some(failure);
            receipt.play_protect = preflight_play_protect;
            receipt.commands_executed = runner.commands_executed();
            receipt
        }
    };
    if let Some((repo_root, wt)) = unowned_worktree {
        let outcome = worktree::remove(runner, &repo_root, &wt);
        receipt
            .cleanup
            .insert("pr_worktree".to_string(), outcome.render());
        receipt.commands_executed = runner.commands_executed();
    }
    if let Some(port) = adb_server_started {
        let (name, note) = adb_server_note(port);
        receipt.outcomes.entry(name).or_insert(note);
    }
    for (name, note) in interaction.iter().flat_map(Resolved::outcomes) {
        receipt.outcomes.entry(name).or_insert(note);
    }
    receipt.preflight_jev = preflight_jev;
    receipt.machine = named;
    receipt.dry_run = req.dry_run;
    crate::commands::finish_host(runner, &mut receipt, host_start, &helpers);
    receipt
}

fn verb(req: &RunRequest) -> &'static str {
    if req.pr.is_some() {
        "pr"
    } else {
        "check"
    }
}

fn pr_failure(detail: String) -> Failure {
    Failure::new(
        "pr",
        FailureCode::PrWorktreeFailed,
        detail,
        "re-run qaren pr; the worktree must hold exactly the pull request head",
    )
}

// Said when the fact is seen, before any reset or install, so it stays true whatever the run does next.
fn non_development_notice(runner: &mut dyn Runner, udid: &str, app_id: &str) -> Option<String> {
    let bundle = prepare::installed_bundle_path(runner, udid, app_id)?;
    prepare::embedded_js_bundle(&bundle).map(|_| format!("a non-development build of {app_id} was installed when this run started. A default run replaces the installed app with QaReN's development build; --fresh-install removes it first. To test an installed build as it is: qaren check --installed-app"))
}

// Raised before the build lock, prebuild, install and the continuation decision, so the app on the device is unchanged.
fn native_build_required(plan: &BuildPlan) -> Failure {
    let mut failure = Failure::new(
        "build_decision",
        FailureCode::NativeBuildRequired,
        format!(
            "--no-build: this run needs {} native build: {}",
            match plan.decision {
                BuildDecision::Clean => "a clean",
                _ => "an incremental",
            },
            plan.reason
        ),
        "run the same check once without --no-build; QaReN then builds and stores the app, and later runs with --no-build reuse it",
    );
    failure.evidence = plan.evidence.clone();
    failure
}

fn installed_app_unsupported(detail: &str, next: &str) -> Failure {
    Failure::new(
        "preflight",
        FailureCode::InstalledAppUnsupported,
        detail,
        next,
    )
}

const NOT_CHECKED_IOS_BUILD: &str =
    "the simulator, the Git worktree, the Xcode tools, the dependencies, the native build, Metro";
const NOT_CHECKED_ANDROID_BUILD: &str = "the Android device, the Git worktree, the Android tools, the dependencies, the native build, Metro";
const NOT_CHECKED_IPHONE_APP: &str =
    "the iPhone, the installed app, its version, the Git worktree, the Xcode tools, signing";
const NOT_CHECKED_SIMULATOR_APP: &str =
    "the simulator, the installed app, its version, the Git worktree, the Xcode tools";
const NOT_CHECKED_EMULATOR_APP: &str =
    "the emulator, the installed app, its version, the Git worktree, the Android tools";
const NOT_CHECKED_APK: &str = ", the APK file";
const NOT_CHECKED_SIGN_IN: &str = ", the saved sign-in";
const NOT_CHECKED_NODE: &str = ", the Node that nodePath names";
const DRY_RUN_NODE_NEXT: &str =
    "put Node 24 or newer on PATH, or set QAREN_NODE to its path; a dry run does not use nodePath";
const NEEDS_MODEL_TAIL: &str = ": a dry run sends nothing to the model, so the run can still refuse there; to have a line checked now, quote its target, or write the check as \u{2713} \"text\" without a number";
const NO_KEY_HEAD: &str = "the model must read ";
const NO_KEY_TAIL: &str = " of the plan, and no usable TYPESAFE_API_KEY is set";

// A dry run's own words and line numbers, which masking leaves alone: a short key or input value that spells one of
// them would otherwise hide what was not checked. Only a whole text of one of these forms counts.
pub fn is_dry_run_fact(pointer: &str, text: &str) -> bool {
    fn names_lines(text: &str) -> bool {
        text.strip_prefix("lines ")
            .or_else(|| text.strip_prefix("line "))
            .is_some_and(|numbers| {
                numbers
                    .split(", ")
                    .all(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
            })
    }
    match pointer {
        "/outcomes/not_checked" => {
            let text = text.strip_suffix(NOT_CHECKED_NODE).unwrap_or(text);
            let text = text.strip_suffix(NOT_CHECKED_SIGN_IN).unwrap_or(text);
            let text = text.strip_suffix(NOT_CHECKED_APK).unwrap_or(text);
            [
                NOT_CHECKED_IOS_BUILD,
                NOT_CHECKED_ANDROID_BUILD,
                NOT_CHECKED_IPHONE_APP,
                NOT_CHECKED_SIMULATOR_APP,
                NOT_CHECKED_EMULATOR_APP,
            ]
            .contains(&text)
        }
        "/outcomes/needs_model" => text.strip_suffix(NEEDS_MODEL_TAIL).is_some_and(names_lines),
        "/failure/detail" => text
            .strip_prefix(NO_KEY_HEAD)
            .and_then(|text| text.strip_suffix(NO_KEY_TAIL))
            .is_some_and(names_lines),
        _ => false,
    }
}

// Returned before any device read, lease or run folder, so it names what only the run itself can check.
fn dry_run_receipt(
    runner: &dyn Runner,
    req: &RunRequest,
    physical: bool,
    login: bool,
    configured_node: bool,
    model_lines: &[u64],
) -> Receipt {
    let not_checked = match req.platform {
        Platform::Ios if !req.installed_app => NOT_CHECKED_IOS_BUILD,
        Platform::Android if !req.installed_app => NOT_CHECKED_ANDROID_BUILD,
        Platform::Ios if physical => NOT_CHECKED_IPHONE_APP,
        Platform::Ios => NOT_CHECKED_SIMULATOR_APP,
        Platform::Android => NOT_CHECKED_EMULATOR_APP,
    };
    let mut receipt = Receipt::new(
        verb(req),
        "none",
        ReceiptResult::Planned,
        "planned",
        timefmt::iso8601_utc(runner.now_epoch_ms()),
    );
    let mut not_checked = not_checked.to_string();
    if req.app_file.is_some() {
        not_checked.push_str(NOT_CHECKED_APK);
    }
    if login {
        not_checked.push_str(NOT_CHECKED_SIGN_IN);
    }
    if configured_node {
        not_checked.push_str(NOT_CHECKED_NODE);
    }
    receipt
        .outcomes
        .insert("not_checked".to_string(), not_checked);
    if !model_lines.is_empty() {
        receipt.outcomes.insert(
            "needs_model".to_string(),
            format!("{}{NEEDS_MODEL_TAIL}", named_lines(model_lines)),
        );
    }
    receipt.next_action = "re-run without --dry-run to test the app".to_string();
    events::stage("preflight", StageState::Passed, None, None);
    receipt
}

fn named_lines(lines: &[u64]) -> String {
    let numbers: Vec<String> = lines.iter().map(u64::to_string).collect();
    format!(
        "line{} {}",
        if lines.len() == 1 { "" } else { "s" },
        numbers.join(", ")
    )
}

const JEV_NEXT_ACTION: &str = "this plan has phrase or unrecognised lines that need Jev: set a valid TYPESAFE_API_KEY, or quote every target and \u{2713} line";

// The run's own refusal when its readiness probe has no key to send; the dry run knows it without a call.
fn model_key_missing(runner: &dyn Runner, model_lines: &[u64]) -> Option<Failure> {
    let usable = runner.env_var_os("TYPESAFE_API_KEY").is_some_and(|key| {
        let key = key.to_string_lossy();
        !crate::redact::is_blank_key(&key) && !key.contains(['\r', '\n'])
    });
    (!model_lines.is_empty() && !usable).then(|| {
        let mut failure = Failure::new(
            "preflight",
            FailureCode::JevUnreachable,
            "",
            JEV_NEXT_ACTION,
        );
        failure.detail = crate::redact::OutputText::from_generated(format!(
            "{NO_KEY_HEAD}{}{NO_KEY_TAIL}",
            named_lines(model_lines)
        ));
        failure
    })
}

// Returned before a run record exists, so each next step reaches the receipt as written.
fn refuse_installed_app_pairs(req: &RunRequest) -> Result<(), Failure> {
    if req.fresh_install {
        return Err(installed_app_unsupported(
            "--fresh-install uninstalls the app, and installed-app mode never removes the app it tests",
            "drop --fresh-install; or drop --installed-app to let QaReN install its development build",
        ));
    }
    if req.record {
        return Err(installed_app_unsupported(
            "installed-app mode makes no recording",
            "drop --record",
        ));
    }
    if req.pr.is_some() {
        return Err(installed_app_unsupported(
            "installed-app mode is not available for qaren pr",
            "run qaren check --installed-app instead",
        ));
    }
    Ok(())
}

// Only pre-record failures may escape without teardown.
fn run_inner(
    runner: &mut dyn Runner,
    req: &RunRequest,
    started_ms: u64,
    machine: Result<Option<String>, Failure>,
    preflight_jev: &mut Option<core::JevRollup>,
    preflight_play_protect: &mut Option<PlayProtectSummary>,
    unowned_worktree: &mut Option<(PathBuf, PathBuf)>,
    adb_server_started: &mut Option<u16>,
    interaction: &mut Option<Resolved>,
) -> Result<Receipt, Failure> {
    events::stage("preflight", StageState::Running, None, None);
    let machine = machine?;
    let physical_udid = req
        .device
        .as_deref()
        .filter(|_| req.platform == Platform::Ios)
        .and_then(crate::ios_target::canonical_physical_udid);
    let mock = req.mock_scenario.as_ref();
    let phone =
        |serial: &String| req.platform == Platform::Android && android::is_physical_serial(serial);
    if mock.is_some()
        && (req.installed_app
            || req.continuation.is_some()
            || req.pr.is_some()
            || physical_udid.is_some()
            || req.device.as_ref().is_some_and(phone))
    {
        return Err(mock_scenario::failure(
            "preflight",
            mock_scenario::UNSUPPORTED,
        ));
    }
    if physical_udid.is_some() {
        iphone::refuse_pairs(req)?;
    }
    validate_boot_device(
        req.platform,
        req.device.as_deref(),
        req.boot_device,
        req.restart_device,
        req.shutdown_device_on_exit,
    )?;
    if req.installed_app {
        refuse_installed_app_pairs(req)?;
    }
    let (mut config, config_raw) = CheckConfig::load(&req.config_path)?;
    if config.app_id != "com.rndevagent.testapp"
        && runner.env_var_os(crate::redact::RECOVERY_FIXTURE).is_some()
    {
        return Err(Failure::new(
            "preflight",
            FailureCode::FixtureEnvOutsideTestApp,
            "The recovery fixture is restricted to the Test App. No device was selected.",
            "unset QAREN_RECOVERY_FIXTURE and run the check again",
        ));
    }
    let play_protect_auto_decline =
        (req.platform == Platform::Android).then(|| config.play_protect_auto_decline());
    *preflight_play_protect = play_protect_auto_decline.map(PlayProtectSummary::not_reached);
    let mut video_policy_source =
        match req
            .config_path
            .strip_prefix(&req.project_root)
            .ok()
            .filter(|path| {
                !path
                    .components()
                    .any(|part| part == std::path::Component::ParentDir)
            }) {
            Some(path) => path.display().to_string(),
            None => format!(
                "external config ({})",
                req.config_path
                    .file_name()
                    .unwrap_or_default()
                    .to_string_lossy()
            ),
        };
    let mut login_block_dropped = false;
    let screen_content = req
        .installed_app
        .then(|| match config.installed_app.screen_content {
            Some(declared) => (declared, video_policy_source.clone()),
            None => (ScreenContent::HideText, "installed-app default".to_string()),
        });
    if req.installed_app {
        *interaction = Some(interaction::resolve(
            req.navigation_only,
            config.declared_interaction(),
            InteractionPolicy::Full,
            &video_policy_source,
        ));
    }
    let navigation_only = interaction
        .as_ref()
        .is_some_and(|resolved| resolved.policy == InteractionPolicy::NavigationOnly);
    if let Some(resolved) = interaction.as_ref().filter(|_| navigation_only) {
        eprintln!("▸ navigation-only mode: QaReN sends only taps on listed navigation targets, scrolls and Go back, and on a simulator may close an open keyboard ({})", resolved.source);
    }
    if req.installed_app {
        if config.video == record::VideoPolicy::NonStrict {
            eprintln!("▸ installed-app mode: strict video rules apply; `video: non-strict` in the config is not used");
        }
        config.video = record::VideoPolicy::Strict;
        video_policy_source = "installed-app mode".to_string();
        if config.login_block.is_some() {
            eprintln!(
                "▸ installed-app mode: the login block is not replayed; {}",
                if navigation_only {
                    "sign in on the device by hand"
                } else {
                    "write the login steps in the plan"
                }
            );
            config.login_block = None;
            config.login_marker = None;
            login_block_dropped = true;
        }
    }
    config
        .refuse_private_list_without_strict(&req.config_path)
        .map_err(|refusal| refusal.failure)?;
    crate::redact::hide_listed_texts(config.private_texts());
    let physical_team = match physical_udid {
        Some(_) => Some(iphone::resolve_team(req.team.as_deref(), &config)?),
        None => None,
    };
    config.validate_for_platform(req.platform)?;
    if req.platform == Platform::Ios && physical_udid.is_none() {
        if let Some(workspace) = config.ios.as_ref().and_then(|ios| ios.build.as_ref()) {
            ios::validate_workspace(&req.project_root, workspace)?;
        }
    }
    let configured_node = config.node_path.as_ref().filter(|_| req.node.is_none());
    // nodePath comes from the project under test, so a dry run never starts the program it names.
    let node = req
        .node
        .clone()
        .or_else(|| configured_node.filter(|_| !req.dry_run).map(PathBuf::from))
        .unwrap_or_else(|| PathBuf::from("node"));
    let declared = config
        .package_manager
        .as_deref()
        .and_then(crate::package_manager::Manager::parse);
    preflight_node(runner, &node).map_err(|mut failure| {
        if req.dry_run {
            failure.next_action = OutputText::from_output(DRY_RUN_NODE_NEXT);
        }
        failure
    })?;
    let plan = read_plan(&req.plan_file)?;
    let mut prepared_pr = None;
    let login_source = if let Some(target) = &req.pr {
        let (repo_root, project_rel) = locate_worktree(runner, &req.project_root)?;
        let app_rel = selected_app_rel(req, &repo_root)?;
        let info = github::pr_view(runner, &target.target, &repo_root)?;
        if let Some(asked) = target.commit.as_ref().filter(|c| **c != info.head_ref_oid) {
            return Err(Failure::new(
                "pr",
                FailureCode::PrHeadMoved,
                format!(
                    "the pull request's head is {}, not the requested commit {asked}; nothing of it was fetched or run",
                    info.head_ref_oid
                ),
                "name the commit to test with --commit, then re-run",
            ));
        }
        worktree::fetch_head(runner, &repo_root, &info)?;
        let content = match config.login_block.as_deref() {
            Some(slug) => {
                worktree::login_at_head(runner, &repo_root, &info.head_ref_oid, &app_rel, slug)?
            }
            None => None,
        };
        prepared_pr = Some(PrState {
            info,
            repo_root,
            project_rel,
            app_rel,
            withheld: None,
        });
        serde_json::json!({ "kind": "git", "content": content })
    } else {
        serde_json::json!({ "kind": "owned", "appRoot": app_root_for(&req.config_path, &req.project_root)? })
    };
    let inventory = input_inventory(
        runner,
        &node,
        &req.runtime_dir,
        &plan,
        &req.plan_file,
        &config,
        req.platform,
        &login_source,
        mock,
    )?;
    let login_steps = preflight::login_steps(&inventory)
        .ok_or_else(|| mock_scenario::failure("preflight", mock_scenario::PROTOCOL))?;
    let names = inventory_names(&inventory)?;
    // Before any secret is asked for: the mode types nothing, so no input can be used.
    if navigation_only && !names.is_empty() {
        return Err(Failure::new(
            "preflight",
            FailureCode::PlanNotNavigationOnly,
            "the plan declares inputs; navigation-only mode types nothing",
            "remove the lines that use an input",
        ));
    }
    // A pull request's login block may only use inputs the owner's plan or login block declares.
    if req.pr.is_some() && config.login_block.is_some() {
        let owned = serde_json::json!({ "kind": "owned", "appRoot": app_root_for(&req.config_path, &req.project_root)? });
        let owner_inventory = input_inventory(
            runner,
            &node,
            &req.runtime_dir,
            &plan,
            &req.plan_file,
            &config,
            req.platform,
            &owned,
            mock,
        )?;
        let declared = inventory_names(&owner_inventory)?;
        let undeclared: Vec<_> = names
            .iter()
            .filter(|name| !declared.contains(name))
            .cloned()
            .collect();
        if !undeclared.is_empty() {
            return Err(Failure::new(
                "preflight",
                FailureCode::PlanInputMissing,
                format!(
                    "the pull request's login block names runtime inputs the owner's plan and login block do not declare: {}",
                    crate::redact::redact_inputs(&undeclared.join(", "))
                ),
                "declare these inputs in the plan or the checked-out login block, or remove them from the pull request's login block; if the checkout's saved blocks are not used, `qaren doctor` says why",
            ));
        }
        let candidate_non_secret = non_secret_names(&inventory, &names)?;
        let owner_non_secret = non_secret_names(&owner_inventory, &declared)?;
        if names
            .iter()
            .any(|name| candidate_non_secret.contains(name) != owner_non_secret.contains(name))
        {
            return Err(input_refused());
        }
    }
    let input_owner = crate::redact::capture_input_scope().expect("run input scope");
    let mut resolved_inputs = input_owner.admit(&names)?;
    let test_pii = non_secret_names(&inventory, &names)?;
    // Before any device work: the source run must be readable, and every input it typed must be known here so its
    // values stay masked on the screens this walk inherits. A relaunch never waives the inputs.
    let continued_from = match &req.continuation {
        None => None,
        Some(request) => Some(
            match crate::continuation::source_process(&req.runs_root, &request.from_run) {
                Ok(source) => {
                    let missing = crate::continuation::missing_inputs(&source.inputs, |name| {
                        input_owner.exported(name)
                    });
                    if !missing.is_empty() {
                        return Err(crate::continuation::inputs_missing_failure(
                            &request.from_run,
                            &missing,
                        ));
                    }
                    if !source.inputs.names.is_empty() {
                        let key = crate::continuation::verifier_key(&req.runs_root);
                        let changed = crate::continuation::changed_inputs(
                            &source.inputs,
                            key.as_ref(),
                            |name| input_owner.value_of(name),
                        );
                        if !changed.is_empty() {
                            return Err(crate::continuation::inputs_changed_failure(
                                &request.from_run,
                                &changed,
                            ));
                        }
                    }
                    resolved_inputs.inherit(&source.inputs.names, source.inputs.strict)?;
                    Ok(source)
                }
                // A mocked source is refused for good: its app state never came from a real server.
                Err(unproven)
                    if request.relaunch_if_unproven
                        && unproven.failure.code != FailureCode::MockScenarioUnsupported =>
                {
                    Err(unproven.reason)
                }
                Err(unproven) => return Err(unproven.failure),
            },
        ),
    };
    resolved_inputs.declare_test_pii(&test_pii);
    // Like its inputs, the source run's private text reaches this run however it opens the app. A relaunch from a
    // source with no readable app record cannot know what that run typed or saw, and the relaunched app keeps its
    // data, so it counts as private history and as answered requests.
    let (inherited_history, inherited_answers) = match &continued_from {
        Some(Ok(source)) => (source.private_history, source.answered_requests),
        Some(Err(_)) => (true, true),
        None => (false, false),
    };
    // A run continued from this one inherits every name this run masked, its own and the ones it inherited.
    let input_record = crate::continuation::InputRecord {
        strict: names.iter().any(|name| !test_pii.contains(name))
            || resolved_inputs.inherited_strict(),
        names: resolved_inputs
            .names()
            .iter()
            .chain(resolved_inputs.inherited())
            .cloned()
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect(),
        verifiers: Default::default(),
    };
    // Installed-app mode set the policy to strict above, so it prints no notice.
    if let Some(notice) = video_policy_notice(config.video, &req.config_path) {
        eprintln!("{notice}");
    }
    let login_snapshot = inventory.get("loginSnapshot").cloned();
    let (prepared, required_app, model_lines) = preflight_inputs(
        runner,
        &node,
        &req.runtime_dir,
        &plan,
        &req.plan_file,
        &config,
        req.platform,
        &inventory,
        &resolved_inputs,
        preflight_jev,
        req.installed_app,
        physical_udid.is_some(),
        screen_content.as_ref().map(|(policy, _)| *policy),
        navigation_only.then(|| config.navigation_targets()),
        mock,
        inherited_history && req.platform == Platform::Android,
        matches!(continued_from, Some(Ok(_))) && req.platform == Platform::Android,
        req.dry_run,
    )?;
    // The parser read the file by path; the walk must use the bytes that passed.
    if read_plan(&req.plan_file)? != plan {
        return Err(Failure::new(
            "preflight",
            FailureCode::PlanUnparseable,
            format!(
                "{} changed while it was being validated",
                req.plan_file.display()
            ),
            "leave the plan file alone during the run, then re-run",
        ));
    }
    let fixture_lines = request_fixtures::references(&prepared);
    let fixtures = match (fixture_lines.is_empty(), &prepared_pr) {
        (true, _) => None,
        (false, Some(pr)) => Some(request_fixtures::read_at_head(
            runner,
            &pr.repo_root,
            &pr.info.head_ref_oid,
            &pr.app_rel,
            &fixture_lines,
        )),
        (false, None) => Some(request_fixtures::read_local(
            &app_root_for(&req.config_path, &req.project_root)?,
            &fixture_lines,
        )),
    };
    // A cancelled git command reads like a file that cannot be read.
    ensure_running(runner, "preflight")?;
    let fixtures = fixtures.transpose()?;
    let answered_requests = fixtures.is_some() || inherited_answers;
    if answered_requests {
        crate::redact::withhold_for_request_fixtures();
    }
    if req.pr.is_none() && config.login_block.is_some() {
        let again = input_inventory(
            runner,
            &node,
            &req.runtime_dir,
            &plan,
            &req.plan_file,
            &config,
            req.platform,
            &login_source,
            mock,
        )?;
        if again != inventory {
            return Err(changed_inventory(mock, &inventory, &again));
        }
    }
    if req.dry_run {
        if let Some(failure) = model_key_missing(runner, &model_lines) {
            return Err(failure);
        }
        return Ok(dry_run_receipt(
            runner,
            req,
            physical_udid.is_some(),
            config.login_block.is_some(),
            configured_node.is_some(),
            &model_lines,
        ));
    }
    refuse_ios_off_macos(req.host_os, req.platform)?;
    if req.platform == Platform::Ios && !req.installed_app {
        prepare::check_cache_root(&req.native_cache_root)?;
    }
    // Read before any device is borrowed, so a file aapt2 cannot read never costs a lease.
    let supplied_apk = match &req.app_file {
        Some(path) => Some(crate::app_file::read(
            runner,
            req.android_home.as_deref(),
            path,
        )?),
        None => None,
    };
    // A continued check runs on the source run's device unless --device names another, which decides as other_device.
    let source_device = continued_from
        .as_ref()
        .and_then(|source| source.as_ref().ok())
        .map(|source| source.device.as_str());
    let physical = match (&physical_udid, physical_team) {
        (Some(udid), Some((team, products))) => Some(iphone::admit(
            runner,
            udid,
            team,
            products,
            &config.app_id,
            required_app.as_ref(),
        )?),
        _ => None,
    };
    let mut device = match &physical {
        // The model names the phone in output; its name is the owner's own text and is never read.
        Some(admitted) => Device {
            id: admitted.iphone.hardware_udid.clone(),
            name: admitted.iphone.product_type.clone(),
            ios: Some(IosTarget::Physical(admitted.iphone.clone())),
            android: None,
            needs_boot: false,
            booted_at_ms: None,
            lock_note: None,
        },
        None => resolve_device(
            runner,
            req.platform,
            req.device.as_deref().or(source_device),
            req.boot_device || req.restart_device,
            req.shutdown_device_on_exit,
            req.android_home.as_deref(),
            config.deadlines.device_boot_seconds,
            adb_server_started,
        )?,
    };
    if mock.is_some()
        && device
            .android
            .as_ref()
            .is_some_and(|android| android.physical)
    {
        return Err(mock_scenario::failure(
            "preflight",
            mock_scenario::UNSUPPORTED,
        ));
    }
    if let Some(android) = device.android.as_ref().filter(|_| req.installed_app) {
        // Proven on emulators only; a phone adds a USB claim and its own install protection to the start.
        if android.physical {
            return Err(installed_app_unsupported(
                "installed-app mode on Android supports emulators only in this version",
                "install the release APK on an Android emulator and pass its serial with --device; or drop --installed-app",
            ));
        }
        // The APK is read in place with the device's own unzip, which Android ships from 9 (API 28).
        if android.api_level < 28 {
            return Err(installed_app_unsupported(
                &format!(
                    "installed-app mode on Android needs Android 9 (API 28) or later; {} runs API {}",
                    android.serial, android.api_level
                ),
                "install the release APK on an emulator running Android 9 or later and pass its serial with --device; or drop --installed-app",
            ));
        }
    }
    if let (Some(apk), Some(android)) = (&supplied_apk, device.android.as_ref()) {
        crate::app_file::check_suitable(
            apk,
            &config.app_id,
            config.dev_client_scheme.as_deref().unwrap_or_default(),
            android,
        )?;
    }
    let android_env = device.android.as_ref().map(|borrowed| core::AndroidEnv {
        serial: borrowed.serial.clone(),
        server_port: borrowed.server_port,
        platform_tools: android::adb_path(req.android_home.as_deref().unwrap_or_default())
            .parent()
            .expect("adb lives in platform-tools")
            .to_path_buf(),
    });
    let mut run_id = format!("check-{}", timefmt::compact_utc(started_ms));
    let mut run_dir = RunRecord::run_dir(&req.runs_root, &run_id);
    let mut run_claim = None;
    let mut project_root = req.project_root.clone();
    let mut pr_state = None;
    if let Some(pr) = prepared_pr {
        let PrState {
            info,
            repo_root,
            project_rel,
            app_rel,
            withheld,
        } = pr;
        let claim = claim_run_dir(&req.runs_root, &run_id)?;
        run_id = claim.run_id.clone();
        run_dir = claim.path.clone();
        run_claim = Some(claim);
        start_events(runner, req, &run_id, &run_dir);
        let wt = worktree::pr_worktree_path(&run_dir);
        // ponytail: until run.json exists only this process knows the worktree; a SIGKILL here
        // leaves it under the run directory for `git worktree prune`; add durable intent if that bites.
        *unowned_worktree = Some((repo_root.clone(), wt.clone()));
        worktree::add_prepared(runner, &repo_root, &info, &wt)?;
        refuse_linked_project_path(&wt, &project_rel)?;
        project_root = if project_rel == "." {
            wt.clone()
        } else {
            wt.join(&project_rel)
        };
        candidate::check_head_manager_inputs(runner, &wt, &project_root, &info.head_ref_oid)?;
        if req.platform == Platform::Ios {
            if let Some(workspace) = config.ios.as_ref().and_then(|ios| ios.build.as_ref()) {
                ios::validate_workspace(&project_root, workspace)?;
            }
        }
        pr_state = Some(PrState {
            info,
            repo_root,
            project_rel,
            app_rel,
            withheld,
        });
    }
    // In `qaren pr` this is the app's folder in the worktree, so blocks are read, replayed and saved there.
    let app_root = match &pr_state {
        Some(pr) => worktree::app_root(&worktree::pr_worktree_path(&run_dir), &pr.app_rel)?,
        None => app_root_for(&req.config_path, &project_root)?,
    };
    if pr_state.is_some() && config.login_block.is_some() {
        let actual_source = serde_json::json!({ "kind": "owned", "appRoot": app_root });
        let actual = input_inventory(
            runner,
            &node,
            &req.runtime_dir,
            &plan,
            &req.plan_file,
            &config,
            req.platform,
            &actual_source,
            mock,
        )?;
        if actual != inventory {
            return Err(input_refused());
        }
    }
    if let Some(pinned) = fixtures.as_ref().filter(|_| pr_state.is_some()) {
        request_fixtures::verify_checkout(&app_root, &fixture_lines, pinned)?;
    }
    let (repo_root, project_rel) = locate_worktree(runner, &project_root)?;
    let mut scenario = build_scenario(&config, req.platform, &device, &repo_root, &project_rel);
    scenario.validate()?;
    let resolved = candidate::resolve_with(
        runner,
        &scenario,
        &project_root,
        candidate::Resolve {
            app_root: Some(&app_root),
            declared,
            pull_request: pr_state.as_ref().zip(req.pr.as_ref()).map(|(pr, asked)| worktree::PullRequest {
                checkout: &pr.repo_root,
                target: &asked.target,
                info: &pr.info,
            }),
            provenance_only: req.installed_app,
        },
    )?;
    let cand = resolved.candidate;
    scenario.deps.registry_auth_env = resolved.granted;
    if let Some(pr) = &mut pr_state {
        pr.withheld = resolved.withheld;
    }
    let continuation = match (continued_from, &req.continuation) {
        (Some(source), Some(request)) => Some(crate::continuation::Pending {
            from_run: request.from_run.clone(),
            relaunch_if_unproven: request.relaunch_if_unproven,
            source,
            here: crate::continuation::Here {
                device: device.id.clone(),
                app_id: config.app_id.clone(),
                metro_port: config.metro_port,
                app_root: app_root.clone(),
                source: crate::continuation::SourceFingerprint::of(&cand),
            },
        }),
        _ => None,
    };
    if let Some(pr) = &pr_state {
        if cand.git_sha != pr.info.head_ref_oid || cand.git_dirty {
            return Err(pr_failure(format!(
                "the worktree is at {} (dirty={}), not the clean pull request head {}",
                cand.git_sha, cand.git_dirty, pr.info.head_ref_oid
            )));
        }
    }
    let probe = if req.installed_app {
        prepare::check_installed_prereqs(runner, req.platform, req.android_home.as_deref())?;
        ensure_running(runner, "prereqs")?;
        None
    } else {
        prepare::check_prereqs(runner, &scenario, req.android_home.as_deref(), cand.manager())?;
        if cand.manager() != crate::package_manager::Manager::Pnpm {
            ensure_running(runner, "prereqs")?;
            None
        } else {
        let probe = crate::adapters::pnpm::prove_group(
            runner,
            &crate::adapters::pnpm::group_probe_spec(&cand.project_root),
            crate::adapters::pnpm::PROBE_ATTEMPTS,
            config.deadlines.install_deps_seconds,
        );
        ensure_running(runner, "prereqs")?;
        match probe.outcome {
            crate::adapters::pnpm::GroupOutcome::Proved => {}
            crate::adapters::pnpm::GroupOutcome::Unproven => {
                return Err(Failure::new(
                    "prereqs",
                    FailureCode::PnpmProcessGroupUnsupported,
                    format!(
                        "{}; its exec launch did not prove that it preserves QaReN's process group ({})",
                        crate::adapters::pnpm::source_detail(runner),
                        probe.attempts.last().unwrap().output.summary()
                    ),
                    crate::adapters::pnpm::GROUP_FIX,
                ));
            }
            crate::adapters::pnpm::GroupOutcome::NoTerminal(reason) => {
                return Err(crate::adapters::pnpm::no_terminal("prereqs", crate::package_manager::Manager::Pnpm, &reason));
            }
            crate::adapters::pnpm::GroupOutcome::TimedOut => {
                let durations: Vec<String> = probe
                    .attempts
                    .iter()
                    .map(|a| a.output.duration_ms.to_string())
                    .collect();
                let load = match crate::core::host_load_1m() {
                    Some(load) => format!("host 1-minute load {load:.1}"),
                    None => "host load unavailable".to_string(),
                };
                return Err(Failure::new(
                    "prereqs",
                    FailureCode::PnpmProbeTimedOut,
                    format!(
                        "{}; its exec probe timed out on {} attempt(s) ({} ms) within {} ms and proved nothing about process groups; the host is likely busy ({load})",
                        crate::adapters::pnpm::source_detail(runner),
                        probe.attempts.len(),
                        durations.join(", "),
                        probe.elapsed_ms
                    ),
                    "re-run qaren check when the machine is less loaded, or run qaren doctor",
                ));
            }
        }
        Some(probe)
        }
    };
    let mock_launch = mock
        .map(|name| {
            let nonce = mock_scenario::MockNonce::generate(runner.random_source())
                .map_err(|_| mock_scenario::entropy_failure())?;
            Ok(mock_scenario::MockLaunchSpec {
                name: name.clone(),
                nonce,
            })
        })
        .transpose()?;
    std::fs::create_dir_all(&req.runs_root).map_err(|e| {
        Failure::new(
            "preflight",
            FailureCode::RunRecordUpdateFailed,
            format!("cannot create {}: {e}", req.runs_root.display()),
            "check the run directory permissions",
        )
    })?;
    preflight_disk(runner, &req.runs_root, &project_root)?;

    if run_claim.is_none() {
        let claim = claim_run_dir(&req.runs_root, &run_id)?;
        run_id = claim.run_id.clone();
        run_dir = claim.path.clone();
        run_claim = Some(claim);
    }
    let identity = capture_pid_identity(runner, std::process::id() as i32);
    let mut recovered = None;
    let lease = match lease::try_acquire(
        runner,
        &req.lock_root,
        req.platform,
        &device.id,
        &run_id,
        identity.clone(),
    ) {
        Ok(lease) => lease,
        Err(busy) if busy.failure.code == FailureCode::DeviceBusy && physical.is_some() => {
            return Err(iphone::lease_busy(
                busy.holder.as_ref().map(|holder| holder.run_id.as_str()),
            ));
        }
        Err(busy) if busy.failure.code == FailureCode::DeviceBusy => {
            if req.installed_app {
                if let Some(holder) =
                    crate::commands::cleanup::dead_holder_owns_simulator(&req.runs_root, &busy)
                {
                    return Err(Failure::new(
                        "lease",
                        FailureCode::DeviceBusy,
                        format!("the device lease is held by unfinished run {holder}, which created this simulator; cleaning that run up can delete the simulator and every app on it"),
                        format!("use a simulator QaReN did not create; or run qaren cleanup {holder} --json yourself if this simulator may be deleted"),
                    ));
                }
            }
            recovered = Some(crate::commands::cleanup::reclaim_dead_holder_with_runtime(
                runner,
                &req.runs_root,
                &busy,
                Some((&node, &req.runtime_dir)),
            )?);
            lease::acquire(
                runner,
                &req.lock_root,
                req.platform,
                &device.id,
                &run_id,
                identity.clone(),
            )?
        }
        Err(busy) => return Err(busy.failure),
    };
    // After reclaim, so a dead holder's surviving Metro is stopped by its own cleanup first.
    if !req.installed_app {
        if let Err(f) = prepare::check_port_free(runner, config.metro_port) {
            return Err(lease::release_or_annotate(&lease, f));
        }
    }

    if pr_state.is_none() {
        start_events(runner, req, &run_id, &run_dir);
    }
    let mut resources = Resources::default();
    resources.lease = Some(lease.clone());
    resources.device_borrowed = true;
    resources.ios_simulator = match &device.ios {
        Some(IosTarget::Simulator {
            device_type,
            runtime,
        }) => Some(IosSimResource {
            udid: device.id.clone(),
            name: device.name.clone(),
            device_type: device_type.clone(),
            runtime: runtime.clone(),
            boot_authorized: req.boot_device || req.restart_device,
            owned_by_run: false,
            booted_proven_at: device.booted_at_ms.map(timefmt::iso8601_utc),
        }),
        _ => None,
    };
    resources.ios_physical = physical
        .as_ref()
        .map(|admitted| admitted.resource(&*runner, &req.runtime_dir, &project_root));
    if let Some(borrowed) = &device.android {
        let home = req
            .android_home
            .as_deref()
            .expect("resolved with ANDROID_HOME");
        resources.adb_path = Some(android::adb_path(home));
        resources.adb_local_serial = Some(borrowed.serial.clone());
        let BorrowedAndroid {
            serial,
            server_port,
            api_level,
            abi,
            physical,
        } = borrowed.clone();
        if physical {
            resources.android_device = Some(BorrowedDeviceResource {
                serial,
                model: device.name.clone(),
                server_port,
                api_level,
                abi,
            });
        } else {
            resources.android_emulator = Some(BorrowedEmulatorResource {
                serial,
                avd: device.name.clone(),
                server_port,
                api_level,
                abi,
            });
        }
    }
    resources.pr_worktree = unowned_worktree
        .as_ref()
        .map(|(repo_root, path)| PrWorktreeResource {
            repo_root: repo_root.clone(),
            path: path.clone(),
        });
    let record = RunRecord {
        schema: RUN_SCHEMA.to_string(),
        run_id: run_id.clone(),
        created_at: timefmt::iso8601_utc(started_ms),
        machine,
        scenario,
        scenario_path: req.config_path.clone(),
        scenario_sha256: sha256_hex(config_raw.as_bytes()),
        plan_sha256: Some(plan_identity(&plan).0),
        plan_marker_lines: Some(plan_identity(&plan).1),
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
        play_protect: preflight_play_protect.clone(),
        app_process: None,
        mock: mock.cloned().map(MockSummary::requested),
        continuation: None,
        pace_ms: req.pace_ms,
    };
    if let Err(f) = record.save(&req.runs_root) {
        return Err(lease::release_or_annotate(&lease, f));
    }
    run_claim.as_mut().unwrap().record_owned = true;
    *unowned_worktree = None;
    let ctx = Ctx {
        runner,
        runs_root: req.runs_root.clone(),
        native_cache_root: req.native_cache_root.clone(),
        native_store_entry: None,
        plan_fingerprint: None,
        ios_observation: None,
        linkage_before_build: None,
        ios_generated_native: false,
        record,
        started_ms,
        timings: Vec::new(),
        notes: [
            ("video_policy".into(), config.video.as_str().into()),
            ("video_policy_source".into(), video_policy_source.clone()),
        ]
        .into_iter()
        .chain(screen_content.iter().flat_map(|(policy, source)| {
            [
                ("screen_content_policy".into(), policy.as_str().into()),
                ("screen_content_policy_source".into(), source.clone()),
            ]
        }))
        .chain(login_block_dropped.then(|| {
            (
                "login_block".to_string(),
                "not replayed in installed-app mode".to_string(),
            )
        }))
        .chain(adb_server_started.map(adb_server_note))
        .chain(interaction.iter().flat_map(Resolved::outcomes))
        .chain(device.lock_note.clone())
        .collect(),
        verb: verb(req),
        bundle_requests_at_launch: None,
        app_launched_ms: None,
        android_launch_url: None,
        manifest_warm: None,
        lane_owned: req.platform == Platform::Ios
            && (req.boot_device || req.restart_device || req.fresh_install),
        build_deadline_ms: None,
        build_limit: None,
        mock_launch,
        check_video: None,
        host_wait_ms: 0,
        continuation,
    };
    let supplied_copy_path = supplied_apk
        .as_ref()
        .map(|_| run_dir.join(crate::app_file::COPY_NAME));
    // resolved_inputs borrows the scope, so the move closure takes a reference, never the scope itself.
    let input_values: &crate::redact::InputValues = &input_owner;
    // Returning a receipt prevents ? from escaping this resource-owning scope.
    let held = move |mut ctx: Ctx<'_>| -> Receipt {
        let finish_failed = |ctx: Ctx, failure: Failure| {
            finish_failed(ctx, &node, &req.runtime_dir, failure, false)
        };
        if let Some(probe) = probe.as_ref().filter(|probe| probe.attempts.len() > 1) {
            for (i, attempt) in probe.attempts.iter().enumerate() {
                let label = format!("pnpm-group-probe_attempt_{}", i + 1);
                ctx.timings
                    .push((label.clone(), attempt.output.duration_ms));
                let what = if attempt.output.timed_out {
                    format!("timed out after {}ms", attempt.output.duration_ms)
                } else {
                    "process group proved".to_string()
                };
                ctx.notes.push((
                    label,
                    format!("{what}; timeout_seconds={}", attempt.timeout_seconds),
                ));
            }
        }
        if let Some(earlier) = &recovered {
            ctx.notes
                .push(("recovered_run".to_string(), earlier.clone()));
        }
        if let Some(run_id) = &lease.released_orphan {
            let note = if physical.is_some() {
                format!("released this iPhone's device lease left by run {run_id}: its process and work group are gone and it has no run record")
            } else {
                lease::orphan_note(&lease.lock_dir, run_id)
            };
            ctx.notes.push(("device_lease".to_string(), note));
        }
        // Copied before anything else in the run can take time, so the file is read once more as soon as possible.
        let supplied_copy = match &supplied_apk {
            Some(apk) => match crate::app_file::copy_into(apk, &run_dir) {
                Ok(copy) => Some(copy),
                Err(f) => return finish_failed(ctx, f),
            },
            None => None,
        };
        // The `usb-<serial>` claim `prepare android_usb` and handoff take, so the two routes exclude each other.
        if let Some(phone) = device.android.as_ref().filter(|a| a.physical) {
            if let Err(f) = prepare::claim_usb_device(&mut ctx, &req.lock_root, &phone.serial) {
                return finish_failed(ctx, f);
            }
        }
        if device.android.is_some() && !req.installed_app {
            if let Err(f) = prepare::check_device_metro_port(&mut ctx) {
                return finish_failed(ctx, f);
            }
        }
        // AI-468: on the leased simulator QaReN acts at most twice across both driver checks of the run: it stops a
        // foreign runner app, and stops and removes one that came back after its stop. Each action first proves
        // this run still holds the lease.
        let mut reclaim_budget = reclaim::ReclaimBudget::default();
        let reclaim_scope = reclaim::ReclaimScope {
            node: &node,
            runtime_dir: &req.runtime_dir,
            worktree: &project_root,
            udid: &device.id,
            app_id: &config.app_id,
        };
        let mut lease_held = || {
            crate::buildplan::read_holder(&lease.lock_dir)
                .is_some_and(|h| h.holder == lease.holder && h.run_id == lease.run_id)
        };
        // A UI driver already on the device is found here, before dependencies, the build and the launch. A run
        // that removes the app or changes the device makes its own strict admission before dependencies below.
        if physical.is_none()
            && !(req.fresh_install
                || req.boot_device
                || req.restart_device
                || req.shutdown_device_on_exit)
        {
            let checked = match req.platform {
                Platform::Ios => reclaim::check_and_reclaim(
                    ctx.runner,
                    reclaim::Stage::Preflight,
                    &reclaim_scope,
                    &mut reclaim_budget,
                    &mut lease_held,
                ),
                Platform::Android => core::foreign_driver_preflight(
                    ctx.runner,
                    &node,
                    &req.runtime_dir,
                    &project_root,
                    &device.id,
                    android_env.as_ref(),
                )
                .map_err(reclaim::Refusal::from),
            };
            match checked {
                Ok(notes) => ctx.notes.extend(notes),
                Err(refused) => {
                    ctx.notes.extend(refused.notes);
                    return finish_failed(ctx, refused.failure);
                }
            }
        }
        let t = ctx.mark("preflight", started_ms);
        events::stage("preflight", StageState::Passed, None, None);
        events::stage("deps", StageState::Running, None, None);
        if let Err(f) = ensure_running(&*ctx.runner, "deps") {
            return finish_failed(ctx, f);
        }

        if recovered.is_some() && req.platform == Platform::Ios {
            let refreshed = match resolve_device(
                ctx.runner,
                req.platform,
                Some(&device.id),
                req.boot_device || req.restart_device,
                req.shutdown_device_on_exit,
                req.android_home.as_deref(),
                ctx.record.scenario.deadlines.device_boot_seconds,
                &mut None,
            ) {
                Ok(refreshed) => refreshed,
                Err(f) => return finish_failed(ctx, f),
            };
            if refreshed.ios != device.ios {
                return finish_failed(
                    ctx,
                    Failure::new(
                        "device",
                        FailureCode::DeviceUnavailable,
                        "selected simulator runtime or device type changed during lease recovery",
                        "check the exact --device UUID and simulator inventory, then re-run",
                    ),
                );
            }
            device.needs_boot = refreshed.needs_boot;
            if let Some(sim) = ctx.record.resources.ios_simulator.as_mut() {
                sim.booted_proven_at = refreshed.booted_at_ms.map(timefmt::iso8601_utc);
            }
        }

        let ios_lifecycle = req.boot_device || req.restart_device || req.shutdown_device_on_exit;
        if req.platform == Platform::Ios && (req.fresh_install || ios_lifecycle) {
            match core::fresh_install_admission(
                ctx.runner,
                &node,
                &req.runtime_dir,
                &project_root,
                &device.id,
                None,
                None,
            ) {
                Ok(summary) => ctx
                    .notes
                    .push(("admission_before_deps".into(), summary.note())),
                Err(f) => return finish_failed(ctx, f),
            }
        }
        if req.platform == Platform::Ios && !req.installed_app {
            if let Err(f) = install_run_deps(&mut ctx, &config, pr_state.as_ref(), &req.lock_root) {
                return finish_failed(ctx, f);
            }
            if let Err(f) = ios::require_build_for(
                ctx.runner,
                &ctx.record.candidate.project_root,
                ctx.record.scenario.build.ios_workspace.as_ref(),
                ctx.record.candidate.manager(),
                true,
            ) {
                return finish_failed(ctx, f);
            }
        }
        // Last proof before anything destructive; ios_lifecycle options are iOS-only.
        if req.fresh_install || ios_lifecycle {
            match core::fresh_install_admission(
                ctx.runner,
                &node,
                &req.runtime_dir,
                &project_root,
                &device.id,
                android_env.as_ref(),
                None,
            ) {
                Ok(summary) => ctx
                    .notes
                    .push(("admission_before_mutation".into(), summary.note())),
                Err(f) => return finish_failed(ctx, f),
            }
        }
        if req.shutdown_device_on_exit {
            if let Err(f) = ensure_running(&*ctx.runner, "deps") {
                return finish_failed(ctx, f);
            }
            let prev = ctx.record.resources.borrowed_ios_stop();
            if let Err(f) = ctx.record.resources.arm_borrowed_ios_stop() {
                return finish_failed(ctx, f);
            }
            // The flag also asks for the simulator's log store to go after the proven shutdown.
            ctx.record.resources.clear_log_on_stop = true;
            if let Err(f) = ctx.save() {
                ctx.record.resources.revert_borrowed_ios_stop(prev);
                ctx.record.resources.clear_log_on_stop = false;
                return finish_failed(ctx, f);
            }
        }
        if req.boot_device || req.restart_device {
            let mut restart_shutdown_unresolved = false;
            if let Err(f) = boot_selected_device(
                &mut ctx,
                &device,
                req.restart_device,
                &mut restart_shutdown_unresolved,
            ) {
                return self::finish_failed(
                    ctx,
                    &node,
                    &req.runtime_dir,
                    f,
                    restart_shutdown_unresolved && !req.shutdown_device_on_exit,
                );
            }
        }
        if req.platform == Platform::Ios && !req.installed_app {
            if let Some(notice) = non_development_notice(ctx.runner, &device.id, &config.app_id) {
                eprintln!("▸ {notice}");
                ctx.notes
                    .push(("non_development_app_installed".to_string(), notice));
            }
        }
        if req.fresh_install {
            if let Err(f) = reset_app(&mut ctx, &device.id, &config.app_id, android_env.as_ref()) {
                return finish_failed(ctx, f);
            }
        }

        if req.platform == Platform::Android && !req.installed_app {
            if let Err(f) = install_run_deps(&mut ctx, &config, pr_state.as_ref(), &req.lock_root) {
                return finish_failed(ctx, f);
            }
        }
        let t = ctx.mark("deps", t);
        events::stage("deps", StageState::Passed, None, None);
        let (t, installed_identity) = if req.installed_app {
            events::stage(
                "build_decision",
                StageState::Passed,
                Some("installed"),
                None,
            );
            events::stage("prebuild", StageState::Skipped, None, None);
            // The phone's runner is built before the app is launched, so a signing refusal leaves the
            // phone as admission found it.
            if let Some(admitted) = &physical {
                events::stage("native_build", StageState::Running, None, None);
                if let Err(f) = iphone::build_runner(&mut ctx, &node, &req.runtime_dir, admitted) {
                    return finish_failed(ctx, f);
                }
                events::stage("native_build", StageState::Passed, None, None);
            } else {
                events::stage("native_build", StageState::Skipped, None, None);
            }
            events::stage("install_launch_ready", StageState::Running, None, None);
            let js = match &physical {
                Some(admitted) => match iphone::launch(&mut ctx, admitted, &config.app_id) {
                    Ok(()) => None,
                    Err(f) => return finish_failed(ctx, f),
                },
                None => match prepare::launch_installed_app(&mut ctx, required_app.as_ref()) {
                    Ok(js) => Some(js),
                    Err(f) => return finish_failed(ctx, f),
                },
            };
            if let Some(required) = &required_app {
                ctx.notes.push((
                    "required_app".to_string(),
                    format!("matched: {}", required.describe()),
                ));
            }
            events::stage("install_launch_ready", StageState::Passed, None, None);
            events::stage("verify", StageState::Skipped, None, None);
            (ctx.mark("install_launch_ready", t), js)
        } else {
            if let Err(f) = ensure_running(&*ctx.runner, "build") {
                return finish_failed(ctx, f);
            }
            events::stage("build_decision", StageState::Running, None, None);

            // A supplied APK is the build: no fingerprint, cache read or build decision of QaReN's own.
            let plan_decision = match (&supplied_apk, &supplied_copy) {
                (Some(apk), Some(copy)) => {
                    ctx.record.runtime_version =
                        Some(crate::expo_updates::RuntimeVersion::android());
                    crate::app_file::build_plan(apk, copy.clone())
                }
                _ => match prepare::plan_build(&mut ctx) {
                    Ok(plan) => plan,
                    Err(f) => return finish_failed(ctx, f),
                },
            };
            ctx.record.build = Some(plan_decision.clone());
            if req.no_build && plan_decision.decision != BuildDecision::Reuse {
                return finish_failed(ctx, native_build_required(&plan_decision));
            }
            if plan_decision.decision != BuildDecision::Reuse {
                // A native build installs a new bundle, which ends the kept process: decide before building.
                if let Err(f) = prepare::decide_continuation(&mut ctx, &plan_decision, None) {
                    return finish_failed(ctx, f);
                }
            }
            if plan_decision.decision == BuildDecision::Clean && req.platform == Platform::Ios {
                let shortfall = match tightest_volume(ctx.runner, &[&req.runs_root, &project_root])
                {
                    Ok((kb, path)) => clean_ios_build_shortfall(kb, path),
                    Err(f) => return finish_failed(ctx, f),
                };
                if let Some(detail) = shortfall {
                    // The receipt's next action becomes `qaren cleanup` once resources are owned, so the detail carries the remedy.
                    let detail = format!("{detail}; {FREE_DISK_FIX}");
                    let f = Failure::new(
                        "build",
                        FailureCode::DiskBudgetExceeded,
                        detail,
                        FREE_DISK_FIX,
                    );
                    return finish_failed(ctx, f);
                }
            }
            // iOS claims its build lock inside build_ios_locked, so the lock covers only the build.
            let ios_build =
                plan_decision.decision != BuildDecision::Reuse && req.platform == Platform::Ios;
            if plan_decision.decision != BuildDecision::Reuse && !ios_build {
                if let Err(f) = prepare::claim_build_lock(&mut ctx, &req.lock_root) {
                    return finish_failed(ctx, f);
                }
            }
            ctx.record.phase = Phase::ResourcesAllocated;
            if let Err(f) = ctx.save() {
                return finish_failed(ctx, f);
            }
            let t = ctx.mark("plan", t);
            let decision = if plan_decision.is_supplied() {
                "supplied"
            } else {
                plan_decision.decision.as_str()
            };
            events::stage("build_decision", StageState::Passed, Some(decision), None);

            if plan_decision.decision == BuildDecision::Reuse {
                events::stage("prebuild", StageState::Skipped, None, None);
                events::stage("native_build", StageState::Skipped, None, None);
                events::stage("install_launch_ready", StageState::Running, None, None);
                if let Err(f) = prepare::run_reuse_path(&mut ctx, &plan_decision, t) {
                    return finish_failed(ctx, f);
                }
                events::stage("install_launch_ready", StageState::Passed, None, None);
            } else if ios_build {
                let built =
                    match prepare::build_ios_locked(&mut ctx, &plan_decision, &req.lock_root) {
                        Ok(built) => built,
                        Err(f) => return finish_failed(ctx, f),
                    };
                events::stage("install_launch_ready", StageState::Running, None, None);
                let now = ctx.runner.now_epoch_ms();
                if let Err(f) = prepare::run_reuse_path(&mut ctx, &built, now) {
                    return finish_failed(ctx, f);
                }
                events::stage("install_launch_ready", StageState::Passed, None, None);
            } else {
                if plan_decision.decision == BuildDecision::Clean {
                    events::stage("prebuild", StageState::Running, None, None);
                    if let Err(f) = prepare::run_clean_preparation(&mut ctx, &plan_decision) {
                        return finish_failed(ctx, f);
                    }
                    events::stage("prebuild", StageState::Passed, None, None);
                } else {
                    events::stage("prebuild", StageState::Skipped, None, None);
                }
                events::stage("native_build", StageState::Running, None, None);
                if let Err(f) = prepare::build_and_ready(&mut ctx) {
                    return finish_failed(ctx, f);
                }
                // build_and_ready splits native_build from install, as on iOS.
                events::stage("install_launch_ready", StageState::Passed, None, None);
            }
            let t = ctx.mark("build_and_ready", t);
            events::stage("verify", StageState::Running, None, None);
            // A supplied APK has no fingerprint of this checkout to recheck.
            let fp = match plan_decision.is_supplied() {
                true => None,
                false => match prepare::recheck_fingerprint(&mut ctx, &plan_decision, "verify") {
                    Ok(fp) => Some(fp),
                    Err(f) => return finish_failed(ctx, f),
                },
            };
            if let Some(fp) =
                fp.filter(|_| plan_decision.decision != BuildDecision::Reuse && !ios_build)
            {
                if !prepare::apk_is_stored(&ctx) {
                    if let Err(f) = prepare::record_build_result(&mut ctx, &fp) {
                        return finish_failed(ctx, f);
                    }
                }
                prepare::release_build_lock(&mut ctx);
            }
            let t = ctx.mark("verify", t);
            events::stage("verify", StageState::Passed, None, None);
            (t, None)
        };
        if let Err(f) = ensure_running(&*ctx.runner, "walk") {
            return finish_failed(ctx, f);
        }

        if pr_state.is_some() {
            match candidate::verify_unchanged(ctx.runner, &ctx.record.candidate) {
                Ok(()) => {}
                Err(candidate::CandidateCheck::Unreadable(_)) => {
                    return finish_failed(ctx, Failure::candidate_unavailable("pr"));
                }
                Err(candidate::CandidateCheck::Drifted(detail)) => {
                    let f = Failure::new(
                        "pr",
                        FailureCode::CandidateDrifted,
                        format!("the pull request worktree changed before the walk: {detail}"),
                        "re-run qaren pr; nothing may modify the run's worktree",
                    );
                    return finish_failed(ctx, f);
                }
            }
        }
        if pr_state.is_some() {
            if let Err(f) = crate::deps_cache::publish(&mut ctx) {
                return finish_failed(ctx, f);
            }
        }
        // AI-468: a driver can arrive during the minutes of dependencies, build and launch, as in the field run.
        // Checked once more on the leased simulator after the launch and before the walk begins, with the run's
        // remaining reclaim budget. A phone's check runs right before the core spawn instead: nothing touches
        // the phone between here and there.
        if req.platform == Platform::Ios && physical.is_none() {
            match reclaim::check_and_reclaim(
                ctx.runner,
                reclaim::Stage::Attach,
                &reclaim_scope,
                &mut reclaim_budget,
                &mut lease_held,
            ) {
                Ok(notes) => ctx.notes.extend(notes),
                Err(refused) => {
                    ctx.notes.extend(refused.notes);
                    return finish_failed(ctx, refused.failure);
                }
            }
        }
        ctx.record.phase = Phase::Walking;
        let at = timefmt::iso8601_utc(ctx.runner.now_epoch_ms());
        ctx.record.push_history(at, "walking");
        if let Err(f) = ctx.save() {
            return finish_failed(ctx, f);
        }
        let status_before = worktree_status(ctx.runner, &app_root);
        if let Err(f) = ensure_running(ctx.runner, "walk") {
            return finish_failed(ctx, f);
        }
        // ⑧: the recording starts before the walk so it shows the first step.
        let mut video = None;
        // Used as is only when no recorder starts; record::start returns the kept attempt's own origin.
        let mut recording_from = ctx.runner.now_epoch_ms();
        let recording_requested = pr_state.is_some() || req.record;
        if inherited_history {
            // A recording cannot mask private text the source run learned; no capture is made to keep locally. The
            // receipt names that reason even without --record, since --record cannot enable it.
            events::stage("recording", StageState::Skipped, None, None);
            video = Some(VideoStatus::unavailable(
                "inherited private history withholds recording".to_string(),
            ));
        } else if fixtures.is_some() {
            // Any text of a fixture may reach the screen, so nothing is recorded, and --record cannot change that.
            events::stage("recording", StageState::Skipped, None, None);
            video = Some(VideoStatus::unavailable(
                "request fixtures withhold recording".to_string(),
            ));
        } else if !recording_requested {
            events::stage("recording", StageState::Skipped, None, None);
        } else if resolved_inputs.has_inputs()
            && (config.video.rules() != record::VideoPolicy::NonStrict
                || crate::redact::private_output_mode())
        {
            events::stage("recording", StageState::Skipped, None, None);
            video = Some(VideoStatus::unavailable(
                "runtime inputs withhold recording".to_string(),
            ));
        } else if device
            .android
            .as_ref()
            .is_some_and(|borrowed| borrowed.api_level < 34)
        {
            events::stage("recording", StageState::Skipped, None, None);
            video = Some(VideoStatus::unavailable(
                "Android API <34 stops screen recording at 180 s".into(),
            ));
        } else {
            events::stage("recording", StageState::Running, None, None);
            let adb = ctx.record.resources.adb_path.clone();
            let target = match &device.android {
                Some(borrowed) => record::RecordTarget::Android {
                    adb: adb.as_deref().expect("borrowed device adb path"),
                    port: borrowed.server_port,
                    serial: &borrowed.serial,
                },
                None => record::RecordTarget::Ios(&device.id),
            };
            match record::start(ctx.runner, &mut ctx.record, &ctx.runs_root, target) {
                Ok(from) => recording_from = from,
                Err(status) => {
                    events::stage("recording", StageState::Failed, None, None);
                    video = Some(status);
                }
            }
        }
        let recorded = recording_requested && video.is_none();
        // Any exit after this point carries the check's video statement; the normal path replaces it.
        ctx.check_video = pr_state
            .is_none()
            .then(|| CheckVideo::before_walk(req.installed_app, req.record, video.as_ref()));
        if let Some(check_video) = &ctx.check_video {
            check_video.note(&mut ctx.notes);
        }
        let recording_ready = ctx.runner.now_epoch_ms();
        if req.platform == Platform::Ios && physical.is_none() && resolved_inputs.has_inputs() {
            ctx.notes.push((
                "platform_log".to_string(),
                "typed and displayed field text is recorded in the simulator system log; the simulator_log cleanup leg says whether QaReN removed it; a simulator QaReN did not create keeps its log unless the run was started with --shutdown-device-on-exit, which removes it after the shutdown; qaren doctor --device <udid> prints the command that clears it"
                    .to_string(),
            ));
        }
        if let Err(f) = ensure_running(ctx.runner, "walk") {
            return finish_failed(ctx, f);
        }
        let core_request = CoreRequest {
            run_id: run_id.clone(),
            t0: ctx.runner.now_epoch_ms(),
            walk_budget_ms: req.budgets.walk_seconds.saturating_mul(1000),
            step_budget_ms: (req.platform == Platform::Android).then(|| {
                req.budgets
                    .step_seconds
                    .saturating_mul(1000)
                    .min((1 << 53) - 1)
            }),
            attach_budget_ms: ctx
                .record
                .scenario
                .deadlines
                .attach_seconds
                .saturating_mul(1000),
            plan: plan.clone(),
            prepared,
            preflight_calls: preflight_jev
                .as_ref()
                .map(|j| j.call_details.clone())
                .unwrap_or_default(),
            platform: platform_str(req.platform).to_string(),
            app_id: config.app_id.clone(),
            app_root: app_root.clone(),
            own_blocks_only: pr_state.is_some(),
            run_dir: run_dir.clone(),
            lease: lease.wire(),
            login_block: config.login_block.clone(),
            video_policy: config.video.rules(),
            login_marker: config.login_marker.clone(),
            app_source: match mock {
                Some(_) => Some("mock"),
                None => req.installed_app.then_some("installed"),
            },
            mock_scenario: ctx
                .mock_launch
                .as_ref()
                .map(|launch| core::CoreMockScenario {
                    v: mock_scenario::MOCK_PROTOCOL_VERSION,
                    name: launch.name.to_string(),
                    nonce: launch.nonce.as_str().to_string(),
                    login_steps: login_steps.clone(),
                }),
            screen_content: screen_content.as_ref().map(|(policy, _)| *policy),
            interaction: navigation_only.then(|| core::CoreInteraction {
                policy: InteractionPolicy::NavigationOnly.as_str(),
                targets: config.navigation_targets().to_vec(),
            }),
            play_protect_auto_decline,
            continued: ctx
                .record
                .continuation
                .as_ref()
                .filter(|decided| decided.state == crate::continuation::State::Continued)
                .and_then(|_| ctx.continuation.as_ref()?.kept())
                .and_then(|kept| kept.pid())
                .map(|pid| core::ContinuedApp {
                    pid,
                    bundle_requests: (req.platform == Platform::Android)
                        .then(|| ctx.record.resources.metro.as_ref())
                        .flatten()
                        .map(|metro| crate::exec::log::bundle_requests_path(&metro.log)),
                }),
            private_history: inherited_history,
            pace_ms: req.pace_ms,
            target: CoreTarget {
                device_id: device.id.clone(),
                device_name: device.name.clone(),
                metro_port: config.metro_port,
                metro_url_for_device: format!("http://127.0.0.1:{}", config.metro_port),
                worktree: project_root.clone(),
                metro_bundle_requests: ctx
                    .bundle_requests_at_launch
                    .zip(ctx.record.resources.metro.as_ref())
                    .map(|(at_launch, metro)| core::MetroBundleRequests {
                        path: crate::exec::log::bundle_requests_path(&metro.log),
                        at_launch: at_launch.requests,
                        outcomes_path: crate::exec::log::bundle_outcomes_path(&metro.log),
                        completed_at_launch: at_launch.outcomes.0,
                        failed_at_launch: at_launch.outcomes.1,
                        registered: at_launch.registered.map(|registered_at_launch| {
                            core::BundleRegistrations {
                                registered_path: crate::exec::log::bundle_registrations_path(
                                    &metro.log,
                                ),
                                registered_at_launch,
                            }
                        }),
                    }),
                manifest_warm: ctx.manifest_warm.clone(),
                warm_lane: ctx.record.resources.lane.is_some(),
                android_launch_url: ctx.android_launch_url.clone(),
                ios_physical: physical.as_ref().and_then(|admitted| {
                    let pid = ctx.record.resources.ios_physical.as_ref()?.app_pid?;
                    Some(admitted.core_target(pid))
                }),
            },
        };
        let spec = core::spawn_spec(
            &node,
            &req.runtime_dir,
            &project_root,
            &lease.wire(),
            android_env.as_ref(),
        );
        // Ownership needs proven absence first: a host already up on this simulator is never the run's.
        let presence = (req.platform == Platform::Ios && physical.is_none())
            .then(|| ios::probe_runner_hosts(ctx.runner, &device.id));
        if presence == Some(ios::RunnerHostPresence::Unknown) {
            ctx.notes
                .push(("runner_host_probe".to_string(), "unknown".to_string()));
        }
        let runner_host = (presence == Some(ios::RunnerHostPresence::Absent)).then(|| {
            crate::runrecord::RunnerHostResource {
                udid: device.id.clone(),
                bundle_ids: vec![
                    ios::RUNNER_HOST_BUNDLE_ID.to_string(),
                    ios::RUNNER_TEST_HOST_BUNDLE_ID.to_string(),
                ],
            }
        });
        let core_log = run_dir.join("logs").join("core.log");
        events::core_t0(
            core_request.t0,
            core_request.walk_budget_ms,
            core_request.attach_budget_ms,
        );
        events::stage("attach", StageState::Running, None, None);
        // The last look before the core deploys QaReN's runner onto the phone, persisted before it starts.
        if let Some(admitted) = &physical {
            if !lease_held() {
                let f = Failure::new(
                    "attach",
                    FailureCode::DeviceBusy,
                    "this run no longer holds the iPhone's device lease",
                    "wait for the run that holds it to finish, then re-run",
                );
                return finish_failed(ctx, f);
            }
            match iphone::pre_deploy(ctx.runner, admitted) {
                Ok(seen) => {
                    if let Some(phone) = ctx.record.resources.ios_physical.as_mut() {
                        phone.pre_deploy = seen;
                    }
                    if let Err(f) = ctx.save() {
                        return finish_failed(ctx, f);
                    }
                }
                Err(f) => return finish_failed(ctx, f),
            }
        }
        let runner_started_at = ctx.runner.now_epoch_ms();
        let mut core_child = match core::spawn_private(
            ctx.runner,
            &spec,
            &core_log,
            &core_request,
            (resolved_inputs.has_inputs() || login_snapshot.is_some() || fixtures.is_some())
                .then_some(&resolved_inputs),
            login_snapshot.as_ref(),
            fixtures.as_ref(),
            config.private_texts(),
        ) {
            Ok(child) => child,
            Err(f) => {
                ctx.record.play_protect = play_protect_auto_decline.map(|auto_decline| {
                    if f.code == FailureCode::RunCancelled {
                        PlayProtectSummary::unresolved_interrupted(auto_decline)
                    } else {
                        PlayProtectSummary::unresolved_missing_core(auto_decline)
                    }
                });
                return finish_failed(ctx, f);
            }
        };
        ctx.record.resources.runner_host_absent = false;
        ctx.record.resources.core = Some(crate::runrecord::CoreResource {
            pgid: core_child.pid,
            identity: capture_pid_identity(ctx.runner, core_child.pid),
        });
        ctx.record.resources.runner_host = runner_host;
        if let Err(f) = ctx.save() {
            core::abort(core_child);
            ctx.record.play_protect =
                play_protect_auto_decline.map(PlayProtectSummary::unresolved_interrupted);
            return finish_failed(ctx, f);
        }
        let mut driver_notes = Vec::new();
        let mut confirmation_unsaved = None;
        core_child.watch_build_slot(&ctx.record);
        let mut outcome = {
            let record = &mut ctx.record;
            let runs_root = &ctx.runs_root;
            let udid = device.id.clone();
            core::wait_recording(ctx.runner, core_child, req.budgets, &mut |runner, told| {
                let pid = match told {
                    core::Announced::Driver(pid) => pid,
                    core::Announced::Admitted => {
                        if let Some(mock) = record.mock.as_mut() {
                            mock.confirmation = MockConfirmation::Confirmed;
                            confirmation_unsaved = record.save(runs_root).err();
                        }
                        return;
                    }
                };
                match runner_driver(runner, pid, &udid) {
                    Some(driver) => {
                        record.resources.runner_drivers.push(driver);
                        if let Err(f) = record.save(runs_root) {
                            driver_notes.push(format!("runner driver {pid} not persisted: {}", f.detail));
                        }
                    }
                    None => {
                        if req.platform == Platform::Ios {
                            // A surviving driver can still use the runner host.
                            record.resources.runner_driver_unproven = true;
                            if let Err(f) = record.save(runs_root) {
                                driver_notes.push(format!("runner driver {pid} not persisted: {}", f.detail));
                            }
                        }
                        driver_notes.push(format!(
                            "runner driver {pid} is not a proven xcodebuild group leader for this simulator; not recorded"
                        ));
                    }
                }
            })
        };
        // The checks after the walk can replace the verdict, but a refused walk still gets no video.
        let walk_refused = outcome.admitted
            && matches!(&outcome.verdict, Verdict::Refused { code, .. } if code != "RUN_CANCELLED");
        outcome
            .ledger
            .keep_back_an_unapplied_list(config.private_texts().len());
        if navigation_only
            && outcome.failure.is_none()
            && !matches!(outcome.verdict, Verdict::Refused { .. })
            && outcome.interaction.as_deref() != Some(InteractionPolicy::NavigationOnly.as_str())
        {
            let message = "the core did not confirm navigation-only mode for this walk";
            outcome.ledger.verdict = "REFUSED".to_string();
            outcome.verdict = Verdict::Refused {
                code: "CORE_REFUSED".to_string(),
                message: message.to_string(),
            };
        }
        // A core that dropped the pace would pass a walk nobody could follow.
        let pace_unconfirmed = outcome.failure.is_none()
            && !matches!(outcome.verdict, Verdict::Refused { .. })
            && outcome.ledger.pace_ms != req.pace_ms;
        if pace_unconfirmed {
            let message = "the core did not confirm the --pace this run asked for";
            outcome.ledger.verdict = "REFUSED".to_string();
            outcome.verdict = Verdict::Refused {
                code: "CORE_REFUSED".to_string(),
                message: message.to_string(),
            };
        }
        // A synthesized or refused ledger carries no echo; the report still names the pace asked for.
        outcome.ledger.pace_ms = req.pace_ms;
        // Only a PASS or FAIL ledger the core wrote reports whether it promoted an input to secret: core::wait sets
        // failure on a ledger it synthesized, and a refusal can end the walk before its ledger. Read before later
        // checks replace the failure or verdict.
        let tier_unreported =
            outcome.failure.is_some() || matches!(outcome.verdict, Verdict::Refused { .. });
        ctx.record.play_protect = play_protect_auto_decline.map(|auto_decline| {
            outcome.ledger.play_protect.clone().unwrap_or_else(|| {
                if outcome.failure.as_ref().is_some_and(|failure| matches!(
                    failure.code,
                    FailureCode::RunCancelled | FailureCode::WalkDeadlineExceeded | FailureCode::CoreRefused
                )) || matches!(&outcome.verdict, Verdict::Refused { code, .. } if code == "RUN_CANCELLED") {
                    PlayProtectSummary::unresolved_interrupted(auto_decline)
                } else {
                    PlayProtectSummary::unresolved_missing_core(auto_decline)
                }
            })
        });
        for note in driver_notes {
            ctx.notes.push(("runner_driver".to_string(), note));
        }
        if let Some(f) = confirmation_unsaved {
            ctx.notes.push((
                "mock_confirmation".to_string(),
                format!("not persisted: {}", f.detail),
            ));
        }
        // A wire violation, or a core that ended without a result line, can hide a runner driver announcement.
        if req.platform == Platform::Ios
            && !outcome.announcements_complete
            && !ctx.record.resources.runner_driver_unproven
        {
            ctx.record.resources.runner_driver_unproven = true;
            if let Err(f) = ctx.save() {
                ctx.notes.push((
                    "runner_driver".to_string(),
                    format!("unproven runner driver not persisted: {}", f.detail),
                ));
            }
        }
        // The core has ended: a refused target list may now be named for a Metro that is proven gone.
        // A look that proved nothing leaves the core's refusal and says what it found.
        match core::name_metro_exit(
            ctx.runner,
            core::RecordedMetro::for_run(&ctx.record).as_ref(),
            &mut outcome,
        ) {
            Some(core::MetroLook::Gone) | None => {}
            Some(unproven) => ctx
                .notes
                .push(("metro_exit_check".to_string(), unproven.note().to_string())),
        }
        match &outcome.verdict {
            Verdict::Pass => events::close_running(StageState::Passed, None, &["recording"]),
            Verdict::Fail => {
                let code = outcome.failure.as_ref().map(|f| f.code);
                let code =
                    Failure::new("walk", code.unwrap_or(FailureCode::PlanStepFailed), "", "");
                events::close_running(StageState::Failed, Some(&code.code_str()), &["recording"]);
            }
            Verdict::Refused { code, .. } => {
                events::stage("steps", StageState::Failed, Some(code), None);
                events::close_running(StageState::Failed, Some(code), &["recording"]);
            }
        }
        // The core admits a warm lane only after it observed the app's first screen; an earlier refusal never reached it.
        if let Some(lane) = ctx.record.resources.lane.as_mut() {
            lane.first_screen = match &outcome.verdict {
                _ if outcome.admitted => Some(true),
                Verdict::Refused { code, .. } if code == "LANE_NOT_WARM" => Some(false),
                _ => None,
            };
        }
        let t = ctx.mark("walk", t);
        let drift = match (status_before, worktree_status(ctx.runner, &app_root)) {
            (Some(before), Some(after)) => worktree_drift(&before, &after),
            _ => Vec::new(),
        };
        if let Some(exit) = outcome.exit {
            ctx.notes.push(("core_exit".to_string(), exit.to_string()));
        }

        // Captured before teardown removes the candidate worktree.
        let verified = match (&installed_identity, ctx.record.resources.ios_physical.clone()) {
            // An installed build on a phone is compared by its install identity, never by the checkout.
            (_, Some(mut phone)) => {
                let app_id = ctx.record.candidate.app_id.clone();
                let reread = iphone::reread_identity(ctx.runner, &phone, &app_id);
                phone.app_identity = Some(reread);
                ctx.record.resources.ios_physical = Some(phone);
                match reread {
                    crate::ios_target::IdentityReread::Unchanged => Ok(()),
                    crate::ios_target::IdentityReread::Changed => {
                        Err(candidate::CandidateCheck::Drifted(
                            "the installed app on the iPhone changed during the run".to_string(),
                        ))
                    }
                    crate::ios_target::IdentityReread::Unreadable => {
                        Err(candidate::CandidateCheck::Unreadable(
                            "the installed app on the iPhone could not be read after the walk"
                                .to_string(),
                        ))
                    }
                }
            }
            (Some(before), None) => match prepare::installed_app_identity(&mut ctx) {
                Some(now) if &now == before => Ok(()),
                Some(_) => Err(candidate::CandidateCheck::Drifted(
                    if req.platform == Platform::Android {
                        "the installed app's APK changed during the run"
                    } else {
                        "the installed app's JavaScript changed during the run"
                    }
                    .to_string(),
                )),
                None => Err(candidate::CandidateCheck::Unreadable(
                    "the installed app could not be read after the walk".to_string(),
                )),
            },
            (None, None) => candidate::verify_unchanged(ctx.runner, &ctx.record.candidate),
        };
        let final_verification = FinalVerification {
            tested: installed_identity
                .clone()
                .or_else(|| {
                    ctx.record
                        .resources
                        .ios_physical
                        .as_ref()
                        .map(|phone| phone.app_identity_sha256.clone())
                })
                .unwrap_or_else(|| ctx.record.candidate.git_sha.clone()),
            matched: verified.is_ok(),
            detail: verified
                .as_ref()
                .err()
                .map(|check| check.detail().to_string()),
            classification: verified.as_ref().err().map(|check| check.classification()),
        };
        let cancelled_walk = outcome
            .failure
            .as_ref()
            .is_some_and(|failure| failure.code == FailureCode::RunCancelled)
            || matches!(&outcome.verdict, Verdict::Refused { code, .. } if code == "RUN_CANCELLED");
        let mocked = outcome.mock;
        if let (Some(facts), Some(mock)) = (mocked, ctx.record.mock.as_mut()) {
            if facts.lost {
                mock.confirmation = MockConfirmation::Lost;
            }
        }
        match verified {
            Ok(()) => ctx
                .notes
                .push(("candidate_drift".to_string(), "none".to_string())),
            // The lost scenario is the cause; a drift found after it must not turn it into a FAIL.
            Err(check) if cancelled_walk || mocked.is_some_and(|facts| facts.lost) => {
                ctx.notes
                    .push(("candidate_drift".to_string(), check.detail().to_string()));
            }
            Err(candidate::CandidateCheck::Unreadable(detail)) => {
                let unavailable = if physical.is_some() {
                    Failure::new(
                        "verify",
                        FailureCode::CandidateUnavailable,
                        "the installed app on the iPhone could not be read after the walk",
                        "check that the iPhone is still connected and unlocked and the app is still installed, then re-run",
                    )
                } else if installed_identity.is_some() {
                    Failure::new(
                        "verify",
                        FailureCode::CandidateUnavailable,
                        "the installed app could not be read after the walk",
                        "check that the app is still installed on the device, then re-run",
                    )
                } else {
                    Failure::candidate_unavailable("verify")
                };
                outcome.verdict = Verdict::Refused {
                    code: "CANDIDATE_UNAVAILABLE".to_string(),
                    message: unavailable.detail.to_string(),
                };
                outcome.ledger.verdict = "REFUSED".to_string();
                outcome.ledger.failure = None;
                outcome.ledger.refused_plan_line = None;
                outcome.ledger.refused_line_sent = false;
                outcome.failure = Some(unavailable);
                ctx.notes
                    .push(("candidate_unavailable".to_string(), detail));
            }
            Err(candidate::CandidateCheck::Drifted(detail)) => {
                outcome.verdict = Verdict::Fail;
                outcome.ledger.verdict = "FAIL".to_string();
                outcome.failure = Some(Failure::new(
                    "verify",
                    FailureCode::CandidateDrifted,
                    format!("the candidate changed during the walk: {detail}"),
                    "re-run the check against an unchanged candidate",
                ));
                ctx.notes.push(("candidate_drift".to_string(), detail));
            }
        }
        // The kept Android app reloads its JavaScript in the same process when it asks Metro for a bundle, and this
        // run's Metro is new, so any request at all, before step 1 or during the walk, reset the state it kept. The
        // refusal replaces the walk's verdict before the ledger, the run record and cleanup read it; the walk's rows
        // and failure stay in the ledger as its evidence. A walk that left the kept process keeps that loss instead,
        // since a new process asks for a bundle too.
        let late_reload = if req.platform == Platform::Android
            && ctx.runner.cancellation().is_none()
            && ctx
                .record
                .continuation
                .as_ref()
                .is_some_and(|decided| decided.state == crate::continuation::State::Continued)
            && !matches!(&outcome.verdict, Verdict::Refused { code, .. }
                if code == "CONTINUATION_UNPROVEN" || code == "APP_PROCESS_CHANGED")
            && !outcome
                .ledger
                .continuity_events
                .iter()
                .any(|event| event.counted && event.owner() == "app")
        {
            use crate::continuation::Reason;
            let requests = ctx
                .record
                .resources
                .metro
                .as_ref()
                .and_then(|metro| crate::exec::log::read_bundle_requests(&metro.log));
            let reason = match requests {
                Some(0) => None,
                Some(_) => Some(Reason::AppReloaded),
                None => Some(Reason::AppReloadUnknown),
            };
            reason.map(|reason| {
                let walked = match &outcome.verdict {
                    Verdict::Pass => None,
                    Verdict::Fail => Some(plan_step_failure(outcome.ledger.failure.as_ref()).detail),
                    Verdict::Refused { code, message } => Some(crate::redact::OutputText::from_output(
                        &format!("{code}: {message}"),
                    )),
                };
                outcome.verdict = Verdict::Refused {
                    code: "CONTINUATION_UNPROVEN".to_string(),
                    message: format!(
                        "the kept app's JavaScript state is not proven kept through the walk ({reason})"
                    ),
                };
                outcome.ledger.verdict = "REFUSED".to_string();
                outcome.ledger.continuation = Some(reason);
                (reason, walked)
            })
        } else {
            None
        };
        // The canonical plan copy goes to .qaren/plans only, never into run evidence.
        outcome.ledger.video_policy = config.video;
        outcome.ledger.video_policy_source = Some(video_policy_source.clone());
        outcome.ledger.mock = ctx.record.mock.clone();
        let recipe = outcome.ledger.recipe.take();
        let ledger_path = run_dir.join("ledger.json");
        if let Err(e) = std::fs::write(
            &ledger_path,
            crate::redact::durable_json(&outcome.ledger).unwrap_or_default(),
        ) {
            ctx.notes.push((
                "ledger".to_string(),
                format!("could not persist {}: {e}", ledger_path.display()),
            ));
        }
        let mut hints = Vec::new();
        let written = outcome.ledger.blocks_written.as_deref().unwrap_or_default();
        let mut blocks = Vec::new();
        let mut corpus_refusal = None;
        let actions = if pr_state.is_some() {
            let refused;
            (blocks, refused) = worktree::copy_blocks(&app_root, written, &run_dir.join("blocks"));
            if !refused.is_empty() {
                ctx.notes.push((
                    "blocks_not_saved".to_string(),
                    format!("could not preserve {}", refused.join(", ")),
                ));
            }
            crate::actions::own_actions_dir(&app_root).ok()
        } else {
            match crate::actions::actions_dir(ctx.runner, &app_root) {
                Ok(actions) => Some(actions),
                Err(refusal) => {
                    corpus_refusal = Some(refusal);
                    None
                }
            }
        };
        let slugs: std::collections::BTreeSet<_> = written
            .iter()
            .chain(
                outcome
                    .ledger
                    .blocks
                    .iter()
                    .filter(|block| block.source == "replayed")
                    .map(|block| &block.key),
            )
            .collect();
        for slug in slugs {
            let run_only = pr_state.is_some() && written.contains(slug);
            // The run-only hint says the run's evidence holds the block.
            if run_only && !blocks.contains(slug) {
                continue;
            }
            let Some(actions) = &actions else { break };
            if let Some(hint) = crate::actions::login_hint(
                actions,
                slug,
                platform_str(req.platform),
                &config,
                !run_only,
            ) {
                hints.push(hint);
            }
        }
        if pr_state.is_none()
            && !written.is_empty()
            && crate::actions::corpus_location(ctx.runner, &app_root)
                == (crate::actions::CorpusLocation::Linked { local: true })
        {
            hints.push(crate::actions::corpus_hint(written.len()));
        }
        // Git answers here a second time, after the walk, and a cancelled or slow call refuses a corpus that the walk did
        // use. So the hint needs a run that shows no use of it. A run without a result names no block: there only Git's
        // own word that it tracks the link shows it.
        if let Some(refusal) = &corpus_refusal {
            let ledger = &outcome.ledger;
            let used = !written.is_empty()
                || ledger
                    .blocks
                    .iter()
                    .any(|block| block.source != "discovered")
                || ledger.steps.iter().any(|row| {
                    row.origin == Some(core::RowOrigin::Support)
                        && Some(&row.block) == config.login_block.as_ref()
                });
            let known = !ledger.blocks.is_empty()
                || matches!(refusal, crate::actions::CorpusRefusal::TrackedLink(_));
            if known && !used && ctx.runner.cancellation().is_none() {
                hints.push(crate::actions::corpus_refused_hint(refusal));
            }
        }
        let mut early_cleanup = Vec::new();
        if ctx.record.resources.recorder.is_some() {
            let (outcome, unusable) =
                record::stop_after_walk(ctx.runner, &mut ctx.record, &ctx.runs_root);
            let state = if outcome.clean() {
                StageState::Passed
            } else {
                StageState::Failed
            };
            if video.is_none() {
                events::stage("recording", state, None, None);
            }
            video = video.or(unusable);
            early_cleanup.push(("recorder".to_string(), outcome.render()));
        }
        // Read before teardown stops the runner hosts, so a later check --continue-from can prove it walks on this
        // same process. A cancelled run ends as RUN_CANCELLED and is never continued from, nor is a mocked one.
        if physical.is_none()
            && pr_state.is_none()
            && !req.installed_app
            && mock.is_none()
            && ctx.runner.cancellation().is_none()
        {
            let source = crate::continuation::SourceFingerprint::of(&ctx.record.candidate);
            let identity = match (req.platform, ctx.record.resources.adb_endpoint()) {
                (Platform::Ios, _) => {
                    ios::observe_app_process(ctx.runner, &device.id, &config.app_id)
                }
                (Platform::Android, Some((adb, serial, server_port))) => {
                    crate::adapters::android::observe_app_process(
                        ctx.runner,
                        &adb,
                        server_port,
                        &serial,
                        &config.app_id,
                    )
                }
                (Platform::Android, None) => crate::continuation::AppIdentity::Unknown,
            };
            let mut inputs = input_record.clone();
            // The declarations miss a test-pii input the core promoted to secret at a private fill target; where the
            // result cannot rule one out, the secret tier is recorded.
            inputs.strict |=
                outcome.ledger.strict_inputs || (tier_unreported && !inputs.names.is_empty());
            if !inputs.names.is_empty() {
                inputs.verify_values(
                    crate::continuation::verifier_key(&req.runs_root).as_ref(),
                    |name| input_values.value_of(name),
                );
            }
            ctx.record.app_process = Some(crate::continuation::AppProcessRecord {
                device: device.id.clone(),
                app_id: config.app_id.clone(),
                identity,
                metro_port: config.metro_port,
                app_root: app_root.clone(),
                source,
                inputs,
                // A result that cannot report what the walk saw keeps the next check from trusting it.
                private_history: inherited_history
                    || outcome.ledger.private_history
                    || tier_unreported,
                answered_requests,
            });
        }
        let simulator = ctx
            .record
            .resources
            .ios_simulator
            .as_ref()
            .map(|sim| sim.udid.clone());
        let runner_simulator = simulator
            .clone()
            .filter(|_| !ctx.record.resources.runner_drivers.is_empty());
        // A phone is the owner's: QaReN's runner never stays on it for inspection.
        let hold = physical.is_none() && hold_after_walk(&mut ctx, req, &plan, &outcome);
        let (mut cleanup, mut all_clean, mut ownership_proven) = teardown(
            &mut ctx,
            &node,
            &req.runtime_dir,
            outcome.group_survived,
            false,
            hold,
            matches!(outcome.verdict, Verdict::Pass),
        );
        cleanup.splice(..0, early_cleanup);
        place_unfinalized_video(&mut ctx);
        let mut t = ctx.mark("teardown", t);
        let mut app_crash = None;
        let mut waited_ms = 0;
        let launched_ms = ctx.app_launched_ms.unwrap_or(ctx.started_ms);
        if let Some((udid, window)) =
            simulator.zip(outcome.ledger.app_crash_window(launched_ms))
        {
            app_crash = app_crash_words(ctx.runner, &config.app_id, &udid, window);
            let read_at = ctx.mark("app_crash_report", t);
            waited_ms = read_at.saturating_sub(t);
            t = read_at;
        }
        if let Some(restart) = outcome.ledger.attach_restart {
            let crash = app_crash
                .as_ref()
                .filter(|_| !outcome.ledger.refused_for_ended_app())
                .map(|words| format!("; {words}"))
                .unwrap_or_default();
            ctx.notes.push((
                "app_restarted_at_attach".to_string(),
                format!("{}{crash}", restart.note()),
            ));
        }
        if let Some(udid) = runner_simulator {
            let wait_seconds =
                springboard_scan_wait_seconds(&outcome).saturating_sub(waited_ms / 1000);
            if let Some(note) =
                springboard_crash_after(ctx.runner, &udid, runner_started_at, wait_seconds)
            {
                let at = timefmt::iso8601_utc(ctx.runner.now_epoch_ms());
                ctx.record
                    .push_history(at, &format!("lane health: springboard_crash: {note}"));
                ctx.notes.push(("springboard_crash".to_string(), note));
            }
            ctx.mark("springboard_scan", t);
        }

        if let Some(entry) = outcome.ledger.media_withheld.as_ref().and_then(|media| {
            if config.video.rules() == record::VideoPolicy::NonStrict {
                media.video.as_ref().or(media.screenshots.as_ref())
            } else {
                media.screenshots.as_ref().or(media.video.as_ref())
            }
        }) {
            ctx.notes
                .push(("media_withheld".to_string(), entry.receipt_note()));
        }
        if let Some(hint) = outcome
            .ledger
            .request_faults
            .as_ref()
            .and_then(request_fault_hint)
        {
            hints.push(hint);
        }
        // The ledger already carries the run's policy and its source (set above, before the ledger was written).
        if let Some(hint) = report::generic_value_hint(&outcome.ledger, req.installed_app) {
            hints.push(hint);
        }
        if let Some(hint) = report::drawn_text_hint(&outcome.ledger) {
            hints.push(hint);
        }
        if let Some(hint) = report::cover_hint(&outcome.ledger) {
            hints.push(hint);
        }
        let boundary = |core: &dyn Fn() -> Failure| {
            let failure = walk_failure(
                outcome.failure.clone(),
                core,
                outcome.ledger.failure.as_ref(),
                &ctx.runs_root,
                &ctx.record,
                match (req.installed_app, navigation_only) {
                    (_, true) => Some(NAVIGATION_ONLY_STEP),
                    (true, false) => Some(INSTALLED_APP_STEP),
                    (false, false) => None,
                },
            );
            with_link_note(failure, &outcome.ledger)
        };
        let (mut result, mut failure) = match &outcome.verdict {
            Verdict::Pass => (ReceiptResult::Pass, None),
            Verdict::Fail => (
                ReceiptResult::Fail,
                Some(boundary(&|| {
                    plan_step_failure(outcome.ledger.failure.as_ref())
                })),
            ),
            Verdict::Refused { code, message } => (
                ReceiptResult::Refused,
                Some(boundary(&|| {
                    let cause = outcome.ledger.failure.as_ref().and_then(|seen| seen.cause);
                    let hide_line = cause == Some(core::StepCause::KeyboardHide);
                    let failure = Failure::new(
                        "prove",
                        refusal_code(code),
                        format!("{code}: {message}"),
                        if pace_unconfirmed {
                            CORE_MISMATCH_NEXT_ACTION
                        } else if let Some(facts) = mocked {
                            Failure::mock_refusal_next_action(
                                code,
                                facts.remedy,
                                req.platform == Platform::Android,
                                play_protect_auto_decline,
                                outcome.ledger.failure.as_ref(),
                            )
                        } else if hide_line {
                            Failure::keyboard_hide_refusal_next_action(code, message)
                        } else {
                            let manual = if play_protect_auto_decline == Some(false) {
                                Failure::play_protect_opt_out_next_action(code)
                            } else {
                                None
                            };
                            manual
                                .or_else(|| {
                                    Failure::draw_refusal_next_action(
                                        code,
                                        outcome.ledger.failure.as_ref(),
                                        req.platform == Platform::Android && !req.installed_app,
                                    )
                                })
                                .or_else(|| {
                                    Failure::android_installed_open_next_action(
                                        code,
                                        req.platform == Platform::Android,
                                    )
                                })
                                .unwrap_or_else(|| {
                                    Failure::core_refusal_next_action_for(code, message)
                                })
                        },
                    );
                    let failure = Failure {
                        next_action: OutputText::from_output(&crate::failure::in_saved_login(
                            cause.filter(|_| !pace_unconfirmed),
                            failure.next_action.as_str(),
                        )),
                        ..failure
                    };
                    Failure {
                        subreason: Failure::core_refusal_subreason(code),
                        suggestion: code
                            .starts_with("INSTALLED_APP_")
                            .then(|| failure.next_action.clone()),
                        ..failure
                    }
                })),
            ),
        };
        // Android admission can refuse before the core compares the kept pid, as when the app it attaches to is
        // gone; the identity read above then proves the loss, which outranks the attach refusal. A cancelled run
        // reads no identity, so its RUN_CANCELLED stands. On iOS the core itself saw the kept process end, so the
        // loss holds whatever runs now.
        let ended_at_attach = outcome.ledger.refused_for_ended_app();
        let gone_before_walk = ((req.platform == Platform::Android || ended_at_attach)
            && !outcome.admitted
            && late_reload.is_none()
            && matches!(outcome.verdict, Verdict::Refused { .. }))
        .then(|| {
            let kept = ctx.continuation.as_ref().and_then(|pending| pending.kept());
            match ctx.record.app_process.as_ref().map(|record| &record.identity) {
                Some(crate::continuation::AppIdentity::NotRunning) => {
                    Some(crate::continuation::Reason::AppNotRunning)
                }
                _ if ended_at_attach => Some(crate::continuation::Reason::AppProcessChanged),
                Some(now) if now.is_known() && Some(now) != kept => {
                    Some(crate::continuation::Reason::AppProcessChanged)
                }
                _ => None,
            }
        })
        .flatten();
        // A continued walk that left the kept process says at which line, whatever its verdict: a field or press
        // step reports the change as an ordinary failure, and a later refusal can supersede it. One that never
        // started on the kept process is unproven.
        if let (Some(pending), Some(decided)) =
            (ctx.continuation.as_ref(), ctx.record.continuation.as_mut())
        {
            let refused = match &outcome.verdict {
                Verdict::Refused { code, .. } => Some(code.as_str()),
                _ => None,
            };
            let never_on_it = refused == Some("CONTINUATION_UNPROVEN") && late_reload.is_none();
            let changed_refusal = refused == Some("APP_PROCESS_CHANGED");
            // A capture snapshot or runner recovery can count a change without a line before the step that names
            // one; the loss is still mid-walk, at the earliest line any event or the refused step names.
            let app_events = || {
                outcome
                    .ledger
                    .continuity_events
                    .iter()
                    .filter(|event| event.counted && event.owner() == "app")
            };
            let process_left = changed_refusal || app_events().next().is_some();
            let left_at = app_events()
                .filter_map(|event| event.line.map(|line| (event.at_ms, u64::from(line))))
                .min()
                .map(|(_, line)| line)
                .or_else(|| {
                    changed_refusal
                        .then(|| outcome.ledger.failure.as_ref().map(|seen| seen.step))
                        .flatten()
                });
            if decided.state == crate::continuation::State::Continued {
                if let Some((reason, walked)) = &late_reload {
                    decided.lose_for(*reason, true, None);
                    let mut refused = pending.lost_after_continue("prove", *reason);
                    refused.evidence.extend(walked.clone());
                    failure = Some(refused);
                } else if let Some(reason) = never_on_it
                    // The core names the reason in a closed field: its sentence is masked under strict inputs.
                    .then(|| {
                        outcome
                            .ledger
                            .continuation
                            .unwrap_or(crate::continuation::Reason::AppProcessChanged)
                    })
                    .or(gone_before_walk)
                {
                    decided.lose_for(reason, false, None);
                    if let Some(failure) = failure.as_mut() {
                        let seen = failure.detail.clone();
                        *failure = pending.lost_after_continue("attach", reason);
                        failure.evidence.push(seen);
                    }
                } else if process_left {
                    decided.lose(true, left_at);
                }
            }
        }
        if let (Some(failure), Verdict::Refused { code, .. }) = (&mut failure, &outcome.verdict) {
            // Only an admission-caused refusal takes the admission overlay; a CLI-owned verification refusal keeps its own phase and next step.
            let cause = if matches!(
                failure.code,
                FailureCode::CandidateUnavailable
                    | FailureCode::BundleLoadFailed
                    | FailureCode::ContinuationUnproven
            ) || mock_scenario::refusal(code).is_some()
            {
                None
            } else if code == "RUN_CANCELLED"
                && !outcome.admitted
                && outcome.ledger.press_evidence.is_none()
            {
                Some(crate::failure::AdmissionCause::RunCancelled)
            } else {
                outcome.ledger.admission.as_ref().and_then(|facts| {
                    crate::failure::AdmissionCause::from_app_end(
                        facts,
                        outcome.ledger.attach_restart.is_some(),
                    )
                    .or_else(|| {
                        crate::failure::AdmissionCause::from_facts(
                            facts,
                            req.platform == Platform::Android,
                        )
                    })
                })
            };
            if let Some(cause) = cause {
                if code != "RUN_CANCELLED" {
                    failure.phase = "attach".to_string();
                }
                *failure = failure
                    .clone()
                    .with_admission_recovery(cause, outcome.ledger.admission.clone());
            }
            if let Some(words) = app_crash
                .as_ref()
                .filter(|_| outcome.ledger.refused_for_ended_app())
            {
                failure.detail = OutputText::from_output(&format!("{}; {words}", failure.detail));
            }
        }
        if outcome.ledger.press_evidence.is_some() {
            if let (Some(failure), Verdict::Refused { code, .. }) = (&mut failure, &outcome.verdict)
            {
                if matches!(
                    code.as_str(),
                    "PRESS_NOT_REGISTERED"
                        | "NATIVE_CAPTURE_UNAVAILABLE"
                        | "ITEM_DEADLINE_EXCEEDED"
                        | "EVIDENCE_EXPIRED"
                        | "RUN_CANCELLED"
                ) {
                    *failure = failure.clone().with_press_recovery(code);
                }
            }
        }
        // Whether advice to start a new check could repeat an action the app may already have received.
        let may_repeat = |code: FailureCode, progress: Option<&core::WalkProgress>| {
            let sent = progress.is_some_and(|progress| progress.refused_line_sent);
            let lost_read = matches!(
                code,
                FailureCode::CoreRefused
                    | FailureCode::MockScenarioLost
                    | FailureCode::MockProtocolUnavailable
            ) && matches!(&outcome.verdict, Verdict::Refused { code, .. } if match code.as_str() {
                "NATIVE_CAPTURE_UNAVAILABLE" => true,
                "CORE_REFUSED" | mock_scenario::LOST | mock_scenario::PROTOCOL => mocked.is_some(),
                _ => false,
            });
            // A mock remedy's advice is for a step that sent nothing, except for a link that iOS asked to open in
            // another app: the app under test never got that one, so a new check repeats nothing.
            let remedied = mocked
                .and_then(|facts| facts.remedy)
                .is_some_and(|remedy| remedy != crate::failure::MockRemedy::LinkOtherApp);
            mocked.is_some_and(|facts| facts.unsettled) || (sent && (lost_read || remedied))
        };
        let inspect = || {
            OutputText::from_output(&format!(
                "{} {}",
                crate::failure::UNCERTAIN_REVIEW,
                crate::failure::UNCERTAIN_STOP
            ))
        };
        let project_refusal = |mut failure: Failure, line: Option<u64>| {
            failure.step = line;
            let progress = outcome.ledger.walk_progress(line);
            if may_repeat(failure.code, progress.as_ref()) {
                // A fresh run could repeat the sent action, even with a press recovery ladder.
                failure.recovery = None;
                failure.next_action = inspect();
            }
            match progress {
                Some(progress) => failure.with_walk_progress(progress),
                None => failure,
            }
        };
        let mut tested_older_commit = None;
        let mut published_video = None;
        let mut video_continuity = Vec::new();
        if let Some(pr) = &pr_state {
            let (video, continuity, older) = finish_pr_video(
                &mut ctx,
                pr,
                &run_dir,
                video,
                recorded,
                walk_refused,
                &outcome,
                req.platform,
                recording_from,
                recording_ready,
                core_request.t0,
            );
            video_continuity = continuity;
            tested_older_commit = older;
            published_video = Some(video);
        } else if matches!(ctx.check_video, Some(CheckVideo::Unfinalized(_)))
            && ctx.runner.cancellation().is_none()
        {
            // A cancelled run refuses the encoder's commands, so the provisional note stays. When no recorder ran, the
            // reason from before the walk stays too: a restart of the app is not why the video is missing.
            let (video, _) = finish_video(
                &mut ctx,
                &run_dir,
                video,
                recorded,
                walk_refused,
                &outcome,
                req.platform,
                recording_from,
                recording_ready,
                core_request.t0,
            );
            let finished = CheckVideo::finished(video, &run_dir, &outcome.ledger);
            finished.note(&mut ctx.notes);
            ctx.check_video = Some(finished);
        }

        let note = |key: &str| {
            ctx.notes
                .iter()
                .find(|(name, _)| name == key)
                .map(|(_, value)| value.clone())
        };
        let installed_app = note("installed_app_version").zip(note("installed_app_build"));
        let report_device = match &ctx.record.machine {
            Some(machine) => format!("{}, machine {machine}", device.name),
            None => device.name.clone(),
        };
        let check_video = ctx.check_video.take();
        let report_input = ReportInput {
            video: published_video
                .as_ref()
                .map(RunVideo::PullRequest)
                .or(check_video.as_ref().map(RunVideo::Check)),
            installed_app: installed_app.as_ref().zip(interaction.as_ref()).map(
                |((version, build), interaction)| report::InstalledAppReport {
                    version,
                    build,
                    unchanged: final_verification.matched,
                    interaction,
                },
            ),
            run_id: &run_id,
            platform: platform_str(req.platform),
            app_id: &config.app_id,
            device: &report_device,
            ledger: &outcome.ledger,
        };
        let choose_cancel = |late, result: &mut ReceiptResult, failure: &mut Option<Failure>| {
            *result = ReceiptResult::Refused;
            if failure.as_ref().is_none_or(|f| f.code != FailureCode::RunCancelled) {
                *failure = Some(project_refusal(late, None));
                true
            } else {
                false
            }
        };
        if result == ReceiptResult::Refused {
            failure = failure.map(|failure| {
                let line = if outcome.failure.is_none() && failure.code != FailureCode::RunCancelled {
                    outcome.ledger.refused_step()
                } else {
                    None
                };
                project_refusal(failure, line)
            });
        } else if let Some(failure) = failure.as_mut().filter(|f| may_repeat(f.code, None)) {
            failure.next_action = inspect();
        }
        if let Err(late) = ensure_running(ctx.runner, "finalize") {
            choose_cancel(late, &mut result, &mut failure);
        }
        ctx.record.terminal = Some(TerminalResult {
            verdict: outcome.ledger.verdict.clone(),
            cancelled: false,
            final_verification: final_verification.clone(),
            ownership_proven,
        });
        let at = timefmt::iso8601_utc(ctx.runner.now_epoch_ms());
        let note: Vec<String> = cleanup.iter().map(|(n, o)| format!("{n}={o}")).collect();
        ctx.record
            .push_history(at, &format!("check finished: {}", note.join(" ")));
        let mut persist = |ctx: &mut Ctx<'_>, failure: &Option<Failure>| {
            let cancelled = failure
                .as_ref()
                .is_some_and(|f| f.code == FailureCode::RunCancelled);
            if cancelled && ctx.record.held.take().is_some() {
                let (released, clean, proven) =
                    teardown(ctx, &node, &req.runtime_dir, false, false, false, false);
                cleanup.extend(released);
                all_clean = clean;
                ownership_proven = proven;
            }
            // A cancelled check is never continued from, also when the cancellation lands after the app process was read.
            if cancelled {
                ctx.record.app_process = None;
            }
            let terminal = ctx.record.terminal.as_mut().unwrap();
            terminal.cancelled = cancelled;
            terminal.ownership_proven = ownership_proven;
            ctx.record.phase = if all_clean {
                Phase::Cleaned
            } else {
                Phase::Walking
            };
            ctx.record.failure = failure.clone();
            ctx.save()
        };
        let mut record_error = persist(&mut ctx, &failure).err();
        if record_error.is_none() {
            if let Err(late) = ensure_running(ctx.runner, "publish") {
                if choose_cancel(late, &mut result, &mut failure) {
                    record_error = persist(&mut ctx, &failure).err();
                }
            }
        }
        let mut report_path = None;
        let mut report_error = None;
        if record_error.is_none() {
            (report_path, report_error) = write_final_report(
                &run_dir,
                &report_input,
                failure.as_ref(),
                ctx.record.resources.ios_physical.as_ref(),
                ctx.record.build.as_ref().and_then(|plan| {
                    report::render_supplied_apk(plan, result, failure.as_ref())
                }),
            );
        }
        let pr_bytes = if let (Some(pr), Some(video)) = (&pr_state, &published_video) {
            let video_publication = outcome.ledger.video_publication.clone().unwrap_or_default();
            let pr_record = PrRunRecord {
                number: pr.info.number,
                url: pr.info.url.clone(),
                head_ref_oid: pr.info.head_ref_oid.clone(),
                head_ref_name: pr.info.head_ref_name.clone(),
                is_cross_repository: pr.info.is_cross_repository,
                repo_root: pr.repo_root.clone(),
                app_rel: pr.app_rel.clone(),
                platform: platform_str(req.platform).to_string(),
                app_id: config.app_id.clone(),
                device: device.name.clone(),
                tested_device: tested_device(&device),
                machine: ctx.record.machine.clone(),
                plan_sha256: sha256_hex(plan.as_bytes()),
                // The one public text here the core did not mask.
                plan_title: recipes::title(&plan).map(|title| crate::redact::redact_output(&title)),
                failing_picture_held: outcome
                    .ledger
                    .holds_failing_picture(config.private_texts().len()),
                video_reason: video.reason(),
                video_interruption: crate::publish::VideoInterruption::from_ledger(
                    video,
                    &outcome.ledger,
                    recording_from,
                ),
                video: video.clone(),
                video_continuity,
                video_withholding_reason: config
                    .video
                    .publication(
                        &video_publication,
                        outcome.ledger.non_strict_publication.as_ref(),
                    )
                    .withholding_reason()
                    .map(str::to_string),
                video_publication,
                video_policy: config.video,
                // Public records name no config path; the local ledger, report and receipt keep the redacted one.
                video_policy_source: None,
                non_strict_publication: outcome.ledger.non_strict_publication.clone(),
                tested_older_commit: tested_older_commit.is_some(),
                blocks,
                identity_values: identity_values(&device, config.metro_port, &ctx.record.resources),
                proof_in_description: config.proof_in_description == Some(true),
                keep_blocks_local: config.keep_blocks_local == Some(true),
            };
            Some(serde_json::to_vec_pretty(&pr_record).unwrap_or_default())
        } else {
            None
        };
        let terminal = ctx.record.terminal.as_ref();
        let walk = match result {
            _ if terminal.is_none_or(|t| t.cancelled) => recipes::Walk::Other,
            ReceiptResult::Pass => recipes::Walk::Pass,
            ReceiptResult::Fail if terminal.is_some_and(|t| t.final_verification.matched) => {
                let step = outcome.ledger.failure.as_ref().and_then(|f| f.kind)
                    == Some(crate::core::FailureKind::Step);
                if outcome.failure.is_none() && step {
                    recipes::Walk::StepFailure
                } else {
                    recipes::Walk::OtherFailure
                }
            }
            _ => recipes::Walk::Other,
        };
        let facts = recipes::RunFacts {
            pr: pr_state.is_some(),
            mocked: mock.is_some(),
            save_plans: config.save_plans != Some(false),
            in_book: recipes::in_book(&app_root, &req.plan_file),
            walk,
            recipe: recipe.as_ref(),
            has_input_values: matches!(&recipe, Some(recipes::RecipeCandidate::Markdown { markdown, .. })
                if crate::redact::redact_inputs(markdown) != *markdown),
        };
        let candidate = ctx.record.candidate.clone();
        let platform = platform_str(req.platform);
        let prepared_recipe = if record_error.is_none() && report_error.is_none() {
            recipes::decide(&facts, || recipes::base_identity(&mut *ctx.runner, &candidate))
        } else {
            recipes::Decision::Nothing
        };

        // The last cancellation sample follows the report and all handoff preparation.
        let late = ensure_running(ctx.runner, "publish").err();
        let handoff_ready = late.is_none()
            && record_error.is_none()
            && report_error.is_none()
            && !ctx.record.terminal.as_ref().unwrap().cancelled;
        if let Some(late) = late {
            if choose_cancel(late, &mut result, &mut failure) && record_error.is_none() {
                record_error = persist(&mut ctx, &failure).err();
                if record_error.is_none() && report_error.is_none() {
                    let (path, error) = write_final_report(
                        &run_dir,
                        &report_input,
                        failure.as_ref(),
                        ctx.record.resources.ios_physical.as_ref(),
                        ctx.record.build.as_ref().and_then(|plan| {
                            report::render_supplied_apk(plan, result, failure.as_ref())
                        }),
                    );
                    report_path = path.or(report_path);
                    report_error = error;
                }
            }
        }
        let report_failed = report_error.is_some();
        if let Some(error) = report_error {
            ctx.notes.push(("report_write_error".into(), error.detail.to_string()));
            if record_error.is_none() && !ctx.record.terminal.as_ref().unwrap().cancelled {
                result = ReceiptResult::Failed;
                failure = Some(error);
                record_error = persist(&mut ctx, &failure).err();
            }
        }
        let record_failed = record_error.is_some();
        if let Some(mut error) = record_error {
            result = ReceiptResult::Failed;
            error.next_action = OutputText::from_output(
                "the persisted run may have stale ownership; check storage, then inspect status before running cleanup",
            );
            failure = Some(error);
        }
        if report_failed || record_failed {
            report_path = None;
            let stale = match std::fs::remove_file(run_dir.join("report.md")) {
                Ok(()) => "terminal report is unavailable".to_string(),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => "terminal report is unavailable".to_string(),
                Err(error) => format!("terminal report is stale and was not advertised; could not remove it: {error}"),
            };
            ctx.notes.push(("report_unavailable".into(), stale));
        }
        if handoff_ready {
            if let Some(bytes) = pr_bytes {
                if let Err(e) = std::fs::write(run_dir.join("pr.json"), bytes) {
                    ctx.notes.push(("pr_record".to_string(), format!("could not persist: {e}")));
                }
            }
        }
        let recipe = match if handoff_ready {
            prepared_recipe
        } else {
            recipes::Decision::Nothing
        } {
            recipes::Decision::Nothing => None,
            recipes::Decision::Report(outcome) => Some(outcome),
            recipes::Decision::Save { slug, markdown } => {
                Some(recipes::save(&app_root, slug, markdown))
            }
            recipes::Decision::Mark { broken: true } => {
                Some(recipes::flag(&req.plan_file, platform, &plan))
            }
            recipes::Decision::Mark { broken: false } => {
                Some(recipes::clear(&req.plan_file, platform, &plan))
            }
        };
        let owed = Owed::read(&ctx.record, all_clean);
        let mut receipt = finish_receipt(ctx, result, failure);
        receipt.recipe = recipe;
        receipt.tested_older_commit = tested_older_commit;
        receipt.ledger = Some(report::summarize_final(&outcome.ledger, receipt.failure.as_ref()));
        receipt.blocks_written = outcome.ledger.blocks_written.clone().unwrap_or_default();
        receipt.hints = hints;
        receipt.blocks_not_saved = outcome
            .ledger
            .blocks
            .iter()
            .filter(|block| block.saved == Some(false))
            .map(|block| crate::receipt::BlockNotSaved {
                block: block.key.clone(),
                reason: block.unsavable.clone().unwrap_or_default(),
            })
            .collect();
        receipt.worktree_drift = drift;
        if let Some(path) = report_path {
            receipt.artifacts.insert("report".to_string(), path);
        }
        receipt.artifacts.insert("ledger".to_string(), ledger_path);
        for (name, rendered) in cleanup {
            receipt.cleanup.insert(name, rendered);
        }
        let runner_cleanup = receipt.recovery.as_ref()
            .filter(|r| r.key.as_deref() == Some("ios_runner_cleanup"));
        if !all_clean && runner_cleanup.is_none() {
            let mut next = format!("qaren cleanup {run_id} --json");
            // A held run's failure already names the inspection steps and this cleanup command.
            if let Some(failure) = receipt.failure.as_mut().filter(|_| receipt.held.is_none()) {
                next = cleanup_first(&next, failure);
                failure.next_action = crate::redact::OutputText::from_output(&next);
            }
            receipt.next_action = next;
        }
        // Both normal teardown and iOS runner cleanup can replace the original inspection advice.
        if let Some(failure) = receipt.failure.as_mut().filter(|f| {
            (!all_clean || runner_cleanup.is_some()) && may_repeat(f.code, f.progress.as_ref())
        }) {
            let step = match runner_cleanup {
                Some(r) if r.next_rung.is_none() => r.runner_next_action(&run_id),
                _ => cleanup_step(&run_id, &owed, runner_cleanup.map(|r| r.action)),
            };
            receipt.next_action = format!(
                "{} {step} {}", crate::failure::UNCERTAIN_REVIEW, crate::failure::UNCERTAIN_STOP
            );
            failure.next_action = OutputText::from_output(&receipt.next_action);
        }
        settle_uncertain(&mut receipt, &owed);
        receipt
    };
    let mut receipt = held(ctx);
    // The copy is as large as the APK and the receipt keeps its digest, so a finished run does not keep it.
    if let Some(copy) = supplied_copy_path {
        match std::fs::remove_file(&copy) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
                receipt.outcomes.insert(
                    "supplied_apk_copy".to_string(),
                    format!("{} was not removed: {e}", copy.display()),
                );
            }
            _ => {}
        }
    }
    Ok(receipt)
}

// A report lands up to 45 s after the crash; finding one is lane health and never changes the result.
const SPRINGBOARD_SCAN_SECONDS: u64 = 60;

fn springboard_scan_wait_seconds(outcome: &core::CoreOutcome) -> u64 {
    if outcome.failure.is_some() || outcome.group_survived {
        return SPRINGBOARD_SCAN_SECONDS;
    }
    match outcome.verdict {
        Verdict::Pass => 0,
        Verdict::Fail
            if outcome.ledger.failure.as_ref().and_then(|f| f.kind)
                == Some(core::FailureKind::Step) =>
        {
            0
        }
        _ => SPRINGBOARD_SCAN_SECONDS,
    }
}

fn springboard_crash_after(
    runner: &mut dyn Runner,
    udid: &str,
    since_ms: u64,
    wait_seconds: u64,
) -> Option<String> {
    let window = core::CrashWindow {
        since_ms,
        until_ms: None,
        process: core::CrashedProcess::Any,
        wait_seconds,
    };
    let facts = wait_for_crash(runner, ios::SPRINGBOARD_BUNDLE_ID, udid, window)??;
    let exception = facts
        .exception
        .map(|e| format!(" ({e})"))
        .unwrap_or_default();
    Some(format!(
        "Observed a SpringBoard crash at {} on this simulator{exception}; attribution to this run is unverified; the result stands",
        timefmt::iso8601_utc(facts.occurred_at_ms?)
    ))
}

fn app_crash_words(
    runner: &mut dyn Runner,
    app_id: &str,
    udid: &str,
    window: core::CrashWindow,
) -> Option<String> {
    let found = wait_for_crash(runner, app_id, udid, window)?;
    Some(match found.and_then(|facts| Some((facts.occurred_at_ms?, facts))) {
        Some((at_ms, facts)) => format!(
            "crash report of {}: {}",
            timefmt::iso8601_utc(at_ms),
            facts.words()
        ),
        None => "no crash report had arrived yet, look in ~/Library/Logs/DiagnosticReports".into(),
    })
}

// One look a second until the report is there, the wait is over or the run is cancelled. None: without a home folder
// there is nowhere to look.
fn wait_for_crash(
    runner: &mut dyn Runner,
    bundle_id: &str,
    udid: &str,
    window: core::CrashWindow,
) -> Option<Option<ios::CrashFacts>> {
    let reports = Path::new(&runner.env_var("HOME")?).join("Library/Logs/DiagnosticReports");
    let holds = |at_ms, pid| window.holds(at_ms, pid);
    for left in (0..=window.wait_seconds).rev() {
        let found = ios::newest_crash_facts(&reports, bundle_id, udid, holds);
        if found.is_some() {
            return Some(found);
        }
        if left == 0 || runner.cancellation().is_some() {
            break;
        }
        runner.sleep(std::time::Duration::from_secs(1));
    }
    Some(None)
}

// ⑨: encode, trim and the window notes, shared by pr and check --record.
#[allow(clippy::too_many_arguments)]
fn finish_video(
    ctx: &mut Ctx,
    run_dir: &Path,
    video: Option<VideoStatus>,
    recorded: bool,
    walk_refused: bool,
    outcome: &core::CoreOutcome,
    platform: Platform,
    recording_from: u64,
    recording_ready: u64,
    t0: u64,
) -> (VideoStatus, Vec<record::VideoStall>) {
    let mut continuity = Vec::new();
    let raw = record::raw_capture(&run_dir.join("media"));
    let video = video.unwrap_or_else(|| record::finalize(ctx.runner, run_dir));
    let ledger = &outcome.ledger;
    // The copy skips setup while preserving admission and pre-plan login boundaries.
    let offset = ledger.admitted_at_ms.map(|admitted| {
        admitted
            .max(ledger.publish_from_ms.unwrap_or(admitted))
            .saturating_sub(recording_from)
            .max(outcome.first_step_start_ms.unwrap_or(0))
    });
    // Row t is relative to t0, taken after the recording started, so it can only cut before the true last-row frame.
    let end = ledger.steps.iter().map(|s| s.t).max();
    let window = offset
        .zip(end)
        .filter(|_| !ledger.publication_interrupted);
    // A frame from before the login's end, or from before admission when a listed text showed there, stays on screen
    // until the next one, so the copy starts at a frame recorded after it. The raw capture is read before it is
    // reclaimed.
    let listed_before = ledger.listed.as_ref().is_some_and(|listed| listed.before);
    let after_private = ledger
        .publish_from_ms
        .map(|at| (Private::Login, at))
        .or(ledger
            .admitted_at_ms
            .filter(|_| listed_before)
            .map(|at| (Private::Listed, at)))
        .zip(window)
        .filter(|_| video == VideoStatus::Available)
        .map(|((private, gone_at), (_, end))| {
            let from = gone_at.saturating_sub(recording_from);
            // The end counts from t0, so lines that took less time than the recorder's start end before `from`
            // here: a frame between them cannot be told from one after the last line.
            let first = if from < end {
                record::first_frame_between(ctx.runner, run_dir, from, end)
            } else {
                record::FirstFrame::NotRecorded
            };
            AfterPrivate {
                private,
                gone_at,
                from,
                end,
                recorder_start_ms: t0.saturating_sub(recording_from),
                first,
            }
        });
    if video == VideoStatus::Available {
        if let Some(bytes) = reclaim_raw_capture(run_dir) {
            ctx.notes.push((
                "reclaimed".to_string(),
                format!(
                    "media/{}: {bytes} bytes",
                    raw.file_name().unwrap().to_string_lossy()
                ),
            ));
        }
    }
    // A privacy-withheld status made no capture, so an interrupted walk cannot replace its reason.
    let withheld = video
        .reason()
        .is_some_and(record::VideoReason::withheld_recording);
    let first = match after_private {
        Some(AfterPrivate {
            private,
            from,
            first: record::FirstFrame::At(first),
            ..
        }) => Some((private, from, first)),
        _ => None,
    };
    let video = if let Some(after) = after_private.filter(|_| first.is_none()) {
        clip_without_a_recorded_frame(ctx, run_dir, ledger, platform, t0, &after)
    } else if video == VideoStatus::Available
        || (outcome.ledger.publication_interrupted && !withheld)
    {
        let late_start = first.filter(|(_, _, first)| offset < Some(*first));
        let offset = offset.max(first.map(|(_, _, first)| first));
        let short = first
            .and(offset.zip(end))
            .filter(|(start, end)| end.saturating_sub(*start) < record::SHORTEST_LOGIN_CLIP_MS);
        let video = match short {
            Some((start, end)) => record::shortest_login_clip(ctx.runner, run_dir, start, end),
            None => record::publication_copy(
                ctx.runner,
                run_dir,
                offset,
                end,
                outcome.ledger.publication_interrupted,
            ),
        };
        if let Some((start, end)) = short.filter(|_| video == VideoStatus::Available) {
            ctx.notes.push((
                "video_held_frame".into(),
                format!("the last line came {} ms after the clip's start at {start} ms; the clip holds its last frame until it is 1 s long", end.saturating_sub(start)),
            ));
        }
        let ended_early = match offset {
            Some(start)
                if short.is_none() && video.reason() == Some(record::VideoReason::TrimFailed) =>
            {
                record::recording_ended_before(ctx.runner, run_dir, start)
                    .map(|recorded| (start, recorded))
            }
            _ => None,
        };
        let video = match ended_early.zip(end) {
            Some(((start, recorded), end)) => {
                let held = record::hold_last_frame(ctx.runner, run_dir, start, end);
                if held == VideoStatus::Available {
                    ctx.notes.push((
                        "video_held_frame".into(),
                        format!("the recorder wrote no frame after {recorded} ms and the clip starts at {start} ms; the whole clip shows the last recorded frame"),
                    ));
                }
                held
            }
            None => video,
        };
        if video == VideoStatus::Available {
            if let Some((private, from, first)) = late_start {
                let (moment, shown) = private.words();
                ctx.notes.push((
                    "video_late_start".into(),
                    format!("the recorder wrote no frame between {from} ms, when {moment}, and {first} ms; the clip starts there, because an earlier frame can still show {shown}"),
                ));
            }
            if let Some(offset) = offset.filter(|_| platform == Platform::Ios) {
                if let Some(stalls) = record::detect_continuity(
                    ctx.runner,
                    run_dir,
                    &outcome.ledger,
                    recording_from,
                    recording_ready,
                    offset,
                    t0,
                ) {
                    continuity = stalls;
                    ctx.notes.push((
                        "video_continuity".into(),
                        if continuity.is_empty() {
                            "examined".into()
                        } else {
                            continuity
                                .iter()
                                .map(record::VideoStall::receipt)
                                .collect::<Vec<_>>()
                                .join("; ")
                        },
                    ));
                }
                if let Some(added) =
                    record::end_on_last_picture(ctx.runner, run_dir, &outcome.ledger)
                {
                    ctx.notes.push(("video_end_picture".into(), added));
                }
            }
            if let Some((start, end)) = offset.zip(end).and_then(|(start, end)| {
                let admitted = outcome.ledger.admitted_at_ms?;
                Some((
                    recording_from.checked_add(start)?.checked_sub(admitted)?,
                    recording_from.checked_add(end)?.checked_sub(admitted)?,
                ))
            }) {
                ctx.notes
                    .push(("video_window".into(), format!("start={start}; end={end}")));
            }
        }
        video
    } else {
        video
    };
    (
        name_what_ended_it(ctx, video, recorded, walk_refused),
        continuity,
    )
}

// A refused walk gets no video whatever the recorder and the encoder do, and a cancelled run refuses the encoder's
// commands, so a failure of theirs is not the reason. An interruption came first and also rules a video out.
fn name_what_ended_it(
    ctx: &Ctx,
    video: VideoStatus,
    recorded: bool,
    walk_refused: bool,
) -> VideoStatus {
    if !recorded
        || video == VideoStatus::Available
        || video.reason() == Some(record::VideoReason::Interrupted)
    {
        return video;
    }
    // The whole recording can be in media/video.mp4 by now, but refusal_ledger leaves out the admission time, and
    // without it no trimmed copy is made.
    if walk_refused {
        return VideoStatus::unavailable(
            record::VideoReason::WalkRefused.public_detail().into(),
        );
    }
    match ctx.runner.cancellation() {
        Some(detail) => VideoStatus::Unavailable {
            code: record::VideoReason::Cancelled,
            detail,
        },
        None => video,
    }
}

// The teardown asks a recorder that did not stop cleanly once more, so only then is it settled where the recording is.
fn place_unfinalized_video(ctx: &mut Ctx) {
    if matches!(ctx.check_video, Some(CheckVideo::Unfinalized(_))) {
        let run_dir = RunRecord::run_dir(&ctx.runs_root, &ctx.record.run_id);
        let video = CheckVideo::Unfinalized(record::locate_raw_capture(&ctx.record, &run_dir));
        video.note(&mut ctx.notes);
        ctx.check_video = Some(video);
    }
}

// What an old frame can still show although the screen no longer does.
#[derive(Clone, Copy)]
enum Private {
    Login,
    Listed,
}

impl Private {
    // When it was gone, and what it is.
    fn words(self) -> (&'static str, &'static str) {
        match self {
            Self::Login => ("the login replay ended", "the login screen"),
            Self::Listed => (
                "the app was admitted",
                "a listed text or a toast QaReN could not read",
            ),
        }
    }
}

// What the recorder wrote once it was gone; `from` and `end` count from the recording's start.
struct AfterPrivate {
    private: Private,
    gone_at: u64,
    from: u64,
    end: u64,
    recorder_start_ms: u64,
    first: record::FirstFrame,
}

// The recorder writes a frame only when the screen changes, so a screen that stayed still after the private moment
// left none, and the frame before it can still show that moment. A plan line's own picture stands in for it.
fn clip_without_a_recorded_frame(
    ctx: &mut Ctx,
    run_dir: &Path,
    ledger: &core::Ledger,
    platform: Platform,
    t0: u64,
    after: &AfterPrivate,
) -> VideoStatus {
    let last_line = if after.from < after.end {
        format!("{} ms, the last line", after.end)
    } else {
        format!(
            "the last line, which ended {} ms later: the recorder took {} ms to start, so a later frame can come from after that line",
            (after.end + after.recorder_start_ms).saturating_sub(after.from),
            after.recorder_start_ms
        )
    };
    let (moment, still_shown) = after.private.words();
    let span = format!(
        "between {} ms, when {moment}, and {last_line}; it shows no earlier frame, because it can still show {still_shown}",
        after.from
    );
    let unavailable =
        |reason: record::VideoReason| VideoStatus::unavailable(reason.public_detail().into());
    if after.first == record::FirstFrame::Unreadable {
        ctx.notes.push((
            "video_frame_not_held".into(),
            format!("QaReN could not read which frames were recorded {span}"),
        ));
        return unavailable(record::VideoReason::TrimFailed);
    }
    let shown = record::show_first_picture_after(ctx.runner, run_dir, ledger, t0, after.gone_at);
    let (video, instead) = match shown {
        Some((line, VideoStatus::Available)) => (
            VideoStatus::Available,
            format!("; the clip shows line {line}'s own picture for 1 s"),
        ),
        Some((line, failed)) => (
            failed,
            format!("; QaReN could not make a clip of line {line}'s own picture"),
        ),
        None => (
            unavailable(match after.private {
                Private::Login => record::VideoReason::NoFrameAfterLogin,
                Private::Listed => record::VideoReason::NoAdmittedFrame,
            }),
            String::new(),
        ),
    };
    ctx.notes.push((
        "video_frame_not_held".into(),
        format!("QaReN found no frame recorded {span}{instead}"),
    ));
    if video == VideoStatus::Available && platform == Platform::Ios {
        if let Some(added) = record::end_on_last_picture(ctx.runner, run_dir, ledger) {
            ctx.notes.push(("video_end_picture".into(), added));
        }
    }
    video
}

// The pull-request run's video statement and its head re-check.
#[allow(clippy::too_many_arguments)]
fn finish_pr_video(
    ctx: &mut Ctx,
    pr: &PrState,
    run_dir: &Path,
    video: Option<VideoStatus>,
    recorded: bool,
    walk_refused: bool,
    outcome: &core::CoreOutcome,
    platform: Platform,
    recording_from: u64,
    recording_ready: u64,
    t0: u64,
) -> (VideoStatus, Vec<record::VideoStall>, Option<String>) {
    let (video, continuity) = finish_video(
        ctx,
        run_dir,
        video,
        recorded,
        walk_refused,
        outcome,
        platform,
        recording_from,
        recording_ready,
        t0,
    );
    ctx.notes.push(("video".to_string(), video.to_string()));
    if let Some(code) = video.reason() {
        ctx.notes.push(("videoReason".into(), code.as_str().into()));
    }
    if let Some(line) = report::video_outcome_line(
        &outcome.ledger,
        &outcome.ledger.video_publication.clone().unwrap_or_default(),
        &video,
    ) {
        ctx.notes.push(("video_summary".into(), line));
    }
    // ⑭: a head that moved during the run means an older commit was tested.
    let mut tested_older_commit = None;
    match github::pr_view(ctx.runner, &pr.info.url, &pr.repo_root) {
        Ok(now) if now.head_ref_oid != pr.info.head_ref_oid => {
            tested_older_commit = Some(pr.info.head_ref_oid.clone());
        }
        Ok(_) => {}
        Err(f) => ctx
            .notes
            .push(("pr_head_recheck".to_string(), f.detail.to_string())),
    }
    (video, continuity, tested_older_commit)
}

// The raw capture in this run's own directory is redundant once a playable video.mp4 replaces it.
fn reclaim_raw_capture(run_dir: &Path) -> Option<u64> {
    let raw = record::raw_capture(&run_dir.join("media"));
    let meta = std::fs::symlink_metadata(&raw)
        .ok()
        .filter(|m| m.is_file())?;
    std::fs::remove_file(&raw).ok().map(|()| meta.len())
}

fn tested_device(device: &Device) -> TestedDevice {
    let (device_type, runtime) = match &device.ios {
        Some(IosTarget::Simulator {
            device_type,
            runtime,
        }) => (Some(device_type.clone()), Some(runtime.clone())),
        _ => (None, None),
    };
    let android = device.android.as_ref();
    TestedDevice {
        device_type,
        runtime,
        api_level: android.map(|target| target.api_level),
        emulator: android.is_some_and(|target| !target.physical),
    }
}

// The run's own identifiers, kept privately in pr.json so publication can redact them as whole words.
fn identity_values(device: &Device, metro_port: u16, resources: &Resources) -> Vec<String> {
    let mut values = vec![
        device.name.clone(),
        device.id.clone(),
        metro_port.to_string(),
    ];
    values.extend(resources.adb_local_serial.clone());
    values.extend(resources.usb_device.as_ref().map(|usb| usb.serial.clone()));
    values.extend(
        resources
            .app_install
            .as_ref()
            .map(|install| install.serial.clone()),
    );
    values.extend(
        resources
            .adb_server
            .as_ref()
            .map(|srv| srv.server_port.to_string()),
    );
    values.extend(
        resources
            .tunnel
            .as_ref()
            .map(|tunnel| tunnel.local_port.to_string()),
    );
    values.extend(resources.adb_reverse_port.map(|port| port.to_string()));
    if let Some(emulator) = &resources.android_emulator {
        values.extend([
            emulator.serial.clone(),
            emulator.avd.clone(),
            emulator.server_port.to_string(),
        ]);
    }
    if let Some(phone) = &resources.android_device {
        values.extend([
            phone.serial.clone(),
            phone.model.clone(),
            phone.server_port.to_string(),
        ]);
    }
    values.retain(|value| !value.is_empty());
    values.sort();
    values.dedup();
    values
}

pub fn app_root_for(config_path: &Path, project_root: &Path) -> Result<PathBuf, Failure> {
    let project = std::fs::canonicalize(project_root).map_err(|e| {
        Failure::new(
            "config",
            FailureCode::ScenarioUnreadable,
            format!(
                "cannot resolve the app root {}: {e}",
                project_root.display()
            ),
            "run check from the app directory that holds .qaren/config.yaml",
        )
    })?;
    let root = config_path
        .parent()
        .filter(|dir| dir.file_name().is_some_and(|name| name == ".qaren"))
        .and_then(Path::parent)
        .and_then(|dir| std::fs::canonicalize(dir).ok())
        .filter(|dir| dir.starts_with(&project))
        .unwrap_or(project);
    Ok(root)
}

// The folder of the app whose config is selected, relative to the repository. That config lies in the owner's
// checkout, so only this path finds the same app in a pull request's commit or its worktree.
fn selected_app_rel(req: &RunRequest, repo_root: &Path) -> Result<String, Failure> {
    let app = app_root_for(&req.config_path, &req.project_root)?;
    Ok(match app.strip_prefix(repo_root) {
        Ok(rel) if !rel.as_os_str().is_empty() => rel.to_string_lossy().into_owned(),
        _ => ".".to_string(),
    })
}

pub fn worktree_status(runner: &mut dyn Runner, app_root: &Path) -> Option<BTreeSet<String>> {
    let output = runner.run(&CmdSpec::new(
        "git-worktree-status",
        "git",
        &[
            "-C",
            &app_root.to_string_lossy(),
            "status",
            "--porcelain=v1",
            "-z",
            "--untracked-files=all",
            "--",
            ".",
            ":(exclude).qaren/actions",
        ],
        20,
    ));
    output.ok().then(|| porcelain_entries(&output.stdout))
}

// One `XY path` entry per change; a rename or copy also names its source path.
pub(crate) fn porcelain_entries(stdout: &str) -> BTreeSet<String> {
    let mut entries = BTreeSet::new();
    let mut records = stdout.split('\0').filter(|record| !record.is_empty());
    while let Some(record) = records.next() {
        let renamed = record.starts_with('R') || record.starts_with('C');
        let source = if renamed { records.next() } else { None };
        entries.insert(match source {
            Some(source) => format!("{record}\0{source}"),
            None => record.to_string(),
        });
    }
    entries
}

// Paths whose status changed during the walk, outside the block corpus; diagnostic only.
pub fn worktree_drift(before: &BTreeSet<String>, after: &BTreeSet<String>) -> Vec<String> {
    before
        .symmetric_difference(after)
        .filter(|entry| {
            let mut paths = entry.get(3..).unwrap_or(entry).split('\0');
            !candidate::is_untracked_watchman_cookie(
                entry.get(..2).unwrap_or(""),
                paths.next().unwrap_or(""),
                paths.next(),
            )
        })
        .flat_map(|entry| {
            entry
                .get(3..)
                .unwrap_or(entry)
                .split('\0')
                .map(str::to_string)
                .collect::<Vec<_>>()
        })
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect()
}

// Every write of report.md replaces the file, so each one appends the phone section again.
fn write_final_report(
    run_dir: &Path,
    input: &ReportInput<'_>,
    failure: Option<&Failure>,
    phone: Option<&crate::runrecord::IosPhysicalResource>,
    supplied: Option<String>,
) -> (Option<PathBuf>, Option<Failure>) {
    match report::write_final(run_dir, input, failure) {
        Ok(path) => {
            let error = phone
                .and_then(|phone| report::write_physical_iphone(&path, phone).err())
                .or_else(|| {
                    supplied.and_then(|section| report::append_section(&path, &section).err())
                });
            (Some(path), error)
        }
        Err(error) => (None, Some(error)),
    }
}

fn refusal_code(code: &str) -> FailureCode {
    if let Some((code, _, _)) = mock_scenario::refusal(code) {
        return code;
    }
    match code {
        "DEV_TARGET_MISSING" => FailureCode::DevTargetMissing,
        "PRESS_NOT_REGISTERED" => FailureCode::PressNotRegistered,
        "METRO_ORIGIN_MISMATCH" => FailureCode::MetroOriginMismatch,
        "PLAN_UNPARSEABLE" => FailureCode::PlanUnparseable,
        "BLOCK_START_MISSING" => FailureCode::BlockStartMissing,
        "LANE_NOT_WARM" => FailureCode::LaneNotWarm,
        "JEV_AUTH_FAILED" => FailureCode::JevAuthFailed,
        "JEV_REQUEST_INVALID" => FailureCode::JevRequestInvalid,
        "JEV_UNREACHABLE" => FailureCode::JevUnreachable,
        "RUN_CANCELLED" => FailureCode::RunCancelled,
        "REQUEST_FAULT_COUNT_UNKNOWN" => FailureCode::RequestFaultCountUnknown,
        "REQUEST_FAULT_LAPSED" => FailureCode::RequestFaultLapsed,
        "REQUEST_FAULT_FETCH_UNKNOWN" => FailureCode::RequestFaultFetchUnknown,
        "CONTINUATION_UNPROVEN" => FailureCode::ContinuationUnproven,
        "IOS_RUNNER_SIGNING_FAILED" => FailureCode::IosRunnerSigningFailed,
        "IOS_OWNER_PROMPT_PRESENT" => FailureCode::IosOwnerPromptPresent,
        "PLAN_NOT_NAVIGATION_ONLY" => FailureCode::PlanNotNavigationOnly,
        "NAVIGATION_ONLY_DIALOG" => FailureCode::NavigationOnlyDialog,
        "INTERACTION_POLICY_VIOLATION" => FailureCode::InteractionPolicyViolation,
        "RUNNER_INSTALL_BLOCKED"
        | "ANDROID_RUNNER_ARTIFACT_UNAVAILABLE"
        | "ANDROID_PLAY_PROTECT_PROMPT"
        | "ANDROID_DEVICE_LOW_MEMORY"
        | "ANDROID_WALK_PLAY_PROTECT_IN_FRONT"
        | "ANDROID_WALK_NOT_RESPONDING_IN_FRONT"
        | "ANDROID_WALK_SYSTEM_DIALOG_IN_FRONT"
        | "ANDROID_WALK_OTHER_APP_IN_FRONT"
        | "ANDROID_WALK_LAUNCHER_IN_FRONT"
        | "ANDROID_APP_NOT_READY" => FailureCode::DeviceUnavailable,
        code if code.starts_with("DEV_REDBOX_") => FailureCode::DevRedbox,
        _ => FailureCode::CoreRefused,
    }
}

#[cfg(test)]
mod hold_tests {
    use super::*;

    const PLAN: &str = "## QA\n\n1. Tap \"Tasks\"\n";
    const CLEANUP_PLAN: &str = "## QA\n\n1. Tap \"Tasks\"\n\n## Cleanup ##\n\n1. Tap \"Delete\"\n";

    #[test]
    fn hold_precedence_matrix() {
        let ios = Platform::Ios;
        let android = Platform::Android;
        // (explicit flag, CI, QAREN_HOLD_ON_FAIL, platform, pr, shutdown on exit, plan, expected)
        type Row<'a> = (
            Option<bool>,
            Option<&'a str>,
            Option<&'a str>,
            Platform,
            bool,
            bool,
            &'a str,
            bool,
        );
        let rows: [Row; 17] = [
            (None, None, None, ios, false, false, PLAN, true),
            (None, None, None, ios, true, false, PLAN, false),
            (Some(false), None, None, ios, false, false, PLAN, false),
            (Some(true), None, None, ios, true, false, PLAN, false),
            (
                Some(true),
                Some("true"),
                None,
                ios,
                false,
                false,
                PLAN,
                true,
            ),
            (
                Some(true),
                None,
                None,
                ios,
                false,
                false,
                CLEANUP_PLAN,
                true,
            ),
            (Some(true), None, None, ios, false, true, PLAN, true),
            (None, Some("true"), None, ios, false, false, PLAN, false),
            (None, Some("false"), None, ios, false, false, PLAN, false),
            (
                None,
                Some("true"),
                Some("1"),
                ios,
                false,
                false,
                PLAN,
                false,
            ),
            (
                None,
                None,
                Some("1"),
                ios,
                false,
                false,
                CLEANUP_PLAN,
                false,
            ),
            (None, None, Some("1"), ios, false, true, PLAN, false),
            (None, None, Some("0"), ios, false, false, PLAN, false),
            (None, None, Some("1"), ios, true, false, PLAN, false),
            (Some(true), None, Some("1"), ios, true, false, PLAN, false),
            (None, None, Some("1"), ios, false, false, PLAN, true),
            (Some(true), None, None, android, false, false, PLAN, false),
        ];
        for (i, (explicit, ci, env_hold, platform, pr, shutdown, plan, expected)) in
            rows.into_iter().enumerate()
        {
            let env = |name: &str| match name {
                "CI" => ci.map(str::to_string),
                "QAREN_HOLD_ON_FAIL" => env_hold.map(str::to_string),
                _ => None,
            };
            assert_eq!(
                hold_on_fail(explicit, env, platform, pr, shutdown, plan),
                expected,
                "row {i}"
            );
        }
    }
}

#[cfg(test)]
mod block_start_tests {
    use super::*;

    #[test]
    fn block_start_refusal_retains_typed_receipt_code() {
        let code = refusal_code("BLOCK_START_MISSING");
        assert_eq!(serde_json::to_value(code).unwrap(), "BLOCK_START_MISSING");
        assert!(code.is_refusal());
    }

    #[test]
    fn dev_error_overlay_refusals_share_one_code_and_pick_guidance_by_cause() {
        for (inner, next) in [
            ("DEV_REDBOX_REPEATED", "restart_app_from_plan_start"),
            ("DEV_REDBOX_DISMISS_FAILED", "restart_app_from_plan_start"),
            ("DEV_REDBOX_NO_SAFE_DISMISS", "restart_app_from_plan_start"),
            (
                "DEV_REDBOX_CLEARANCE_UNPROVEN",
                "restart_app_from_plan_start",
            ),
            (
                "DEV_REDBOX_ACTION_UNCERTAIN",
                "inspect_app_error_before_rerun",
            ),
        ] {
            let code = refusal_code(inner);
            assert_eq!(serde_json::to_value(code).unwrap(), "DEV_REDBOX", "{inner}");
            assert!(code.is_refusal(), "{inner}");
            assert_eq!(Failure::core_refusal_next_action(inner), next, "{inner}");
        }
        assert_eq!(refusal_code("DEV_REDBOX"), FailureCode::CoreRefused);
    }

    #[test]
    fn request_fault_walk_stops_keep_their_own_codes() {
        for code in [
            "REQUEST_FAULT_COUNT_UNKNOWN",
            "REQUEST_FAULT_LAPSED",
            "REQUEST_FAULT_FETCH_UNKNOWN",
        ] {
            let mapped = refusal_code(code);
            assert_eq!(serde_json::to_value(mapped).unwrap(), code);
            assert!(mapped.is_refusal(), "{code}");
        }
        assert_eq!(
            refusal_code("REQUEST_FAULT_UNAVAILABLE"),
            FailureCode::CoreRefused
        );
    }

    #[test]
    fn native_snapshot_incomplete_next_action_claims_no_rerun() {
        assert_eq!(
            refusal_code("NATIVE_SNAPSHOT_INCOMPLETE"),
            FailureCode::CoreRefused
        );
        assert_eq!(
            Failure::core_refusal_next_action("NATIVE_SNAPSHOT_INCOMPLETE"),
            "QaReN could not prove it read the whole screen. Report the run id with the available snapshot detail."
        );
    }

    #[test]
    fn a_play_protect_prompt_refusal_is_a_device_cause() {
        assert_eq!(
            refusal_code("ANDROID_PLAY_PROTECT_PROMPT"),
            FailureCode::DeviceUnavailable
        );
        assert_eq!(
            Failure::core_refusal_subreason("ANDROID_PLAY_PROTECT_PROMPT").as_deref(),
            Some("play-protect-prompt")
        );
        assert_eq!(
            Failure::core_refusal_next_action("ANDROID_PLAY_PROTECT_PROMPT"),
            "QaReN answers the Google Play Protect prompt that holds its runner install with \"Don't send\" only, and the detail says why it did not this time; re-run once; if it refuses again, report the code with the run id. QaReN never sends the app, presses no other control and changes no Play Protect setting"
        );
    }

    #[test]
    fn keyboard_hide_refusals_stay_core_refusals() {
        for code in [
            "KEYBOARD_PLATFORM_UNSUPPORTED",
            "KEYBOARD_RUNNER_PAIR_REQUIRED",
            "KEYBOARD_HIDE_UNAVAILABLE",
            "ACTION_CONTEXT_CHANGED",
        ] {
            assert_eq!(refusal_code(code), FailureCode::CoreRefused, "{code}");
        }
    }

    // Intent of the Open link step: an Open link refusal is a refusal of the run (exit 4), never a failed step.
    #[test]
    fn open_link_refusals_stay_core_refusals() {
        for code in [
            "LINK_NOT_DELIVERED",
            "LINK_SCHEME_NOT_REGISTERED",
            "LINK_SCHEME_UNREADABLE",
            "LINK_WARM_UNSUPPORTED",
        ] {
            assert_eq!(refusal_code(code), FailureCode::CoreRefused, "{code}");
        }
    }

    #[test]
    fn no_hide_method_refusal_names_the_setting() {
        assert_eq!(
            refusal_code("DEV_MENU_HIDE_UNVERIFIED_NO_HIDE_METHOD"),
            FailureCode::CoreRefused
        );
        assert_eq!(
            Failure::core_refusal_next_action("DEV_MENU_HIDE_UNVERIFIED_NO_HIDE_METHOD"),
            "re-run once without --fresh-install or --restart-device; if it refuses again, open the app's dev menu on this install and switch the tools button off (it stays off), then re-run"
        );
    }

    fn home_with_reports(name: &str, coalitions: &[&str]) -> PathBuf {
        let home = std::env::temp_dir().join(format!("qaren-{name}-{}", std::process::id()));
        let reports = home.join("Library/Logs/DiagnosticReports");
        let _ = std::fs::remove_dir_all(&home);
        std::fs::create_dir_all(&reports).unwrap();
        for (i, coalition) in coalitions.iter().enumerate() {
            let body = serde_json::json!({
                "procPath": "/Volumes/VOLUME/*/SpringBoard.app/SpringBoard",
                "coalitionName": format!("com.apple.CoreSimulator.SimDevice.{coalition}"),
                "exception": {"type": "EXC_BAD_ACCESS"},
                "captureTime": "2026-02-02 02:40:01.0000 +0000",
            });
            let text = format!("{{\"bundleID\":\"com.apple.springboard\"}}\n{body}");
            std::fs::write(reports.join(format!("SpringBoard-{i}.ips")), text).unwrap();
        }
        home
    }

    #[test]
    fn springboard_scan_stops_polling_when_cancelled() {
        let home = home_with_reports("springboard-cancelled", &[]);
        let mut runner = crate::exec::MockRunner::new();
        runner
            .environment
            .insert("HOME".into(), home.display().to_string());
        let start = runner.now_epoch_ms();
        runner.cancel_at_ms = Some((start + 2_000, "cancelled".into()));
        assert_eq!(springboard_crash_after(&mut runner, "AAAA", start, 60), None);
        assert_eq!(runner.now_epoch_ms(), start + 2_000);
        let _ = std::fs::remove_dir_all(home);
    }

    #[test]
    fn springboard_scan_without_wait_does_not_advance_the_clock() {
        let home = home_with_reports("springboard-no-wait", &[]);
        let mut runner = crate::exec::MockRunner::new();
        runner
            .environment
            .insert("HOME".into(), home.display().to_string());
        let start = runner.now_epoch_ms();
        assert_eq!(springboard_crash_after(&mut runner, "AAAA", start, 0), None);
        assert_eq!(runner.now_epoch_ms(), start);
        let _ = std::fs::remove_dir_all(home);
    }

    #[test]
    fn springboard_scan_without_wait_finds_an_existing_report() {
        let home = home_with_reports("springboard-no-wait-found", &["AAAA"]);
        let mut runner = crate::exec::MockRunner::new();
        runner
            .environment
            .insert("HOME".into(), home.display().to_string());
        let start = runner.now_epoch_ms();
        let note = springboard_crash_after(&mut runner, "AAAA", start, 0);
        assert_eq!(
            note.as_deref(),
            Some("Observed a SpringBoard crash at 2026-02-02T02:40:01Z on this simulator (EXC_BAD_ACCESS); attribution to this run is unverified; the result stands")
        );
        assert_eq!(runner.now_epoch_ms(), start);
        let _ = std::fs::remove_dir_all(home);
    }

    #[test]
    fn springboard_scan_waits_only_for_abnormal_outcomes() {
        let refused = Verdict::Refused {
            code: "CDP_NOT_CONNECTED".into(),
            message: "attach refused".into(),
        };
        let rows = [
            (Verdict::Pass, false, false, false, 0),
            (Verdict::Fail, true, false, false, 0),
            (Verdict::Fail, false, false, false, 60),
            (refused.clone(), false, false, false, 60),
            (refused, true, false, false, 60),
            (Verdict::Pass, false, true, false, 60),
            (Verdict::Pass, false, false, true, 60),
            (Verdict::Fail, true, true, false, 60),
            (Verdict::Fail, true, false, true, 60),
        ];
        for (verdict, step_failure, failure, group_survived, expected) in rows {
            let mut ledger = core::synthesized_ledger(&[], "FAIL", "failure");
            if step_failure {
                ledger.failure.as_mut().unwrap().kind = Some(core::FailureKind::Step);
            }
            let outcome = core::CoreOutcome {
                pid: 1,
                ledger,
                verdict,
                exit: None,
                failure: failure.then(|| {
                    Failure::new(
                        "walk",
                        FailureCode::CoreResultMissing,
                        "no result line",
                        "retry",
                    )
                }),
                group_survived,
                admitted: true,
                first_step_start_ms: None,
                announcements_complete: true,
                interaction: None,
                mock: None,
            };
            assert_eq!(
                springboard_scan_wait_seconds(&outcome),
                expected,
                "{outcome:?}"
            );
        }
    }

    #[test]
    fn springboard_report_after_teardown_is_not_attributed_to_this_run() {
        let udid = "AAAABBBB-1111-2222-3333-444455556666";
        let home = home_with_reports("springboard-found", &["FFFF", udid]);
        let mut runner = crate::exec::MockRunner::new();
        runner
            .environment
            .insert("HOME".into(), home.display().to_string());
        let start = runner.now_epoch_ms();
        let report_time = std::time::UNIX_EPOCH + std::time::Duration::from_millis(start + 91_000);
        std::fs::File::options()
            .write(true)
            .open(home.join("Library/Logs/DiagnosticReports/SpringBoard-1.ips"))
            .unwrap()
            .set_times(std::fs::FileTimes::new().set_modified(report_time))
            .unwrap();
        runner.sleep(std::time::Duration::from_secs(92));
        let note = springboard_crash_after(&mut runner, udid, start, 60);
        assert_eq!(
            note.as_deref(),
            Some("Observed a SpringBoard crash at 2026-02-02T02:40:01Z on this simulator (EXC_BAD_ACCESS); attribution to this run is unverified; the result stands")
        );
        assert_eq!(runner.now_epoch_ms(), start + 92_000);
        let _ = std::fs::remove_dir_all(home);
    }

    #[test]
    fn springboard_scan_ignores_other_simulators_for_the_whole_window() {
        let home = home_with_reports("springboard-absent", &["FFFF"]);
        let mut runner = crate::exec::MockRunner::new();
        runner
            .environment
            .insert("HOME".into(), home.display().to_string());
        let start = runner.now_epoch_ms();
        runner.sleep(std::time::Duration::from_secs(90));
        assert_eq!(springboard_crash_after(&mut runner, "AAAA", start, 60), None);
        assert_eq!(runner.now_epoch_ms(), start + 150_000);
        let _ = std::fs::remove_dir_all(home);
    }
}

// The borrowed emulator's package list, read like the simulator's inventory: only a clean read decides.
fn app_presence(
    runner: &mut dyn Runner,
    udid: &str,
    app_id: &str,
    android: Option<&core::AndroidEnv>,
) -> ios::AppPresence {
    let Some(emulator) = android else {
        return ios::probe_app_presence(runner, udid, app_id);
    };
    let list = runner.run(&android::pm_list_packages_with_kept_data_spec(
        &emulator.platform_tools.join("adb"),
        emulator.server_port,
        &emulator.serial,
        app_id,
    ));
    if !list.ok() || !list.stderr.is_empty() {
        ios::AppPresence::Unknown
    } else if android::package_list_has_exact(&list.stdout, app_id) {
        ios::AppPresence::Installed
    } else {
        ios::AppPresence::ProvenAbsent
    }
}

pub(crate) fn reset_app(
    ctx: &mut Ctx,
    udid: &str,
    app_id: &str,
    android: Option<&core::AndroidEnv>,
) -> Result<(), Failure> {
    ensure_running(ctx.runner, "fresh_install")?;
    let device = if ctx.record.resources.android_device.is_some() {
        "device"
    } else if android.is_some() {
        "emulator"
    } else {
        "simulator"
    };
    let unknown = || {
        Failure::new(
            "fresh_install",
            FailureCode::AppPresenceUnknown,
            "a successful structured app inventory could not prove app presence or absence",
            format!("restore {device} inventory access before retrying the fresh install"),
        )
    };
    match app_presence(ctx.runner, udid, app_id, android) {
        ios::AppPresence::Unknown => return Err(unknown()),
        ios::AppPresence::ProvenAbsent => {}
        ios::AppPresence::Installed => {
            let at = timefmt::iso8601_utc(ctx.runner.now_epoch_ms());
            ctx.record.push_history(
                at,
                "fresh install: reset admitted, uninstalling selected app",
            );
            ctx.save()?;
            ensure_running(ctx.runner, "fresh_install")?;
            let uninstalled = match android {
                // adb can exit 0 on a refused uninstall; only its Success line reports removal.
                Some(emulator) => {
                    let output = ctx.runner.run(&android::uninstall_spec(
                        &emulator.platform_tools.join("adb"),
                        emulator.server_port,
                        &emulator.serial,
                        app_id,
                    ));
                    output.ok() && output.stdout.contains("Success")
                }
                None => ctx.runner.run(&ios::uninstall_app_spec(udid, app_id)).ok(),
            };
            if !uninstalled {
                return Err(Failure::new(
                    "fresh_install",
                    FailureCode::AppResetFailed,
                    "uninstall did not complete successfully on the selected device",
                    format!("inspect {device} health and retry the fresh install"),
                ));
            }
            match app_presence(ctx.runner, udid, app_id, android) {
                ios::AppPresence::ProvenAbsent => {}
                ios::AppPresence::Unknown => return Err(unknown()),
                ios::AppPresence::Installed => {
                    return Err(Failure::new(
                        "fresh_install",
                        FailureCode::AppResetFailed,
                        "the selected app remains installed after uninstall",
                        format!("inspect {device} health and retry the fresh install"),
                    ))
                }
            }
        }
    }
    let at = timefmt::iso8601_utc(ctx.runner.now_epoch_ms());
    ctx.record.resources.fresh_install = Some(crate::runrecord::FreshInstallEvidence {
        run_id: ctx.record.run_id.clone(),
        app_id: app_id.to_string(),
        device_id: udid.to_string(),
        proven_absent_at: at.clone(),
        status: crate::runrecord::FreshInstallStatus::ProvenAbsent,
    });
    ctx.record
        .push_history(at, "fresh install: selected app proven absent");
    ctx.save()?;
    ctx.notes
        .push(("fresh_install".to_string(), "proven_absent".to_string()));
    Ok(())
}

fn boot_selected_device(
    ctx: &mut Ctx,
    device: &Device,
    restart: bool,
    restart_shutdown_unresolved: &mut bool,
) -> Result<(), Failure> {
    ensure_running(ctx.runner, "boot_device")?;
    let failed = |detail| {
        Failure::new(
            "boot_device",
            FailureCode::SimulatorBootFailed,
            detail,
            "check the selected simulator's health and inventory, then re-run",
        )
    };
    let Some(IosTarget::Simulator {
        device_type,
        runtime,
    }) = device.ios.as_ref()
    else {
        return Err(failed(
            "selected simulator lacks recorded runtime and device type",
        ));
    };
    let mut needs_boot = device.needs_boot;
    if restart && !device.needs_boot {
        // The pre-shutdown proof shares the boot budget; the readback gets its own.
        let deadline = ctx.runner.monotonic_ms().saturating_add(
            ctx.record
                .scenario
                .deadlines
                .device_boot_seconds
                .saturating_mul(1000),
        );
        let shutdown = ios::shutdown_selected_sim_until(
            ctx.runner,
            &device.id,
            device_type,
            runtime,
            deadline,
            &mut |runner| ensure_running(runner, "boot_device"),
        );
        *restart_shutdown_unresolved = matches!(
            &shutdown,
            ios::SelectedSimShutdown::ShutdownFailed | ios::SelectedSimShutdown::ReadbackInvalid
        );
        ensure_running(ctx.runner, "boot_device")?;
        match shutdown {
            ios::SelectedSimShutdown::ShutDown | ios::SelectedSimShutdown::AlreadyShutdown => {
                needs_boot = true;
            }
            ios::SelectedSimShutdown::InventoryUnavailable(unavailable) => {
                return Err(unavailable.into_failure("boot_device", FailureCode::SimulatorInventoryUnavailable));
            }
            ios::SelectedSimShutdown::InventoryInvalid => {
                return Err(failed(
                    "inventory did not prove the exact selected simulator before restart shutdown",
                ))
            }
            ios::SelectedSimShutdown::ShutdownFailed => {
                return Err(failed(
                    "simctl shutdown did not complete successfully for the selected simulator",
                ))
            }
            ios::SelectedSimShutdown::ReadbackInvalid => {
                return Err(failed(
                    "inventory did not prove the exact selected simulator Shutdown with unchanged runtime and device type",
                ))
            }
        }
    }
    prepare::boot_borrowed_ios(ctx, needs_boot)
}

// A driver is recorded only as the leader of its own group, running the runner test for this simulator.
pub fn runner_driver(
    runner: &mut dyn Runner,
    pid: i32,
    udid: &str,
) -> Option<crate::runrecord::RunnerDriverResource> {
    if crate::adapters::metro::pgid_of(runner, pid) != Some(pid) {
        return None;
    }
    let identity = capture_pid_identity(runner, pid)?;
    let command = identity.command.as_str();
    (command.contains("xcodebuild")
        && command.contains("test-without-building")
        && command.contains(udid))
    .then_some(crate::runrecord::RunnerDriverResource {
        pgid: pid,
        identity,
    })
}

fn finish_failed(
    mut ctx: Ctx,
    node: &Path,
    runtime_dir: &Path,
    failure: Failure,
    retain_device_lease: bool,
) -> Receipt {
    let failure = if failure.code == FailureCode::RunCancelled && failure.phase == "fresh_install" {
        failure
    } else {
        ensure_running(ctx.runner, &failure.phase)
            .err()
            .unwrap_or(failure)
    };
    events::close_running(StageState::Failed, Some(&failure.code_str()), &[]);
    let (cleanup, _, _) = teardown(
        &mut ctx,
        node,
        runtime_dir,
        false,
        retain_device_lease,
        false,
        false,
    );
    place_unfinalized_video(&mut ctx);
    let mut receipt = ctx.fail(failure);
    for (name, rendered) in cleanup {
        receipt.cleanup.insert(name, rendered);
    }
    receipt
}

// Only a core-reported FAIL or target-class refusal after admission holds; a cancelled run gets normal teardown.
fn hold_after_walk(
    ctx: &mut Ctx,
    req: &RunRequest,
    plan: &str,
    outcome: &core::CoreOutcome,
) -> bool {
    if req.hold == Some(true) && req.platform != Platform::Ios {
        ctx.notes.push((
            "hold".to_string(),
            "hold unsupported on android".to_string(),
        ));
    }
    let target_class = match &outcome.verdict {
        Verdict::Fail => true,
        Verdict::Refused { code, .. } => crate::failure::target_class_refusal(code),
        Verdict::Pass => false,
    };
    // A synthesized failure (deadline kill, missing result, contract violation) is not a plan deviation.
    target_class
        && outcome.failure.is_none()
        && outcome.admitted
        && ctx.runner.cancellation().is_none()
        && hold_on_fail(
            req.hold,
            |name| ctx.runner.env_var(name),
            req.platform,
            req.pr.is_some(),
            req.shutdown_device_on_exit,
            plan,
        )
}

fn install_run_deps(
    ctx: &mut Ctx,
    config: &CheckConfig,
    pr: Option<&PrState>,
    lock_root: &Path,
) -> Result<(), Failure> {
    if let Some(pr) = pr {
        crate::deps_cache::restore(ctx, &pr.repo_root, config.deps_cache != Some(false))?;
    }
    let withheld = pr.and_then(|pr| pr.withheld.as_ref());
    let (tool, hidden) = match ctx.record.candidate.manager() {
        crate::package_manager::Manager::Npm => ("npm", "none of the variables registryAuthEnv lists"),
        // Some reach a pnpm install without a list.
        crate::package_manager::Manager::Pnpm => ("pnpm", "no registry variable"),
    };
    if let Some(outside) = withheld {
        ctx.notes
            .push(("registry_auth".into(), format!("{tool} received {hidden}: {}", outside.why)));
    }
    if let Err(failure) = prepare::install_deps(ctx, lock_root) {
        return Err(match withheld {
            // The app's own settings read none here, or the run had refused; the person's own, or a package script, still can.
            Some(outside) if failure.code == FailureCode::DepsInstallFailed => {
                let advice = format!(
                    "QaReN gave {tool} {hidden}, because {}. If the install needs one: {}",
                    outside.why, outside.next
                );
                prepare::advise_after_install(ctx, failure, &advice)
            }
            Some(_) => failure,
            None => prepare::with_login_advice(ctx, failure),
        });
    }
    if pr.is_some() {
        crate::deps_cache::stage(ctx)?;
    }
    Ok(())
}

// Returns rendered outcomes, whether every leg is clean, and whether the run's producers are proven gone.
fn teardown(
    ctx: &mut Ctx,
    node: &Path,
    runtime_dir: &Path,
    wait_unresolved: bool,
    retain_device_lease: bool,
    hold: bool,
    keep_runner: bool,
) -> (Vec<(String, String)>, bool, bool) {
    events::stage("cleanup", StageState::Running, None, None);
    let held = Outcome::Held(format!(
        "{HOLD_REASON}; qaren cleanup {} can retry the release once the resources that gate the lease are accounted for",
        ctx.record.run_id
    ));
    let mut outcomes: Vec<(String, Outcome)> = Vec::new();
    if let Some(outcome) =
        crate::commands::cleanup::cleanup_build(ctx.runner, &mut ctx.record, &ctx.runs_root)
    {
        outcomes.push(("build_process".to_string(), outcome));
    }
    if let Some(outcome) =
        cleanup_core(ctx.runner, &mut ctx.record, &ctx.runs_root, wait_unresolved)
    {
        outcomes.push(("core".to_string(), outcome));
    }
    // A signal during core cleanup still gets the normal teardown.
    let hold = hold && ctx.runner.cancellation().is_none();
    if let Some(m) = ctx.record.resources.metro.clone() {
        // Held Metro stays recorded, so qaren cleanup or the next run's reclaim stops it.
        let outcome = if hold {
            held.clone()
        } else {
            cleanup_process_group(
                ctx.runner,
                m.identity.as_ref(),
                m.spawned.pgid,
                Some(m.port),
            )
        };
        if outcome.clean() {
            ctx.record.resources.metro = None;
        }
        outcomes.push(("metro".to_string(), outcome));
    }
    if let Some(outcome) = crate::commands::cleanup::cleanup_build_slot(ctx.runner, &mut ctx.record)
    {
        outcomes.push(("build_slot".into(), outcome));
    }
    if let Some(outcome) = crate::commands::cleanup::cleanup_runner_drivers(
        ctx.runner,
        &mut ctx.record,
        &ctx.runs_root,
    ) {
        outcomes.push(("runner_driver".to_string(), outcome));
    }
    if let Some(outcome) =
        crate::commands::cleanup::cleanup_runner_host(ctx.runner, &mut ctx.record, &ctx.runs_root, !hold)
    {
        outcomes.push(("runner_host".to_string(), outcome));
    }
    // A live recorder still addresses the device, so it gates the lease like the hosts do.
    if ctx.record.resources.recorder.is_some() {
        let outcome = record::stop(ctx.runner, &mut ctx.record, &ctx.runs_root);
        outcomes.push(("recorder".to_string(), outcome));
    }
    let producers_gone = crate::commands::cleanup::producers_quiescent(&outcomes);
    if let Some(outcome) = crate::commands::cleanup::remove_iphone_runner_log(
        ctx.runner,
        &mut ctx.record,
        producers_gone,
        node,
        runtime_dir,
    ) {
        outcomes.push(("iphone_runner_log".to_string(), outcome));
    }
    if let Some(outcome) = crate::commands::cleanup::retire_iphone_runner(
        ctx.runner,
        &mut ctx.record,
        producers_gone,
    ) {
        outcomes.push(("iphone_runner".to_string(), outcome));
    }
    prepare::release_build_lock(ctx);
    if ctx.record.resources.ios_simulator.is_some() {
        // check and pr borrow the simulator; its log store goes only after --shutdown-device-on-exit's stop.
        let (outcome, log) = if hold {
            let outcome = match ctx.record.resources.borrowed_ios_stop() {
                crate::runrecord::BorrowedIosStop::Pending => held.clone(),
                _ => Outcome::Kept,
            };
            (
                outcome,
                Some(crate::commands::cleanup::recorded_log_outcome(
                    &ctx.record.resources,
                )),
            )
        } else {
            crate::commands::cleanup::cleanup_borrowed_ios(
                ctx.runner,
                &mut ctx.record,
                &ctx.runs_root,
                &outcomes,
                false,
                Some((node, runtime_dir)),
            )
        };
        outcomes.push(("simulator".to_string(), outcome));
        if let Some(log) = log {
            outcomes.push(("simulator_log".to_string(), log));
        }
    }
    // Released while the lease is still this run's; an unclean leg below retains it.
    outcomes.extend(crate::commands::cleanup::release_borrowed_android(
        ctx.runner,
        &ctx.record,
    ));
    let keep_runner = keep_runner && !hold && !retain_device_lease && ctx.runner.cancellation().is_none();
    outcomes.extend(crate::commands::cleanup::release_runner_packages(
        ctx.runner,
        &mut ctx.record,
        &ctx.runs_root,
        &outcomes,
        keep_runner,
    ));
    // A held or retained lease keeps the phone's claim with it; `qaren cleanup` releases both.
    if !hold && !retain_device_lease {
        crate::commands::cleanup::release_borrowed_phone_claim(
            &mut ctx.record,
            &ctx.runs_root,
            &mut outcomes,
        );
    }
    if let Some(lease) = ctx.record.resources.lease.clone() {
        let unclean = unclean_legs(&outcomes);
        let outcome = if retain_device_lease {
            Outcome::Unresolved("restart shutdown is unresolved; device lease retained".into())
        } else if hold {
            held.clone()
        } else if ctx.record.resources.can_release_build_ownership()
            && ctx.record.resources.can_release_borrowed_ios_stop()
            && unclean.is_empty()
        {
            let outcome = release_lease_outcome(lease::release(&lease));
            if outcome.clean() {
                ctx.record.resources.lease = None;
            }
            outcome
        } else {
            retained_lease_outcome(&unclean, &ctx.record.run_id)
        };
        outcomes.push(("device_lease".to_string(), outcome));
    }
    if let Some(mut cache) = ctx
        .record
        .resources
        .deps_cache
        .clone()
        .filter(|r| r.reader || r.staging)
    {
        let outcome = match crate::deps_cache::cleanup_run(
            ctx.runner,
            &ctx.runs_root,
            &ctx.record.run_id,
            ctx.record.prepare.as_ref(),
            &mut cache,
        ) {
            Ok(()) => {
                ctx.record.resources.deps_cache = Some(cache);
                Outcome::Removed
            }
            Err(reason) => Outcome::Unresolved(reason),
        };
        outcomes.push(("deps_cache".into(), outcome));
    }
    if let Some(wt) = ctx.record.resources.pr_worktree.clone() {
        let outcome = if !crate::commands::cleanup::producers_quiescent(&outcomes) {
            Outcome::Unresolved("producer cleanup is unproven; PR worktree retained".into())
        } else if !ctx.record.resources.can_release_borrowed_ios_stop() {
            Outcome::Unresolved("simulator stop is incomplete; PR worktree retained".into())
        } else {
            worktree::remove(ctx.runner, &wt.repo_root, &wt.path)
        };
        if outcome.clean() {
            ctx.record.resources.pr_worktree = None;
        }
        outcomes.push(("pr_worktree".to_string(), outcome));
    }
    let all_clean = outcomes.iter().all(|(_, o)| o.clean());
    let state = if all_clean {
        StageState::Passed
    } else {
        StageState::Failed
    };
    events::stage("cleanup", state, None, None);
    let producers_gone = crate::commands::cleanup::producers_quiescent(&outcomes);
    if hold {
        let resources = &ctx.record.resources;
        let retained = [
            ("metro", resources.metro.is_some()),
            ("simulator", resources.ios_simulator.is_some()),
            ("device_lease", resources.lease.is_some()),
        ];
        ctx.record.held = Some(crate::runrecord::Held {
            since: timefmt::iso8601_utc(ctx.runner.now_epoch_ms()),
            reason: HOLD_REASON.to_string(),
            retained: retained
                .into_iter()
                .filter(|(_, kept)| *kept)
                .map(|(name, _)| name.to_string())
                .collect(),
        });
    }
    let _ = ctx.save();
    (
        outcomes.into_iter().map(|(n, o)| (n, o.render())).collect(),
        all_clean,
        producers_gone,
    )
}

fn read_plan(plan_file: &Path) -> Result<String, Failure> {
    std::fs::read_to_string(plan_file).map_err(|e| {
        Failure::new(
            "preflight",
            FailureCode::PlanUnparseable,
            format!("cannot read {}: {e}", plan_file.display()),
            "pass a readable plan file",
        )
    })
}

pub(crate) fn preflight_node(runner: &mut dyn Runner, node: &Path) -> Result<String, Failure> {
    let output = runner.run(&CmdSpec::new(
        "node-version",
        &node.to_string_lossy(),
        &["--version"],
        10,
    ));
    if !output.ok() {
        return Err(Failure::new(
            "preflight",
            FailureCode::PrereqMissing,
            format!(
                "node at {} did not run: {}",
                node.display(),
                output.summary()
            ),
            "install node >= 24 or set nodePath in .qaren/config.yaml",
        ));
    }
    let major = output
        .stdout
        .trim()
        .trim_start_matches('v')
        .split('.')
        .next()
        .and_then(|m| m.parse::<u64>().ok());
    match major {
        Some(major) if major >= 24 => Ok(output.stdout.trim().to_string()),
        _ => Err(Failure::new(
            "preflight",
            FailureCode::NodeUnsupported,
            format!(
                "node at {} reports {:?}; qaren needs node >= 24",
                node.display(),
                output.stdout.trim()
            ),
            "point nodePath in .qaren/config.yaml at a node >= 24",
        )),
    }
}

// Run storage sits on the home volume with Xcode's DerivedData; the app's Pods sit under the project.
fn preflight_disk(
    runner: &mut dyn Runner,
    runs_root: &Path,
    project_root: &Path,
) -> Result<(), Failure> {
    let (kb, path) = tightest_volume(runner, &[runs_root, project_root])?;
    if kb < MIN_FREE_DISK_KB {
        return Err(Failure::new(
            "preflight",
            FailureCode::DiskBudgetExceeded,
            format!(
                "only {} MiB free under {}; a run needs at least {} MiB",
                kb / 1024,
                path.display(),
                MIN_FREE_DISK_KB / 1024
            ),
            "free disk space, then re-run",
        ));
    }
    Ok(())
}

pub(crate) const FREE_DISK_FIX: &str = "free space you own on that volume, such as old Xcode DerivedData under ~/Library/Developer/Xcode/DerivedData or `pnpm store prune`, then re-run";

pub(crate) fn clean_ios_build_shortfall(kb: u64, path: &Path) -> Option<String> {
    (kb < CLEAN_IOS_BUILD_FREE_KB).then(|| {
        format!(
            "{:.1} GiB free on the volume holding {}; a clean iOS build needs about {} GiB",
            kb as f64 / (1024.0 * 1024.0),
            path.display(),
            CLEAN_IOS_BUILD_FREE_KB / (1024 * 1024)
        )
    })
}

// The least free volume among `paths` from one `df -Pk`: (available KiB, its path).
pub(crate) fn tightest_volume<'a>(
    runner: &mut dyn Runner,
    paths: &[&'a Path],
) -> Result<(u64, &'a Path), Failure> {
    let shown = paths
        .iter()
        .map(|path| path.display().to_string())
        .collect::<Vec<_>>()
        .join(", ");
    let mut args = vec!["-Pk".to_string()];
    args.extend(paths.iter().map(|path| path.to_string_lossy().into_owned()));
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    let output = runner.run(&CmdSpec::new("df", "df", &args, 10));
    if !output.ok() {
        return Err(Failure::new(
            "preflight",
            FailureCode::PrereqMissing,
            format!(
                "df could not report free space under {shown}: {}",
                output.summary()
            ),
            "make df available on PATH and the run directory readable, then re-run",
        ));
    }
    output
        .stdout
        .lines()
        .skip(1)
        .zip(paths)
        .map(|(line, path)| {
            let kb = line.split_whitespace().nth(3)?.parse::<u64>().ok()?;
            Some((kb, *path))
        })
        .collect::<Option<Vec<_>>>()
        .and_then(|volumes| volumes.into_iter().min_by_key(|(kb, _)| *kb))
        .ok_or_else(|| {
            Failure::new(
                "preflight",
                FailureCode::PrereqMissing,
                format!("df -Pk output for {shown} had no readable available-space column"),
                "check that df prints the POSIX table for the run directory, then re-run",
            )
        })
}

#[cfg(test)]
mod device_tests {
    use super::*;
    use crate::exec::{CmdOutput, MockRunner};

    #[test]
    fn borrowed_ios_selection_recovers_after_an_unusable_inventory() {
        let udid = "1DC408C4-51DA-4C4F-ACA1-39881C916FDD";
        let ready = serde_json::json!({"devices": {"com.apple.CoreSimulator.SimRuntime.iOS-26-5": [
            {"udid":udid,"name":"selected","state":"Booted","isAvailable":true,"deviceTypeIdentifier":"com.apple.CoreSimulator.SimDeviceType.iPhone-17"}
        ]}}).to_string();
        for strict in [false, true] {
            for first in [
                CmdOutput {
                    timed_out: true,
                    ..Default::default()
                },
                CmdOutput::success(r#"{"devices":{"runtime":null}}"#),
            ] {
                let mut runner = MockRunner::new();
                runner.expect_run("simctl list devices -j", first);
                runner.expect_run("simctl list devices -j", CmdOutput::success(&ready));
                let device = resolve_device(
                    &mut runner,
                    Platform::Ios,
                    Some(udid),
                    strict,
                    false,
                    None,
                    40,
                    &mut None,
                )
                .unwrap();
                assert_eq!(device.id, udid);
                assert!(!device.needs_boot);
                assert_eq!(runner.calls.len(), 2);
                assert!(runner.calls.iter().all(|spec| spec.timeout_seconds == 10));
                assert_eq!(runner.remaining(), 0);
            }
        }
    }
}

fn resolve_device(
    runner: &mut dyn Runner,
    platform: Platform,
    device: Option<&str>,
    select_from_inventory: bool,
    shutdown_device_on_exit: bool,
    android_home: Option<&str>,
    device_boot_seconds: u64,
    adb_server_started: &mut Option<u16>,
) -> Result<Device, Failure> {
    match platform {
        Platform::Android => borrow_android(runner, device, android_home, adb_server_started),
        Platform::Ios => {
            let strict_inventory = select_from_inventory || shutdown_device_on_exit;
            let deadline = runner
                .monotonic_ms()
                .saturating_add(device_boot_seconds.saturating_mul(1000));
            let inventory = ios::read_inventory(
                runner,
                ios::InventoryRead::device(deadline, &mut |runner| {
                    ensure_running(runner, "device")
                }),
            )
            .map_err(|unavailable| {
                unavailable.into_failure("device", FailureCode::SimulatorInventoryUnavailable)
            })?;
            let observed_ms = runner.now_epoch_ms();
            let borrow = |sim: &ios::Simulator| Device {
                id: sim.udid.clone(),
                name: sim.name.clone(),
                ios: Some(IosTarget::Simulator {
                    device_type: sim.device_type.clone(),
                    runtime: sim.runtime.clone(),
                }),
                android: None,
                needs_boot: sim.state == ios::SimState::Shutdown,
                booted_at_ms: (sim.state == ios::SimState::Booted).then_some(observed_ms),
                lock_note: None,
            };
            if strict_inventory {
                return device
                    .and_then(|udid| ios::parse_selected_sim_value(&inventory.value, udid))
                    .filter(|sim| select_from_inventory || sim.state == ios::SimState::Booted)
                    .map(|sim| borrow(&sim))
                    .ok_or_else(|| Failure::new(
                        "device",
                        FailureCode::DeviceUnavailable,
                        "selected UUID is not one available iOS simulator in the required power state with complete metadata",
                        "check the exact --device UUID and simulator inventory, then re-run",
                    ));
            }
            let Some(sims) = ios::parse_booted_sims(&inventory.value) else {
                return Err(Failure::new(
                    "device",
                    FailureCode::DeviceUnavailable,
                    "simctl list output was unparseable".to_string(),
                    "check Xcode and CoreSimulator, then re-run",
                ));
            };
            if let Some(udid) = device {
                let matching: Vec<_> = sims.iter().filter(|sim| sim.udid == udid).collect();
                return match matching.as_slice() {
                    [sim] => Ok(borrow(sim)),
                    _ => Err(Failure::new(
                        "device",
                        FailureCode::DeviceUnavailable,
                        format!(
                            "{udid} is not a booted iOS simulator ({} booted)",
                            sims.len()
                        ),
                        "boot the simulator named by --device, then re-run",
                    )),
                };
            }
            match sims.as_slice() {
                [sim] => Ok(borrow(sim)),
                [] => Err(Failure::new(
                    "device",
                    FailureCode::DeviceUnavailable,
                    "no booted iOS simulator".to_string(),
                    "boot the simulator to walk on, then re-run",
                )),
                many => Err(Failure::new(
                    "device",
                    FailureCode::DeviceUnavailable,
                    format!(
                        "{} booted iOS simulators; qaren check borrows exactly one",
                        many.len()
                    ),
                    "shut down the simulators you are not testing on, then re-run",
                )),
            }
        }
    }
}

pub(crate) fn device_refusal((subreason, detail, next): android::DeviceProblem) -> Failure {
    let mut failure = Failure::new("device", FailureCode::DeviceUnavailable, detail, next);
    failure.subreason = Some(subreason.to_string());
    failure
}

pub(crate) fn adb_server_note(port: u16) -> (String, String) {
    (
        "adb_server".to_string(),
        format!(
            "started the adb server on port {port} because none was running; it is left running"
        ),
    )
}

// Borrowing never stops or restarts a server; it starts one, once, only when none answers.
pub(crate) fn borrow_android(
    runner: &mut dyn Runner,
    device: Option<&str>,
    android_home: Option<&str>,
    adb_server_started: &mut Option<u16>,
) -> Result<Device, Failure> {
    if let Some(wanted) = device.filter(|d| is_wireless_serial(d)) {
        return Err(device_refusal(android::wireless_not_supported(wanted)));
    }
    let unavailable = |detail: String, next: &str| {
        Failure::new("device", FailureCode::DeviceUnavailable, detail, next)
    };
    // A named phone gets "device" wording; emulator runs keep theirs.
    let named_phone = device.is_some_and(is_usb_serial);
    let adb = android_home
        .map(android::adb_path)
        .filter(|adb| adb.is_file())
        .ok_or_else(|| {
            Failure::new(
                "device",
                FailureCode::PrereqMissing,
                "ANDROID_HOME is unset or has no platform-tools/adb",
                if named_phone {
                    "export ANDROID_HOME to the Android SDK whose adb your device is attached through, then re-run"
                } else {
                    "export ANDROID_HOME to the Android SDK your emulator runs from, then re-run"
                },
            )
        })?;
    let port = android::borrowed_server_port(
        runner.env_var("ADB_SERVER_SOCKET").as_deref(),
        runner.env_var("ANDROID_ADB_SERVER_PORT").as_deref(),
    )
    .map_err(|detail| {
        unavailable(
            detail,
            if named_phone {
                "point ADB_SERVER_SOCKET at the local adb server your device is attached to, then re-run"
            } else {
                "point ADB_SERVER_SOCKET at the local adb server your emulator uses, then re-run"
            },
        )
    })?;
    // Read before the probe, so nothing slow sits between a refused probe and the start.
    // A client of another version would kill the borrowed server and start its own.
    let client = runner.run(&android::client_version_spec(&adb));
    let Some(client) = client
        .ok()
        .then(|| android::parse_client_version(&client.stdout))
        .flatten()
    else {
        return Err(Failure::new(
            "device",
            FailureCode::PrereqMissing,
            format!("cannot read the version of {}", adb.display()),
            "check the platform-tools under ANDROID_HOME, then re-run",
        ));
    };
    let server = match runner.adb_server_version(port) {
        Ok(server) => server,
        // Only a refused connect proves nothing listens; a server that answers is never started over.
        Err(_) if runner.adb_server_absent(port) => {
            // shortcut: a server of another version that starts listening in the few milliseconds between the refused probe and adb's own connect would be restarted by adb itself; launch the server directly (adb -L tcp:<port> server) if that ever happens.
            let started = runner.run(&android::start_server_spec(&adb, port));
            match runner.adb_server_version(port) {
                Ok(server) => {
                    *adb_server_started = Some(port);
                    server
                }
                Err(probe) => {
                    let command = if started.ok() {
                        "it exited 0".to_string()
                    } else {
                        started.summary()
                    };
                    return Err(device_refusal(android::server_not_started(
                        &adb, port, &command, &probe,
                    )));
                }
            }
        }
        Err(_) if named_phone => {
            return Err(unavailable(
                format!("no adb server answers on port {port}, and the probe could not tell whether one is starting"),
                "check the adb server on that port, then re-run",
            ))
        }
        Err(_) => {
            return Err(unavailable(
                format!("no adb server is running on port {port}; start your emulator first"),
                "boot the emulator (which starts its adb server), then re-run",
            ))
        }
    };
    if client != server {
        return Err(unavailable(
            format!(
                "adb at {} is version {client}, the running server is {server}; running it would restart the server",
                android_home.unwrap_or_default()
            ),
            "use the same platform-tools as the running adb server, then re-run",
        ));
    }
    let mut rereads = 0;
    let (serial, physical) = loop {
        let listed = runner.run(&android::devices_spec(&adb, port));
        if !listed.ok() {
            return Err(unavailable(
                format!("adb devices failed: {}", listed.summary()),
                "check the adb server, then re-run",
            ));
        }
        let attached = android::parse_devices(&listed.stdout);
        let settled = rereads == 5;
        // A server this run just started may not list a ready device yet: "no booted emulator" waits too.
        let starting = adb_server_started.is_some()
            && device.is_none()
            && !attached.iter().any(|(_, state)| state == "device");
        match select_android(runner, &adb, port, device, &attached, settled) {
            // A phone still connecting lists as offline, or not at all, for a moment.
            Err(f)
                if !settled
                    && (matches!(
                        f.subreason.as_deref(),
                        Some("device-offline" | "device-not-attached")
                    ) || (starting && f.subreason.is_none())) =>
            {
                rereads += 1;
                runner.sleep(std::time::Duration::from_secs(2));
            }
            Err(mut f)
                if settled
                    && matches!(
                        f.subreason.as_deref(),
                        Some(
                            "device-offline"
                                | "device-not-attached"
                                | "device-held-by-other-server"
                        )
                    ) =>
            {
                f.detail = OutputText::from_output(&format!(
                    "{} (QaReN re-read the device list {rereads} times, 2 s apart)",
                    f.detail
                ));
                return Err(f);
            }
            other => break other?,
        }
    };
    let kind = if physical { "device" } else { "emulator" };
    let mut read = |spec: CmdSpec, what: &str| {
        let output = runner.run(&spec);
        if output.ok() {
            Ok(output.stdout.trim().to_string())
        } else {
            Err(unavailable(
                format!("cannot read {what} of {serial}: {}", output.summary()),
                &format!("check that the {kind} is responsive, then re-run"),
            ))
        }
    };
    let malformed = |what: &str| {
        unavailable(
            format!("{serial} reported an unreadable {what}"),
            if physical {
                "check the device's Android build, then re-run"
            } else {
                "check the emulator image, then re-run"
            },
        )
    };
    let api_level = read(
        android::getprop_spec(&adb, port, &serial, "ro.build.version.sdk"),
        "ro.build.version.sdk",
    )?
    .parse::<u32>()
    .map_err(|_| malformed("ro.build.version.sdk"))?;
    let abi = read(
        android::getprop_spec(&adb, port, &serial, "ro.product.cpu.abi"),
        "ro.product.cpu.abi",
    )?;
    if abi.is_empty()
        || !abi
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'_' | b'-'))
    {
        return Err(malformed("ro.product.cpu.abi"));
    }
    // A phone has no `emu` console: its record name is the sanitized model.
    let name = if physical {
        let model = android::sanitize_model(&read(
            android::getprop_spec(&adb, port, &serial, "ro.product.model"),
            "ro.product.model",
        )?);
        if model.is_empty() {
            return Err(malformed("ro.product.model"));
        }
        model
    } else {
        android::parse_avd_name(&read(
            android::avd_name_spec(&adb, port, &serial),
            "the AVD name",
        )?)
        .ok_or_else(|| malformed("AVD name"))?
    };
    // Read only, before the lease: a showing secure lock cannot be recovered, so stop before any build.
    let refuses = android::LockState::secure_lock_showing;
    let (lock, answered_after) =
        settled_lock_state(runner, &adb, port, &serial, "device", refuses)?;
    if refuses(&lock) {
        return Err(device_refusal(android::device_locked(
            &serial,
            &lock,
            "a secure lock is never dismissed by QaReN, so nothing was sent and nothing was built",
        )));
    }
    Ok(Device {
        id: serial.clone(),
        name,
        ios: None,
        android: Some(BorrowedAndroid {
            serial,
            server_port: port,
            api_level,
            abi,
            physical,
        }),
        needs_boot: false,
        booted_at_ms: None,
        lock_note: match answered_after {
            // A key of its own: the lock read before the install writes device_lock again.
            Some(seconds) => Some(("lock_service".into(), format!("answered after {seconds} s"))),
            None => lock.unknown().then(|| {
                let note = format!("unknown at selection ({}); proceeding", lock.describe());
                ("device_lock".into(), note)
            }),
        },
    })
}

// The slowest measured emulator connected the service 71 s after sys.boot_completed read 1.
const LOCK_SERVICE_WAIT_MS: u64 = 180_000;
const LOCK_SERVICE_POLL_MS: u64 = 2_000;
// Android corrects the values it assumed one at a time after the service answers: emulators without a lock
// still read secure=true 5 s later on Android 16, and showing=true 3 s later on Android 17.
const LOCK_REFUSAL_SETTLE_MS: u64 = 10_000;

// The lock state once Android's lock-screen service has answered and, where `refuses` holds, once it has held
// long enough to be believed; and the seconds that took when the first read did not settle it. A system UI
// that restarts disconnects the service again, so a later read can wait too.
pub(crate) fn settled_lock_state(
    runner: &mut dyn Runner,
    adb: &Path,
    port: u16,
    serial: &str,
    phase: &str,
    refuses: fn(&android::LockState) -> bool,
) -> Result<(android::LockState, Option<u64>), Failure> {
    let started = runner.monotonic_ms();
    let mut lock = android::read_lock_state(runner, adb, port, serial);
    if lock.answered != Some(false) && !refuses(&lock) {
        return Ok((lock, None));
    }
    let progress = "android-lock-service";
    crate::progress::started(progress, true);
    // Whether this device's output can tell: then a read that says nothing has failed, and settles nothing.
    let mut tells = lock.answered.is_some();
    let mut refusing_since = None;
    let settled = loop {
        if let Err(cancelled) = ensure_running(runner, phase) {
            break Err(cancelled);
        }
        let waited = runner.monotonic_ms().saturating_sub(started);
        if lock.answered != Some(false) && refuses(&lock) {
            if waited - *refusing_since.get_or_insert(waited) >= LOCK_REFUSAL_SETTLE_MS {
                break Ok((lock, Some(waited / 1000)));
            }
        } else if lock.answered == Some(true) || !tells {
            break Ok((lock, Some(waited / 1000)));
        } else {
            refusing_since = None;
            if waited >= LOCK_SERVICE_WAIT_MS {
                break Err(device_refusal(android::lock_service_not_ready(serial, waited / 1000)));
            }
        }
        runner.sleep(std::time::Duration::from_millis(LOCK_SERVICE_POLL_MS));
        lock = android::read_lock_state(runner, adb, port, serial);
        tells |= lock.answered.is_some();
    };
    crate::progress::finished(progress, settled.is_ok());
    settled
}

// A phone's one cause on the run's port (None when it is `device` there). An offline or absent phone
// is re-read first: only once `settled`, and at once for any other state, may 5037 having it decide.
fn phone_cause(
    runner: &dyn Runner,
    port: u16,
    attached: &[(String, String)],
    serial: &str,
    state: Option<&str>,
    settled: bool,
) -> Option<android::DeviceProblem> {
    let linux = cfg!(target_os = "linux");
    let own = android::device_cause(serial, state, port, &[], linux)?;
    if !settled && matches!(own.0, "device-offline" | "device-not-attached") {
        return Some(own);
    }
    let held = android::held_on_default_server(runner, port, attached);
    android::device_cause(serial, state, port, &held, linux)
}

// An eligible emulator (state `device`) wins as before phones were borrowed; a phone is taken
// when --device names it, or when no emulator is eligible and it is the only ready phone.
fn select_android(
    runner: &mut dyn Runner,
    adb: &Path,
    port: u16,
    device: Option<&str>,
    attached: &[(String, String)],
    settled: bool,
) -> Result<(String, bool), Failure> {
    let unavailable = |detail: String, next: &str| {
        Failure::new("device", FailureCode::DeviceUnavailable, detail, next)
    };
    let emulators: Vec<&str> = attached
        .iter()
        .filter(|(serial, state)| state == "device" && is_emulator_serial(serial))
        .map(|(serial, _)| serial.as_str())
        .collect();
    let physical: Vec<&(String, String)> = attached
        .iter()
        .filter(|(serial, _)| android::is_physical_serial(serial))
        .collect();
    let wireless = android::wireless_note(attached);
    let also = if physical.is_empty() {
        wireless.clone()
    } else {
        format!(
            "; {} physical device(s) also attached; pass --device <serial> to use one{wireless}",
            physical.len()
        )
    };
    let boot_completed = |runner: &mut dyn Runner, serial: &str, kind: &str| {
        let output = runner.run(&android::getprop_spec(
            adb,
            port,
            serial,
            "sys.boot_completed",
        ));
        if output.ok() {
            Ok(output.stdout.trim() == "1")
        } else {
            Err(unavailable(
                format!(
                    "cannot read sys.boot_completed of {serial}: {}",
                    output.summary()
                ),
                &format!("check that the {kind} is responsive, then re-run"),
            ))
        }
    };
    let not_booted = |serials: &[&str], kind: &str| {
        unavailable(
            format!(
                "{} has not finished booting (sys.boot_completed is not 1)",
                serials.join(", ")
            ),
            &format!("wait for the {kind} to finish booting, then re-run"),
        )
    };
    match device {
        Some(wanted) if is_usb_serial(wanted) => {
            let state = attached
                .iter()
                .find(|(serial, _)| serial == wanted)
                .map(|(_, state)| state.as_str());
            if let Some(problem) = phone_cause(runner, port, attached, wanted, state, settled) {
                return Err(device_refusal(problem));
            }
            if !boot_completed(runner, wanted, "device")? {
                return Err(not_booted(&[wanted], "device"));
            }
            Ok((wanted.to_string(), true))
        }
        Some(wanted) => {
            let serial = emulators
                .iter()
                .find(|serial| **serial == wanted)
                .copied()
                .ok_or_else(|| {
                    unavailable(
                        format!(
                            "{wanted} is not a booted emulator on the adb server at port {port} ({} booted{also})",
                            emulators.len()
                        ),
                        "boot the emulator named by --device, then re-run",
                    )
                })?;
            if !boot_completed(runner, serial, "emulator")? {
                return Err(not_booted(&[serial], "emulator"));
            }
            Ok((serial.to_string(), false))
        }
        None if !emulators.is_empty() => {
            let mut ready = Vec::new();
            for serial in &emulators {
                if boot_completed(runner, serial, "emulator")? {
                    ready.push(*serial);
                }
            }
            match ready.as_slice() {
                [one] => Ok((one.to_string(), false)),
                [] => Err(not_booted(&emulators, "emulator")),
                many => Err(unavailable(
                    format!(
                        "{} booted emulators; qaren check borrows exactly one{also}",
                        many.len()
                    ),
                    "pass --device emulator-NNNN, or shut down the emulators you are not testing on",
                )),
            }
        }
        None => {
            // No eligible emulator: the physical rows decide, in listed order. An unreadable serial is
            // reported through its state and never selected or addressed.
            let mut ready = Vec::new();
            // The first row that is not ready and has a cause: a state here, or `device` still booting.
            let mut first = None;
            for (serial, state) in &physical {
                let usable = state == "device" && is_usb_serial(serial);
                if usable && boot_completed(runner, serial, "device")? {
                    ready.push(serial.as_str());
                } else if first.is_none() && (usable || state != "device") {
                    first = Some((serial.as_str(), state.as_str()));
                }
            }
            match ready.as_slice() {
                [one] => Ok((one.to_string(), true)),
                // Nothing ready: only now may the server on 5037 decide a cause.
                [] => Err(match first {
                    Some((serial, "device")) => not_booted(&[serial], "device"),
                    Some((serial, state)) => device_refusal(
                        phone_cause(runner, port, attached, serial, Some(state), settled)
                            .expect("a row not `device` here has a cause"),
                    ),
                    None => match android::held_on_default_server(runner, port, attached).first() {
                        Some(held) => device_refusal(android::held_by_other_server(
                            held,
                            port,
                            android::DEFAULT_ADB_PORT,
                        )),
                        None => unavailable(
                            format!("no booted emulator{also}"),
                            if wireless.is_empty() {
                                "boot the emulator to walk on, then re-run"
                            } else {
                                "attach the phone with a USB cable, or boot an emulator, then re-run"
                            },
                        ),
                    },
                }),
                many => Err(device_refusal(android::several_devices(many))),
            }
        }
    }
}

// The pull request's package files are read at the project path the caller named. A folder on that path the head commits
// as a link could lead to another app, whose files would then be compared with themselves, so only real folders are
// followed; this reads the disk alone, so a pnpm app's pull request runs no extra command.
fn refuse_linked_project_path(worktree: &Path, project_rel: &str) -> Result<(), Failure> {
    let mut path = worktree.to_path_buf();
    for part in Path::new(project_rel).components() {
        let std::path::Component::Normal(name) = part else {
            continue;
        };
        path.push(name);
        let real_folder = std::fs::symlink_metadata(&path).is_ok_and(|meta| meta.is_dir());
        if !real_folder {
            return Err(Failure::new(
                "pr",
                FailureCode::CandidateUnavailable,
                format!(
                    "{} in the pull request worktree is not a folder the head commits, such as a link to another folder",
                    path.strip_prefix(worktree).unwrap_or(&path).display()
                ),
                "check the pull request's app path: every folder on it must be a real folder in the head commit",
            ));
        }
    }
    Ok(())
}

fn locate_worktree(
    runner: &mut dyn Runner,
    project_root: &Path,
) -> Result<(PathBuf, String), Failure> {
    let output = runner.run(&CmdSpec::new(
        "git-toplevel",
        "git",
        &[
            "-C",
            &project_root.to_string_lossy(),
            "rev-parse",
            "--show-toplevel",
            "--absolute-git-dir",
        ],
        20,
    ));
    let no_checkout = |detail: String| {
        Failure::new(
            "validate",
            FailureCode::CandidateGitUnavailable,
            detail,
            "run qaren check from inside a git checkout of the app; if Git names a bare repository, move the app out of it",
        )
    };
    if !output.ok() {
        return Err(no_checkout(format!(
            "git rev-parse --show-toplevel failed: {}",
            output.summary()
        )));
    }
    // Split on the line feed only: a path can end in a carriage return. U+FFFD stands for bytes that could not be read.
    let answer = output.stdout.strip_suffix('\n').unwrap_or(&output.stdout);
    let mut lines = answer.split('\n');
    let repo_root = PathBuf::from(lines.next().unwrap_or_default());
    let git_dir = lines.next();
    if lines.next().is_some()
        || answer.contains('\u{fffd}')
        || git_dir.is_some_and(|dir| crate::worktree::within_git_folder(project_root, Path::new(dir)))
    {
        return Err(no_checkout(
            "Git did not answer with a checkout for the app folder".into(),
        ));
    }
    let invalid = |detail: String| {
        Failure::new(
            "validate",
            FailureCode::CandidatePathInvalid,
            detail,
            "run qaren check from the app root inside its git checkout",
        )
    };
    let canonical_repo = repo_root
        .canonicalize()
        .map_err(|e| invalid(format!("cannot resolve {}: {e}", repo_root.display())))?;
    let canonical_project = project_root
        .canonicalize()
        .map_err(|e| invalid(format!("cannot resolve {}: {e}", project_root.display())))?;
    let rel = canonical_project
        .strip_prefix(&canonical_repo)
        .map(|p| p.to_string_lossy().into_owned())
        .map_err(|_| {
            invalid(format!(
                "{} is not inside its git toplevel {}",
                canonical_project.display(),
                canonical_repo.display()
            ))
        })?;
    Ok((
        canonical_repo,
        if rel.is_empty() { ".".to_string() } else { rel },
    ))
}

#[cfg(test)]
mod locate_worktree_tests {
    use super::*;

    // Intent: QaReN reads an app's Git state only from a checkout.
    #[test]
    fn locate_worktree_refuses_an_answer_that_is_not_a_checkout_of_the_app() {
        let scratch = crate::test_tmp::TestDir::new("qaren-locate-worktree");
        let root = scratch.canonicalize().unwrap();
        let app = root.join("app");
        std::fs::create_dir(&app).unwrap();
        let (above, asked) = (root.display(), app.display());
        for answer in [format!("{above}\n{asked}\n"), format!("{asked}/..\nx\n{asked}\n")] {
            let mut runner = crate::exec::MockRunner::new();
            runner.expect_run("--show-toplevel", crate::exec::CmdOutput::success(&answer));
            let failure = locate_worktree(&mut runner, &app).unwrap_err();
            assert_eq!(failure.code, FailureCode::CandidateGitUnavailable, "{answer:?}");
        }
    }
}

fn build_scenario(
    config: &CheckConfig,
    platform: Platform,
    device: &Device,
    repo_root: &Path,
    project_rel: &str,
) -> Scenario {
    Scenario {
        schema: SCENARIO_SCHEMA.to_string(),
        name: "check".to_string(),
        platform,
        candidate: CandidateSpec {
            project_root: project_rel.to_string(),
            app_id: config.app_id.clone(),
            revision: "HEAD".to_string(),
            worktree: Some(repo_root.to_string_lossy().into_owned()),
            dev_client_scheme: config.dev_client_scheme.clone(),
        },
        metro: Some(MetroSpec {
            port: config.metro_port,
        }),
        ios: device.ios.as_ref().map(|target| match target {
            IosTarget::Simulator {
                device_type,
                runtime,
            } => IosSpec {
                device_type: device_type.clone(),
                runtime: runtime.clone(),
                max_devices: None,
                physical: false,
            },
            IosTarget::Physical(_) => IosSpec {
                device_type: String::new(),
                runtime: String::new(),
                max_devices: None,
                physical: true,
            },
        }),
        android: None,
        android_usb: None,
        android_emulator: device
            .android
            .as_ref()
            .filter(|borrowed| !borrowed.physical)
            .map(|emulator| AndroidEmulatorSpec {
                serial: emulator.serial.clone(),
                avd: device.name.clone(),
            }),
        android_device: device
            .android
            .as_ref()
            .filter(|borrowed| borrowed.physical)
            .map(|phone| AndroidDeviceSpec {
                serial: phone.serial.clone(),
                model: device.name.clone(),
            }),
        build: BuildSpec {
            ios_workspace: config
                .ios
                .as_ref()
                .filter(|_| platform == Platform::Ios)
                .filter(|_| !matches!(device.ios, Some(IosTarget::Physical(_))))
                .and_then(|ios| ios.build.clone()),
            jobs: config.build.jobs,
            priority: config.build.priority,
            arch: config.build.arch,
            ..BuildSpec::default()
        },
        deps: DepsSpec {
            registry_auth_env: config.registry_auth_env.clone(),
            ..DepsSpec::default()
        },
        deadlines: config.deadlines.clone(),
    }
}

fn start_events(runner: &dyn Runner, req: &RunRequest, run_id: &str, run_dir: &Path) {
    let client = crate::client::detect(runner);
    let flags: Vec<_> = [
        (req.fresh_install, "fresh_install"),
        (req.boot_device, "boot_device"),
        (req.restart_device, "restart_device"),
        (req.shutdown_device_on_exit, "shutdown_device_on_exit"),
        (req.device.is_some(), "device"),
        (req.pr.is_some(), "pr"),
    ]
    .into_iter()
    .filter_map(|(enabled, name)| enabled.then_some(name))
    .collect();
    let mock = req.mock_scenario.clone().map(MockSummary::requested);
    events::run(
        run_id,
        verb(req),
        platform_str(req.platform),
        &client,
        &flags,
        mock.as_ref(),
    );
    events::attach(&run_dir.join("logs").join("events.jsonl"));
    crate::progress::watch_hint(run_id);
}

pub(crate) struct RunDirClaim {
    pub(crate) run_id: String,
    path: PathBuf,
    pub(crate) record_owned: bool,
}

impl Drop for RunDirClaim {
    fn drop(&mut self) {
        if !self.record_owned {
            // Remove only empty directories; preserve any evidence or external changes.
            let _ = std::fs::remove_dir(self.path.join("logs"));
            let _ = std::fs::remove_dir(self.path.join("screenshots"));
            let _ = std::fs::remove_dir(&self.path);
        }
    }
}

// A failed plan step; walk_failure adds the core's target diagnostics.
fn plan_step_failure(ledger: Option<&core::LedgerFailure>) -> Failure {
    let Some(seen) = ledger else {
        return Failure::new(
            "walk",
            FailureCode::PlanStepFailed,
            "line 0: the plan did not pass",
            "read the report, fix the app or the plan, then re-run",
        );
    };
    let mut failure = Failure::new(
        "walk",
        FailureCode::PlanStepFailed,
        format!("line {}: {}", seen.step, seen.seen),
        "read the report, fix the app or the plan, then re-run",
    );
    failure.step = Some(seen.step);
    failure
}

// Forward target diagnostics while preserving the failure code and matching repeats.
fn walk_failure(
    cli: Option<Failure>,
    core: &dyn Fn() -> Failure,
    ledger: Option<&core::LedgerFailure>,
    runs_root: &Path,
    record: &RunRecord,
    mode_note: Option<&str>,
) -> Failure {
    // A CLI-owned cause (deadline, cancellation, candidate drift) supersedes the walk and keeps its own guidance.
    let (mut failure, ledger) = match cli {
        Some(failure) => (failure, None),
        None => (core(), ledger),
    };
    if let Some(seen) = ledger.filter(|seen| {
        seen.screen.is_some() || seen.suggestion.is_some() || seen.subreason.is_some()
    }) {
        failure.step = Some(seen.step);
        failure.subreason = seen.subreason.clone();
        failure.app_alert = seen.app_alert.clone();
        failure.step_cause = seen.cause.filter(|cause| {
            use core::StepCause::*;
            matches!(
                cause,
                KeyboardHide | KeyboardClosedFirst | SavedLogin | SavedLoginKeyboardClosedFirst
            )
        });
        failure.screen = seen.screen.clone();
        // A step to add never brings back a scenario the app lost.
        let mocked = mock_scenario::refusal(&failure.code_str()).is_some();
        if let Some(suggestion) = seen.suggestion.as_ref().filter(|_| !mocked) {
            failure.next_action = suggestion.clone();
            failure.suggestion = Some(suggestion.clone());
        }
        if failure.code == FailureCode::PlanStepFailed
            && failure.subreason.as_deref() == Some("duplicate-id")
        {
            failure = failure.with_recovery(RecoveryReason::DuplicateWaitTarget);
        }
    }
    let previous_press = failure.subreason.as_deref() == Some(PREVIOUS_PLAN_PRESS);
    if previous_press {
        failure.next_action = OutputText::from_output("inspect_last_observed_screen");
        failure = failure.with_recovery(RecoveryReason::PreviousPlanPress);
    }
    // A step that ended uncertain says why in front of its usual next action.
    let uncertain = if failure.code == FailureCode::PlanStepFailed {
        failure
            .subreason
            .as_deref()
            .and_then(|subreason| crate::failure::uncertain_words_for(subreason, failure.step_cause))
    } else {
        None
    };
    if let Some(words) = uncertain {
        failure.next_action =
            OutputText::from_output(&format!("{words}; {}", failure.next_action.as_str()));
    }
    // Before the repeat note, which wraps the next action rather than replacing it.
    if let Some(note) = mode_note.filter(|_| {
        failure.code == FailureCode::PlanStepFailed && !previous_press && uncertain.is_none()
    }) {
        let base = failure.next_action.as_str().trim_end();
        let stop = if base.ends_with(['.', '!', '?']) {
            ""
        } else {
            "."
        };
        let text = OutputText::from_output(&format!("{base}{stop} {note}"));
        failure.next_action = text.clone();
        failure.suggestion = Some(text);
    }
    // Repeat matching stays with target-class failures: an uncertain outcome is no evidence about the plan.
    let repeat = if uncertain.is_some() {
        None
    } else {
        repeat_of(runs_root, record, &failure)
    };
    if let Some(repeat) = repeat {
        // The machine next action stays stable on a repeat; failure.repeat still records it.
        if !previous_press {
            failure.next_action = OutputText::from_output(&repeat_note(&failure, &repeat));
        }
        failure.repeat = Some(repeat);
    }
    failure
}

// The line right after a passed Open link line failed: an app can drop a link that reaches it while it loads,
// and no system reports that. The verdict and its own next action stay.
fn with_link_note(mut failure: Failure, ledger: &core::Ledger) -> Failure {
    let named = failure.subreason.as_deref().is_some_and(|subreason| {
        [
            "duplicate-id",
            "app-alert-in-front",
            "system-dialog-in-front",
            "keyboard-covered",
            "text-cut",
            PREVIOUS_PLAN_PRESS,
        ]
        .contains(&subreason)
            || crate::failure::uncertain_words_for(subreason, failure.step_cause).is_some()
    });
    let missed = matches!(
        failure.code,
        FailureCode::PlanStepFailed | FailureCode::BlockStartMissing
    );
    let Some(seen) = ledger.failure.as_ref().filter(|_| missed && !named) else {
        return failure;
    };
    let before = ledger.steps.iter().rev().find(|row| {
        row.line != 0 && row.line != seen.step && row.origin != Some(core::RowOrigin::Support)
    });
    let Some(line) = before
        .filter(|row| row.outcome == "pass" && row.link.is_some())
        .map(|row| row.line)
    else {
        return failure;
    };
    let base = failure.next_action.as_str().trim_end();
    let stop = if base.ends_with(['.', '!', '?']) {
        ""
    } else {
        "."
    };
    failure.next_action = OutputText::from_output(&format!(
        "{base}{stop} The app may have ignored the link on line {line}. An app can drop a link that arrives while it is still loading. If line {line} ran on a loading screen, put Wait for \"<text or testID of the ready screen>\" before it and re-run. Otherwise check the app's link handling."
    ));
    failure
}

// What the run's own cleanup still has to do, read before finish_receipt consumes the record.
struct Owed {
    held: bool,
    unclean: bool,
    // Teardown gives the build lock no leg of its own, so all_clean does not see a failed release.
    build_lock: bool,
    pr_worktree: bool,
    simulator_stop: bool,
}

impl Owed {
    fn read(record: &RunRecord, all_clean: bool) -> Self {
        let resources = &record.resources;
        Owed {
            held: record.held.is_some(),
            unclean: !all_clean,
            build_lock: resources.build_lock.is_some(),
            pr_worktree: resources.pr_worktree.is_some(),
            simulator_stop: resources.ios_simulator.is_some()
                && !resources.can_release_borrowed_ios_stop(),
        }
    }

    fn any(&self) -> bool {
        self.held || self.unclean || self.build_lock
    }

    // The consequential effects cleanup may have, one sentence each, named only when this run recorded it.
    fn effects(&self) -> String {
        let mut effects = String::new();
        if self.held {
            effects.push_str(" It may end the hold.");
        }
        if self.build_lock {
            effects.push_str(" It may release the build lock that teardown did not release.");
        }
        if self.pr_worktree {
            effects.push_str(" It may remove this run's PR worktree with any files in it.");
        }
        if self.simulator_stop {
            effects.push_str(" It may shut the simulator down and remove its log store, as --shutdown-device-on-exit asked.");
        }
        effects
    }
}

// The run's own cleanup after the review, in complete sentences: the user's OK where ending the hold or shutting
// down a lent simulator needs it, the step (with a runner action's own precondition), what it may do, where its result is.
fn cleanup_step(run_id: &str, owed: &Owed, action: Option<crate::failure::RecoveryAction>) -> String {
    use crate::failure::RecoveryAction::*;
    let (before, after) = match action {
        Some(RepairRecordStorage) => (
            "check that this run's record storage is writable, restore it if needed, then ",
            " once; do not remove its lease manually",
        ),
        Some(RetryCleanupAfterExit) => ("wait until the recorded driver exits, then ", " once"),
        Some(RequestExactSimulatorShutdown) => ("request shutdown of only this run's simulator, then ", ""),
        _ => ("", ""),
    };
    let mut ok = Vec::new();
    if owed.held {
        ok.push("end the hold and the inspection it keeps open");
    }
    if action == Some(RequestExactSimulatorShutdown) {
        ok.push("shut down this lent simulator");
    }
    let condition = if ok.is_empty() {
        String::new()
    } else {
        format!(", and only with the user's OK to {}", ok.join(" and to "))
    };
    format!(
        "After reviewing the evidence{condition}, {before}run qaren cleanup {run_id} --json{after}. It attempts to release this run's recorded resources.{} Check the cleanup receipt for the result.",
        owed.effects()
    )
}

// The one final writer of an uncertain step's next actions and recovery; it runs after every other receipt rule.
fn settle_uncertain(receipt: &mut Receipt, owed: &Owed) {
    use crate::failure::{Recovery, RecoveryAction, RecoveryRung};
    let Some(failure) = receipt
        .failure
        .as_mut()
        .filter(|f| f.code == FailureCode::PlanStepFailed)
    else {
        return;
    };
    let Some(words) = failure
        .subreason
        .as_deref()
        .and_then(|subreason| crate::failure::uncertain_words_for(subreason, failure.step_cause))
    else {
        return;
    };
    let run_id = receipt.run_id.as_str();
    let review = format!(
        "{}{}",
        crate::failure::uncertain_plan_edit(
            failure.subreason.as_deref().unwrap_or_default(),
            failure.step_cause
        ),
        crate::failure::UNCERTAIN_REVIEW
    );
    let stop = crate::failure::UNCERTAIN_STOP;
    let held = receipt
        .held
        .as_ref()
        .map(|held| {
            format!(
                " This run recorded {} for inspection; check qaren status {run_id} for their current status.",
                held.retained.join(", ")
            )
        })
        .unwrap_or_default();
    // A runner recovery keeps its reason, selected rung and action; the owner writes every text and flag of it.
    let runner = receipt
        .recovery
        .as_ref()
        .filter(|r| r.key.as_deref() == Some("ios_runner_cleanup"))
        .map(|r| (r.reason, r.next_rung.zip(Some(r.action))));
    let (next, recovery) = match runner {
        // Retain and report: nothing is to be done to the run.
        Some((reason, None)) => (
            format!("{words}; {}", crate::failure::UNCERTAIN_RETAIN),
            Recovery::uncertain_runner(reason, None, run_id),
        ),
        // A selected runner cleanup comes after the review and counts what it may destroy and whose OK it needs.
        Some((reason, Some((rung, action)))) => {
            let step = cleanup_step(run_id, owed, Some(action));
            let next = format!("{words}; {review}{held} {step} {stop}");
            let lent_shutdown = action == RecoveryAction::RequestExactSimulatorShutdown;
            let selected = RecoveryRung {
                rung,
                applicable: true,
                destroys_state: owed.held || owed.pr_worktree || owed.simulator_stop || lent_shutdown,
                requires_user_ok: owed.held || lent_shutdown,
                instruction: step,
                action: Some(action),
            };
            (next, Recovery::uncertain_runner(reason, Some(selected), run_id))
        }
        None => {
            let cleanup = if owed.any() {
                format!(" {}", cleanup_step(run_id, owed, None))
            } else {
                String::new()
            };
            (
                format!("{words}; {review}{held}{cleanup} {stop}"),
                Recovery::action_uncertain(owed.any().then_some(run_id)),
            )
        }
    };
    receipt.recovery = Some(recovery.clone());
    failure.recovery = Some(Box::new(crate::failure::FailureRecovery::Build(recovery)));
    failure.next_action = OutputText::from_output(&next);
    receipt.next_action = failure.next_action.to_string();
}

const PREVIOUS_PLAN_PRESS: &str = "previous-plan-press";

const INSTALLED_APP_STEP: &str = "This run used --installed-app: QaReN read the native screen only. A target must carry an accessibility identifier (testID) or an exact visible label; a control known only to React is not found, a name shared by a labelled container of unproven role and a control inside it is ambiguous, and an unplanned app screen or login wall is not handled (add those steps to the plan). Quote the control's own testID, or run without --installed-app.";

const NAVIGATION_ONLY_STEP: &str = "This run used navigation-only mode: QaReN typed nothing and answered no prompt. If a prompt or another screen is in front, answer or close it on the device by hand, then re-run.";

const REPEAT_SCAN: usize = 20;

pub(crate) fn cleanup_first(cleanup: &str, failure: &Failure) -> String {
    if failure.suggestion.is_some()
        || failure.repeat.is_some()
        || failure.subreason.as_deref() == Some(PREVIOUS_PLAN_PRESS)
        || matches!(
            failure.code,
            FailureCode::CandidateUnavailable | FailureCode::MetroBindIpv6Only
        )
    {
        format!("{cleanup}; then {}", failure.next_action.as_str())
    } else {
        cleanup.to_string()
    }
}

// A plan's identity ignores QaReN's own broken markers, so flagging a saved plan does not make it a new plan.
fn plan_identity(plan: &str) -> (String, u64) {
    let unmarked = recipes::unmarked(plan);
    let markers = plan
        .lines()
        .count()
        .saturating_sub(unmarked.lines().count());
    (sha256_hex(unmarked.as_bytes()), markers as u64)
}

// Informational: the newest of the last REPEAT_SCAN check runs that failed this plan step the same way on the same recorded revision,
// and the newest same-subject run in that window that passed after the oldest such failure: a re-run can meet that run's screen.
fn repeat_of(runs_root: &Path, record: &RunRecord, failure: &Failure) -> Option<Repeat> {
    failure.subreason.as_ref()?;
    let plan = record.plan_sha256.as_deref()?;
    // shortcut: subtracts every marker line, which flag() prepends; a marker a person moves mid-plan shifts only the lines after it, so a step above it would not match.
    let unmarked_step =
        |step: u64, record: &RunRecord| step.saturating_sub(record.plan_marker_lines.unwrap_or(0));
    let step = unmarked_step(failure.step?, record);
    let mut ids: Vec<String> = std::fs::read_dir(runs_root)
        .ok()?
        .filter_map(|entry| entry.ok()?.file_name().into_string().ok())
        .filter(|id| id.starts_with("check-") && *id != record.run_id)
        .collect();
    ids.sort_unstable_by(|a, b| b.cmp(a));
    let same_subject: Vec<RunRecord> = ids
        .into_iter()
        .take(REPEAT_SCAN)
        .filter_map(|id| RunRecord::load(runs_root, &id).ok())
        .filter(|previous| {
            previous.scenario.platform == record.scenario.platform
                && previous.candidate.app_id == record.candidate.app_id
                && previous.candidate.git_sha == record.candidate.git_sha
                && previous.candidate.worktree_fingerprint == record.candidate.worktree_fingerprint
                && previous.plan_sha256.as_deref() == Some(plan)
                && previous.mock.as_ref().map(|mock| &mock.scenario)
                    == record.mock.as_ref().map(|mock| &mock.scenario)
        })
        .collect();
    let same_failure = |previous: &RunRecord| {
        previous.failure.as_ref().is_some_and(|earlier| {
            earlier.code == failure.code
                && earlier.step.map(|line| unmarked_step(line, previous)) == Some(step)
                && earlier.subreason == failure.subreason
        })
    };
    let same: Vec<&RunRecord> = same_subject.iter().filter(|r| same_failure(r)).collect();
    let newest = same.first()?;
    let oldest = same.last()?;
    let passed_since = same_subject
        .iter()
        .take_while(|previous| previous.run_id != oldest.run_id)
        .find(|previous| {
            previous.failure.is_none()
                && previous
                    .terminal
                    .as_ref()
                    .is_some_and(|terminal| terminal.verdict == "PASS" && !terminal.cancelled)
        })
        .map(|passed| passed.run_id.clone());
    Some(Repeat {
        previous_run_id: newest.run_id.clone(),
        count: same.len() as u64,
        same_recorded_revision: true,
        passed_since,
    })
}

fn repeat_note(failure: &Failure, repeat: &Repeat) -> String {
    let next = failure.next_action.as_str();
    // Their cure is on the device, so the words about an unchanged plan would send the reader the wrong way.
    if matches!(
        failure.subreason.as_deref(),
        Some("app-alert-in-front" | "system-dialog-in-front")
    ) {
        return format!(
            "{next} The same failure was recorded in run {}.",
            repeat.previous_run_id
        );
    }
    if failure.subreason.as_deref() == Some("evidence-incomplete") {
        return format!(
            "{next}; the same failure was recorded in run {}",
            repeat.previous_run_id
        );
    }
    if let Some(passed) = &repeat.passed_since {
        return format!(
            "same failure, plan unchanged: run {} failed the same step the same way on this plan and recorded revision, but run {passed} passed this plan and revision since, so the app can show this step a different screen on a re-run, such as a prompt it shows only once; {next}",
            repeat.previous_run_id
        );
    }
    format!(
        "same failure, plan unchanged: run {} failed the same step the same way on this plan and recorded revision, so a re-run without a plan edit or a changed build is unlikely to differ; {next}",
        repeat.previous_run_id
    )
}

pub(crate) fn claim_run_dir(runs_root: &Path, base_id: &str) -> Result<RunDirClaim, Failure> {
    let cannot = |what: &Path, e: std::io::Error| {
        Failure::new(
            "record",
            FailureCode::RunRecordUpdateFailed,
            format!("cannot create {}: {e}", what.display()),
            "check the run directory permissions",
        )
    };
    std::fs::create_dir_all(runs_root).map_err(|e| cannot(runs_root, e))?;
    for suffix in 0..u64::MAX {
        let run_id = if suffix == 0 {
            base_id.to_string()
        } else {
            format!("{base_id}-{suffix:06}")
        };
        let path = RunRecord::run_dir(runs_root, &run_id);
        match std::fs::create_dir(&path) {
            Ok(()) => {
                let claim = RunDirClaim {
                    run_id,
                    path,
                    record_owned: false,
                };
                std::fs::create_dir(claim.path.join("logs")).map_err(|e| cannot(&claim.path, e))?;
                std::fs::create_dir(claim.path.join("screenshots"))
                    .map_err(|e| cannot(&claim.path, e))?;
                return Ok(claim);
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(cannot(&path, e)),
        }
    }
    Err(Failure::new(
        "record",
        FailureCode::RunAlreadyExists,
        format!("no available run id for {base_id}"),
        "check the run directory contents",
    ))
}

pub(crate) const PRIVATE_REPLY_MAX: usize = 4 * 1024 * 1024;

pub(crate) fn input_refused() -> Failure {
    Failure::new(
        "preflight",
        FailureCode::CoreRefused,
        "runtime input admission refused",
        "use a matching runtime and an unchanged owned plan and login corpus",
    )
}

// With the login file unchanged, a mocked check blames the core for a second answer that differs.
fn changed_inventory(mock: Option<&MockScenarioName>, first: &Value, again: &Value) -> Failure {
    if mock.is_some() && first["loginSnapshot"] == again["loginSnapshot"] {
        return mock_scenario::failure("preflight", mock_scenario::PROTOCOL);
    }
    input_refused()
}

pub(crate) fn inventory_names(value: &Value) -> Result<Vec<String>, Failure> {
    if value.get("inputProtocol").and_then(Value::as_u64) != Some(1)
        || value.get("ok").and_then(Value::as_bool) != Some(true)
    {
        return Err(input_refused());
    }
    let names: Vec<String> = value
        .get("requiredInputs")
        .and_then(Value::as_array)
        .ok_or_else(input_refused)?
        .iter()
        .map(|value| {
            value
                .as_str()
                .filter(|name| crate::redact::valid_input_name(name))
                .map(String::from)
                .ok_or_else(input_refused)
        })
        .collect::<Result<_, _>>()?;
    if names.len() > 64 || names.windows(2).any(|pair| pair[0] >= pair[1]) {
        return Err(input_refused());
    }
    non_secret_names(value, &names)?;
    Ok(names)
}

fn non_secret_names(value: &Value, required: &[String]) -> Result<Vec<String>, Failure> {
    let Some(raw) = value.get("nonSecretInputs") else {
        return Ok(Vec::new());
    };
    let names = raw
        .as_array()
        .ok_or_else(input_refused)?
        .iter()
        .map(|name| {
            name.as_str()
                .filter(|name| crate::redact::valid_input_name(name))
                .map(String::from)
                .ok_or_else(input_refused)
        })
        .collect::<Result<Vec<_>, _>>()?;
    if names.is_empty()
        || names.len() > 64
        || names.windows(2).any(|pair| pair[0] >= pair[1])
        || names.iter().any(|name| !required.contains(name))
    {
        return Err(input_refused());
    }
    Ok(names)
}

pub(crate) fn plan_lines_refused(
    code: FailureCode,
    value: &Value,
    plan_file: &Path,
) -> Option<Failure> {
    let entries = value.get("refused")?.as_array()?;
    if entries.is_empty() {
        return None;
    }
    let mut problems = Vec::new();
    let mut repairs = Vec::new();
    for entry in entries {
        let line = entry.get("line")?.as_u64()?;
        let reason = entry.get("reason")?.as_str()?;
        let action = entry.get("nextAction")?.as_str()?;
        if reason.trim().is_empty() || action.trim().is_empty() {
            return None;
        }
        problems.push(format!("{}: line {line}: {reason}", plan_file.display()));
        repairs.push(format!(
            "edit {} at line {line}: {action}",
            plan_file.display()
        ));
    }
    Some(Failure::new(
        "preflight",
        code,
        problems.join("; "),
        format!("{}; then re-run", repairs.join("; ")),
    ))
}

#[allow(clippy::too_many_arguments)]
fn input_inventory(
    runner: &mut dyn Runner,
    node: &Path,
    runtime: &Path,
    plan: &str,
    plan_file: &Path,
    config: &CheckConfig,
    platform: Platform,
    source: &Value,
    mock: Option<&MockScenarioName>,
) -> Result<Value, Failure> {
    let mut request = serde_json::json!({ "v": 1, "phase": "input-inventory", "plan": plan, "platform": platform_str(platform), "appId": config.app_id });
    if let Some(slug) = &config.login_block {
        request["login"] = serde_json::json!({ "slug": slug, "source": source });
    }
    let listed = config.private_texts().len();
    if listed > 0 {
        request["privateOnScreen"] = serde_json::json!({ "texts": config.private_texts() });
    }
    if let Some(name) = mock {
        request["mockScenario"] = name.preflight();
    }
    let mut bytes = serde_json::to_vec(&request).map_err(|_| input_refused())?;
    bytes.push(b'\n');
    let output = runner.run_private(&core::private_preflight_spec(node, runtime), &bytes);
    if mock.is_some() {
        return preflight::inventory(
            &output,
            plan,
            plan_file,
            config.login_block.as_deref(),
            listed,
        );
    }
    if output.timed_out() || output.stdout().len() > PRIVATE_REPLY_MAX {
        return Err(input_refused());
    }
    let value: Value = serde_json::from_str(output.stdout().trim()).map_err(|_| input_refused())?;
    if output.exit_code() == Some(4)
        && value.get("code").and_then(Value::as_str) == Some("PLAN_UNPARSEABLE")
    {
        return Err(
            plan_lines_refused(FailureCode::PlanUnparseable, &value, plan_file)
                .unwrap_or_else(input_refused),
        );
    }
    if output.exit_code() != Some(0) {
        return Err(input_refused());
    }
    inventory_names(&value)?;
    // A core that does not know the list ignores it. Checked on this first call, because the next one may already
    // send plan lines to Jev.
    if listed > 0 && value.get("privateOnScreen").and_then(Value::as_u64) != Some(listed as u64) {
        return Err(Failure::new(
            "preflight",
            FailureCode::CoreRefused,
            "the QaReN core this command runs did not confirm the private texts in `privateOnScreen`, so it may be older than the command; nothing was sent to Jev or the device",
            "reinstall this QaReN release so the command and its core match, or unset QAREN_RUNTIME if it points elsewhere, then re-run",
        ));
    }
    let fields = value.as_object().ok_or_else(input_refused)?;
    if fields.keys().any(|key| {
        ![
            "ok",
            "inputProtocol",
            "requiredInputs",
            "nonSecretInputs",
            "loginSnapshot",
        ]
        .contains(&key.as_str())
            && !(listed > 0 && key.as_str() == "privateOnScreen")
    }) {
        return Err(input_refused());
    }
    match (&config.login_block, value.get("loginSnapshot")) {
        (None, None) => {}
        (Some(slug), Some(snapshot))
            if snapshot.as_object().is_some_and(|map| map.len() == 2)
                && snapshot.get("slug").and_then(Value::as_str) == Some(slug.as_str())
                && snapshot
                    .get("content")
                    .is_some_and(|content| content.is_null() || content.is_string()) => {}
        _ => return Err(input_refused()),
    }
    Ok(value)
}

const KEYBOARD_REFUSAL: &str =
    "Keyboard Enter and Keyboard Done are unavailable. Tap the app's own submit control.";
const KEYBOARD_HIDE_IOS_REFUSAL: &str =
    "Hide the keyboard is not available on iOS; nothing was sent.";

// A rule that shaped nothing usually names text the app's request URL does not contain. After the app's lease
// ran out, whatever verdict the run keeps, a total of 0 says nothing about the URL text: a matching request may
// have gone out unshaped in the gap, so this advice would point at the wrong cause.
fn request_fault_hint(summary: &core::RequestFaultSummary) -> Option<crate::receipt::Hint> {
    let lines = summary.unmatched_lines();
    if lines.is_empty() || summary.lease_expired {
        return None;
    }
    let lines: Vec<String> = lines.iter().map(u64::to_string).collect();
    Some(crate::receipt::Hint {
        code: "REQUEST_FAULT_UNMATCHED".into(),
        text: format!(
            "▸ request faults: no request matched the rule at line {}; the quoted text must appear in the request URL exactly (case-sensitive), the request must start after that step, and an earlier rule matching the same request takes it first",
            lines.join(", ")
        ),
    })
}

// The core's prose is never echoed: the code alone selects the fixed copy.
fn request_fault_refusal(value: &Value) -> Option<Failure> {
    let fields = value.as_object()?;
    let code = fields.get("code").and_then(Value::as_str)?;
    let copy = request_fault_refusal_copy(code)?;
    if fields.get("ok") != Some(&Value::Bool(false))
        || !fields.get("message").is_some_and(Value::is_string)
        || !fields
            .keys()
            .all(|key| ["ok", "code", "message", "jev"].contains(&key.as_str()))
    {
        return None;
    }
    Some(Failure::new(
        "preflight",
        FailureCode::CoreRefused,
        format!("{code}: {copy}"),
        Failure::core_refusal_next_action(code),
    ))
}

fn request_fault_refusal_copy(code: &str) -> Option<&'static str> {
    match code {
        "REQUEST_FAULT_PLATFORM_UNSUPPORTED" => {
            Some("request fault steps run on the iOS simulator only; nothing was started.")
        }
        "REQUEST_FAULT_UNAVAILABLE" => Some(
            "request fault steps need the debugger connection of a development build; nothing was started.",
        ),
        _ => None,
    }
}

// The core's prose is never echoed: only its fixed iOS Hide reply selects the Hide copy and advice.
pub(crate) fn keyboard_refusal(value: &Value, platform: Platform) -> Option<Failure> {
    let code = match platform {
        Platform::Ios => "KEYBOARD_PLATFORM_UNSUPPORTED",
        Platform::Android => "KEYBOARD_ENTER_UNAVAILABLE",
    };
    let fields = value.as_object()?;
    let message = fields.get("message").and_then(Value::as_str)?;
    if fields.get("ok") != Some(&Value::Bool(false))
        || fields.get("code").and_then(Value::as_str) != Some(code)
        || !fields
            .keys()
            .all(|key| ["ok", "code", "message", "jev"].contains(&key.as_str()))
    {
        return None;
    }
    let (copy, next_action) = if platform == Platform::Ios && message == KEYBOARD_HIDE_IOS_REFUSAL {
        (
            KEYBOARD_HIDE_IOS_REFUSAL,
            Failure::keyboard_hide_refusal_next_action(code, KEYBOARD_HIDE_IOS_REFUSAL),
        )
    } else {
        (KEYBOARD_REFUSAL, Failure::core_refusal_next_action(code))
    };
    Some(Failure::new(
        "preflight",
        FailureCode::CoreRefused,
        format!("{code}: {copy}"),
        next_action,
    ))
}

// An Android plan with a Double tap line: only the core's fixed reply is accepted, never other prose.
pub(crate) fn double_tap_refusal(value: &Value, platform: Platform) -> Option<Failure> {
    let code = "DOUBLE_TAP_UNSUPPORTED";
    let fields = value.as_object()?;
    if platform != Platform::Android
        || fields.get("ok") != Some(&Value::Bool(false))
        || fields.get("code").and_then(Value::as_str) != Some(code)
        || fields.get("message").and_then(Value::as_str) != Some(DOUBLE_TAP_ANDROID_REFUSAL)
        || !fields
            .keys()
            .all(|key| ["ok", "code", "message", "jev"].contains(&key.as_str()))
    {
        return None;
    }
    Some(Failure::new(
        "preflight",
        FailureCode::CoreRefused,
        format!("{code}: {DOUBLE_TAP_ANDROID_REFUSAL}"),
        DOUBLE_TAP_ANDROID_NEXT,
    ))
}

// The core's message names the plan line by number only, never its text, so it is shown as written.
fn physical_plan_refusal(value: &Value) -> Option<Failure> {
    let fields = value.as_object()?;
    let message = fields.get("message").and_then(Value::as_str)?;
    if fields.get("ok") != Some(&Value::Bool(false))
        || !message.starts_with("plan line ")
        || message.len() > 400
        || !fields
            .keys()
            .all(|key| ["ok", "code", "message", "jev"].contains(&key.as_str()))
    {
        return None;
    }
    Some(installed_app_unsupported(
        message,
        "on a physical iPhone keep only quoted checks, waits and person steps in the plan, or run it with --navigation-only once the app's owner lists its navigation testIDs in installedApp.navigationTargets, then re-run",
    ))
}

const CORE_MISMATCH_NEXT_ACTION: &str =
    "run qaren update so the command and its core match; with QAREN_RUNTIME set, build that core again; then re-run";

fn core_without_required_app() -> Failure {
    Failure::new(
        "preflight",
        FailureCode::CoreRefused,
        "QaReN's core is older than this command: it did not say whether the plan names an app version, so a wrong build could pass",
        CORE_MISMATCH_NEXT_ACTION,
    )
}

// The core's fixed reply, matched exactly.
const NAVIGATION_ONLY_ANDROID: &str =
    "navigation-only mode is not available on Android in this version";

#[allow(clippy::too_many_arguments)]
fn preflight_inputs(
    runner: &mut dyn Runner,
    node: &Path,
    runtime: &Path,
    plan: &str,
    plan_file: &Path,
    config: &CheckConfig,
    platform: Platform,
    inventory: &Value,
    inputs: &crate::redact::ResolvedInputs<'_>,
    accounting: &mut Option<core::JevRollup>,
    quoted_only: bool,
    physical_iphone: bool,
    screen_content: Option<ScreenContent>,
    navigation_targets: Option<&[String]>,
    mock: Option<&MockScenarioName>,
    private_history: bool,
    continued: bool,
    dry_run: bool,
) -> Result<(Value, Option<RequiredApp>, Vec<u64>), Failure> {
    let unavailable = || {
        Failure::new(
            "preflight",
            FailureCode::JevUnreachable,
            "the fixed Jev probe or plan judgments did not succeed",
            JEV_NEXT_ACTION,
        )
    };
    let mut request = serde_json::json!({ "v": 1, "phase": "plan-preflight", "plan": plan, "platform": platform_str(platform), "appId": config.app_id });
    if let Some(login) = inventory.get("loginSnapshot") {
        request["loginSnapshot"] = login.clone();
    }
    if quoted_only {
        request["quotedOnly"] = Value::Bool(true);
        request["requiredApp"] = Value::Bool(true);
    }
    if let Some(targets) = navigation_targets {
        request["navigationOnly"] = serde_json::json!({ "targets": targets });
    }
    // The run this one continues saw private text, so no plan line goes to Jev and the probe is never sent.
    if private_history {
        request["privateHistory"] = Value::Bool(true);
    }
    // The core refuses the restart line here: a kept app has no new process to wait for.
    if continued {
        request["continued"] = Value::Bool(true);
    }
    if dry_run {
        request["dryRun"] = Value::Bool(true);
    }
    // The core masks these in the lines it sends to Jev.
    if !config.private_texts().is_empty() {
        request["privateOnScreen"] = serde_json::json!({ "texts": config.private_texts() });
    }
    // The core refuses a phone plan that acts here, before admission reads the phone.
    if physical_iphone {
        request["physicalIphone"] = Value::Bool(true);
    }
    if let Some(name) = mock {
        request["mockScenario"] = name.preflight();
    }
    // A core that does not know the setting ignores it and would report the screen it was told to hide.
    let hidden = screen_content.filter(|policy| *policy != ScreenContent::Show);
    if let Some(policy) = hidden {
        request["screenContent"] = policy.as_str().into();
    }
    let mut bytes = Vec::new();
    inputs
        .write_private(&mut bytes, &request, None)
        .map_err(|_| input_refused())?;
    // The core decides whether the plan needs Jev; a missing key fails its probe before any device.
    let mut spec = core::private_preflight_spec(node, runtime);
    // Without the key no core, however old, can probe Jev or judge a plan line after private text.
    if private_history || dry_run {
        spec = spec.env_remove("TYPESAFE_API_KEY");
    }
    let output = runner.run_private(&spec, &bytes);
    if mock.is_some() {
        return preflight::plan(
            &output,
            plan,
            plan_file,
            platform,
            inventory,
            accounting,
            unavailable,
        )
        .map(|prepared| (prepared, None, Vec::new()));
    }
    if output.stdout().len() > PRIVATE_REPLY_MAX {
        return Err(input_refused());
    }
    let value = serde_json::from_str::<Value>(output.stdout().trim()).map_err(|_| unavailable())?;
    let jev = value
        .get("jev")
        .cloned()
        .and_then(|v| serde_json::from_value::<core::JevRollup>(v).ok());
    *accounting = jev;
    if output.exit_code() == Some(0)
        && !output.timed_out()
        && value.get("ok").and_then(Value::as_bool) == Some(true)
    {
        if hidden.is_some_and(|policy| {
            value.get("screenContent").and_then(Value::as_str) != Some(policy.as_str())
        }) {
            return Err(Failure::new(
                "preflight",
                FailureCode::CoreRefused,
                "the QaReN core this command runs is older than the command and cannot hide the app's screen text; nothing was sent to the device",
                "reinstall this QaReN release so the command and its core match, then re-run",
            ));
        }
        // A runtime that predates the mode ignores the request and would walk the plan unrestricted.
        if navigation_targets.is_some() && value.get("navigationOnly") != Some(&Value::Bool(true)) {
            return Err(Failure::new(
                "preflight",
                FailureCode::CoreRefused,
                "this QaReN runtime did not confirm navigation-only mode",
                "use the runtime that ships with this qaren; unset QAREN_RUNTIME if it points elsewhere",
            ));
        }
        if value.get("inputProtocol").and_then(Value::as_u64) != Some(1)
            || inventory_names(&value)? != inputs.names()
            || non_secret_names(&value, inputs.names())?
                != non_secret_names(inventory, inputs.names())?
            || value.as_object().is_none_or(|fields| {
                fields.keys().any(|key| {
                    ![
                        "ok",
                        "inputProtocol",
                        "requiredInputs",
                        "nonSecretInputs",
                        "prepared",
                        "jev",
                        "jevRequired",
                    ]
                    .contains(&key.as_str())
                        && !(quoted_only && key == "requiredApp")
                        && !(hidden.is_some() && key == "screenContent")
                        && !(key == "navigationOnly" && navigation_targets.is_some())
                        && !(dry_run && key == "modelLines")
                })
            })
        {
            return Err(input_refused());
        }
        // A core older than the requires app line skips one above ## QA, so its silence never means there is none.
        let required_app = match value.get("requiredApp") {
            Some(reply) => RequiredApp::from_reply(reply).ok_or_else(input_refused)?,
            None if quoted_only => return Err(core_without_required_app()),
            None => None,
        };
        let prepared = value
            .get("prepared")
            .filter(|p| p.get("blocks").is_some_and(Value::is_array));
        // An absent or non-boolean jevRequired counts as required, so an older core cannot skip the probe.
        let jev_required = value.get("jevRequired").and_then(Value::as_bool) != Some(false);
        let model_lines: Vec<u64> = value
            .get("modelLines")
            .and_then(|lines| serde_json::from_value(lines.clone()).ok())
            .unwrap_or_default();
        if let (Some(prepared), Some(jev)) = (prepared, accounting.as_ref()) {
            if prepared.get("hash").and_then(Value::as_str) == Some(&sha256_hex(plan.as_bytes()))
                && (!jev_required
                    || (dry_run && !model_lines.is_empty())
                    || jev
                        .call_details
                        .iter()
                        .any(|c| c.scope == "preflight" && c.outcome == "ok"))
            {
                return Ok((prepared.clone(), required_app, model_lines));
            }
        }
        return Err(unavailable());
    }
    match (
        output.exit_code(),
        value.get("code").and_then(Value::as_str),
    ) {
        (Some(4), Some("PLAN_UNPARSEABLE")) if !output.timed_out() => {
            Err(
                plan_lines_refused(FailureCode::PlanUnparseable, &value, plan_file)
                    .unwrap_or_else(input_refused),
            )
        }
        (Some(4), Some("JEV_WITHHELD")) if private_history && !output.timed_out() => {
            Err(
                plan_lines_refused(FailureCode::CoreRefused, &value, plan_file)
                    .map(|lines| {
                        Failure::new(
                            "preflight",
                            FailureCode::CoreRefused,
                            format!(
                                "JEV_WITHHELD: the check this one continues saw private text, so no plan line is sent to Jev; {}",
                                lines.detail.as_str()
                            ),
                            lines.next_action.as_str(),
                        )
                    })
                    .unwrap_or_else(input_refused),
            )
        }
        (Some(4), Some("PLAN_NOT_NAVIGATION_ONLY"))
            if navigation_targets.is_some() && !output.timed_out() =>
        {
            Err(
                plan_lines_refused(FailureCode::PlanNotNavigationOnly, &value, plan_file)
                    .unwrap_or_else(input_refused),
            )
        }
        (Some(4), Some("CORE_REFUSED"))
            if value.get("message").and_then(Value::as_str) == Some(NAVIGATION_ONLY_ANDROID) =>
        {
            Err(Failure::new(
                "preflight",
                FailureCode::CoreRefused,
                NAVIGATION_ONLY_ANDROID,
                "run this plan on iOS; navigation-only mode is not proven on Android yet",
            ))
        }
        (Some(4), Some("CORE_REFUSED")) => Err(
            if value.get("message").and_then(Value::as_str) == Some("runtime input privacy refused")
            {
                Failure::new(
                    "preflight",
                    FailureCode::CoreRefused,
                    "runtime input privacy refused: a value appears in the plan, the login block or the app id",
                    "remove the value from the plan and the login block, or use a value the app id does not contain, then re-run",
                )
            } else {
                Failure::new(
                    "preflight",
                    FailureCode::CoreRefused,
                    "runtime inputs are invalid",
                    "supply bounded owner-resolved runtime inputs",
                )
            },
        ),
        (Some(4), Some("INSTALLED_APP_UNSUPPORTED")) if physical_iphone && !output.timed_out() => {
            Err(physical_plan_refusal(&value).unwrap_or_else(unavailable))
        }
        (Some(4), _) if !output.timed_out() => Err(keyboard_refusal(&value, platform)
            .or_else(|| double_tap_refusal(&value, platform))
            .or_else(|| request_fault_refusal(&value))
            .unwrap_or_else(unavailable)),
        _ => Err(unavailable()),
    }
}

#[cfg(test)]
mod last_screen_tests {
    use super::*;
    use serde_json::json;

    fn ledger_failure(screen: Value) -> core::LedgerFailure {
        serde_json::from_value(json!({
            "step": 2,
            "seen": "TARGET_NOT_FOUND: \"Submit\" is not on screen",
            "suggestion": "the target of line 2 was not on the last observed screen, which lists 1 enabled controls in failure.screen; consider reading that screen in source and inserting the missing step before line 2",
            "subreason": "absent",
            "screen": screen,
        }))
        .unwrap()
    }

    fn screen() -> Value {
        json!({
            "ageMs": 300, "afterDispatch": false, "front": "app", "coverage": "complete",
            "controls": [{"role": "button", "id": "qa-next", "label": "Next",
                "enabled": true, "hittable": true, "offscreen": false}],
            "counts": {"controls": 1, "enabled": 1, "hidden": 0}
        })
    }

    fn record(run_id: &str, git_sha: &str) -> RunRecord {
        serde_json::from_value(json!({
            "schema": RUN_SCHEMA, "run_id": run_id, "created_at": "2026-10-30T08:15:00Z",
            "scenario": {"schema": "qaren/1", "name": "test", "platform": "ios",
                "candidate": {"project_root": ".", "app_id": "test", "revision": "HEAD"}},
            "scenario_path": "scenario.yaml", "scenario_sha256": "0", "plan_sha256": "plan",
            "candidate": {"repo_root": ".", "project_root": ".", "app_id": "test",
                "git_sha": git_sha, "git_dirty": false, "lockfile_sha256": null},
            "phase": "cleaned", "prepare": null
        }))
        .unwrap()
    }

    fn runs_root(name: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!("qaren-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        root
    }

    // A plan step failure after the shared boundary, with no earlier runs to repeat.
    fn step_failure(seen: &core::LedgerFailure) -> Failure {
        let record = record("check-20261030T090000Z", "abc");
        walk_failure(
            None,
            &|| plan_step_failure(Some(seen)),
            Some(seen),
            Path::new("/nonexistent-qaren-runs"),
            &record,
            None,
        )
    }

    #[test]
    fn quoted_tap_advice_reaches_cli_next_action() {
        for (detail, suggestion) in [
            (
                "TARGET_NOT_FOUND: no eligible control matches this quoted Tap target; excluded: button (offscreen-by-frame)",
                "Quote a testID that uniquely identifies the intended control, or add a unique testID in app source.",
            ),
            (
                "TARGET_NOT_FOUND: the matching button cannot take this Tap",
                "Establish the plan step that shows and enables the intended control, then quote its unique testID.",
            ),
        ] {
            let seen: core::LedgerFailure = serde_json::from_value(json!({
                "step": 2, "seen": detail, "suggestion": suggestion, "screen": screen(),
            }))
            .unwrap();
            let failure = step_failure(&seen);
            assert_eq!(failure.code, FailureCode::PlanStepFailed);
            assert_eq!(failure.next_action.as_str(), suggestion);
            assert!(failure.detail.as_str().contains(detail));
        }
    }

    fn save_failed(root: &Path, run_id: &str, git_sha: &str) {
        let mut earlier = record(run_id, git_sha);
        earlier.failure = Some(step_failure(&ledger_failure(screen())));
        earlier.save(root).unwrap();
    }

    #[test]
    fn a_target_failure_carries_its_screen_and_suggests_the_plan_edit() {
        let failure = step_failure(&ledger_failure(screen()));
        assert_eq!(failure.code, FailureCode::PlanStepFailed);
        assert_eq!(failure.step, Some(2));
        assert_eq!(failure.subreason.as_deref(), Some("absent"));
        assert_eq!(
            failure.next_action.as_str(),
            "the target of line 2 was not on the last observed screen, which lists 1 enabled controls in failure.screen; consider reading that screen in source and inserting the missing step before line 2"
        );
        let control = &failure.screen.as_ref().unwrap().controls[0];
        assert_eq!(control.id.as_deref(), Some("qa-next"));
        assert!(control.enabled);
    }

    #[test]
    fn a_malformed_screen_is_dropped_and_the_fixed_next_action_stays_without_a_suggestion() {
        let mut seen = ledger_failure(json!({"ageMs": "soon"}));
        assert!(seen.screen.is_none());
        seen.suggestion = None;
        let failure = step_failure(&seen);
        assert_eq!(
            failure.next_action.as_str(),
            "read the report, fix the app or the plan, then re-run"
        );
    }

    #[test]
    fn the_same_failure_on_the_same_plan_and_revision_is_a_repeat() {
        let root = runs_root("repeat-same");
        save_failed(&root, "check-20261030T081500Z", "abc");
        let current = record("check-20261030T082000Z", "abc");
        let failure = step_failure(&ledger_failure(screen()));
        let repeat = repeat_of(&root, &current, &failure).unwrap();
        assert_eq!(repeat.previous_run_id, "check-20261030T081500Z");
        assert_eq!(repeat.count, 1);
        assert!(repeat_note(&failure, &repeat)
            .starts_with("same failure, plan unchanged: run check-20261030T081500Z"));
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn a_pass_after_the_repeated_failure_drops_the_unlikely_to_differ_claim() {
        let root = crate::test_tmp::TestDir::new("qaren-repeat-passed");
        let passed = |run_id: &str, verdict: &str| {
            let mut run = record(run_id, "abc");
            run.terminal = Some(
                serde_json::from_value(json!({
                    "verdict": verdict, "cancelled": false, "ownershipProven": true,
                    "finalVerification": {"tested": "candidate", "match": true},
                }))
                .unwrap(),
            );
            run.save(&root).unwrap();
        };
        // A prompt shown once per user: each new user's first run fails, its unchanged re-run passes.
        save_failed(&root, "check-20261208T100000Z", "abc");
        passed("check-20261208T101000Z", "PASS");
        let current = record("check-20261208T110000Z", "abc");
        let failure = step_failure(&ledger_failure(screen()));
        let repeat = repeat_of(&root, &current, &failure).unwrap();
        assert_eq!(repeat.previous_run_id, "check-20261208T100000Z");
        assert_eq!(
            repeat.passed_since.as_deref(),
            Some("check-20261208T101000Z")
        );
        let note = repeat_note(&failure, &repeat);
        assert!(note.starts_with("same failure, plan unchanged: run check-20261208T100000Z"));
        assert!(note.contains("run check-20261208T101000Z passed this plan and revision since"));
        assert!(!note.contains("unlikely to differ"));
        assert!(note.ends_with(failure.next_action.as_str()));
        let wire = serde_json::to_value(&repeat).unwrap();
        assert_eq!(wire["passed_since"], "check-20261208T101000Z");

        // The next new user's first run fails too: the pass still stands between the failures.
        save_failed(&root, "check-20261208T102000Z", "abc");
        let repeat = repeat_of(&root, &current, &failure).unwrap();
        assert_eq!(repeat.previous_run_id, "check-20261208T102000Z");
        assert_eq!(repeat.count, 2);
        assert_eq!(
            repeat.passed_since.as_deref(),
            Some("check-20261208T101000Z")
        );
        assert!(!repeat_note(&failure, &repeat).contains("unlikely to differ"));

        // A pass older than every same failure in the window says nothing about the next re-run.
        let older = crate::test_tmp::TestDir::new("qaren-repeat-passed-before");
        let mut early = record("check-20261208T090000Z", "abc");
        early.terminal = Some(
            serde_json::from_value(json!({
                "verdict": "PASS", "cancelled": false, "ownershipProven": true,
                "finalVerification": {"tested": "candidate", "match": true},
            }))
            .unwrap(),
        );
        early.save(&older).unwrap();
        save_failed(&older, "check-20261208T100000Z", "abc");
        let repeat = repeat_of(&older, &current, &failure).unwrap();
        assert_eq!(repeat.passed_since, None);
        assert!(repeat_note(&failure, &repeat).contains("unlikely to differ"));
        assert!(serde_json::to_value(&repeat)
            .unwrap()
            .get("passed_since")
            .is_none());

        // A pass on another revision or a failed verdict is no pass of this plan.
        let mut other = record("check-20261208T103000Z", "def");
        other.terminal = Some(
            serde_json::from_value(json!({
                "verdict": "PASS", "cancelled": false, "ownershipProven": true,
                "finalVerification": {"tested": "candidate", "match": true},
            }))
            .unwrap(),
        );
        other.save(&older).unwrap();
        let mut failed = record("check-20261208T104000Z", "abc");
        failed.terminal = Some(
            serde_json::from_value(json!({
                "verdict": "FAIL", "cancelled": false, "ownershipProven": true,
                "finalVerification": {"tested": "candidate", "match": true},
            }))
            .unwrap(),
        );
        failed.save(&older).unwrap();
        assert_eq!(
            repeat_of(&older, &current, &failure).unwrap().passed_since,
            None
        );
    }

    // The approved design of named mock runs: a mocked run and an ordinary one are never each other's
    // history.
    #[test]
    fn a_repeated_failure_counts_only_runs_of_its_own_kind() {
        let root = crate::test_tmp::TestDir::new("qaren-repeat-mocked");
        let failure = step_failure(&ledger_failure(screen()));
        let name = MockScenarioName::parse("comments-roundtrip");
        let mark = name.ok().map(MockSummary::requested);
        let ran = |time: &str, mock: &Option<MockSummary>, passed: bool| {
            let mut run = record(&format!("check-20261208T{time}Z"), "abc");
            run.mock.clone_from(mock);
            run.failure = (!passed).then(|| failure.clone());
            run.terminal = passed.then(|| {
                serde_json::from_value(json!({
                    "verdict": "PASS", "cancelled": false, "ownershipProven": true,
                    "finalVerification": {"tested": "candidate", "match": true},
                }))
                .unwrap()
            });
            run.save(&root).unwrap();
            run
        };
        let seen = |run: &RunRecord| {
            let repeat = repeat_of(&root, run, &failure).unwrap();
            let at = |id: &str| id[15..21].to_string();
            (
                at(&repeat.previous_run_id),
                repeat.count,
                repeat.passed_since.map(|id| at(&id)),
            )
        };
        ran("100000", &None, false);
        ran("101000", &mark, false);
        ran("102000", &mark, true);
        let mocked = ran("120000", &mark, false);
        let ordinary = ran("110000", &None, false);
        assert_eq!(seen(&ordinary), ("100000".into(), 1, None));
        assert_eq!(seen(&mocked), ("101000".into(), 1, Some("102000".into())));
        ran("103000", &None, true);
        assert_eq!(seen(&ordinary), ("100000".into(), 1, Some("103000".into())));
    }

    #[test]
    fn scroll_causes_round_trip_and_unknown_causes_are_dropped() {
        for cause in [
            "scroll_dispatch_failed",
            "scroll_context_changed",
            "scroll_target_absent",
            "scroll_container_unreachable",
            "keyboard_hide",
        ] {
            let wire = json!({ "step": 3, "seen": "scroll failed", "cause": cause });
            let failure: core::LedgerFailure = serde_json::from_value(wire.clone()).unwrap();
            assert!(failure.cause.is_some(), "{cause}");
            assert_eq!(serde_json::to_value(&failure).unwrap(), wire);
        }
        let unknown: core::LedgerFailure =
            serde_json::from_value(json!({ "step": 3, "seen": "x", "cause": "gremlins" })).unwrap();
        assert!(unknown.cause.is_none());
        assert_eq!(
            serde_json::to_value(&unknown).unwrap(),
            json!({ "step": 3, "seen": "x" })
        );
    }

    #[test]
    fn unreachable_scroll_keeps_the_walkers_suggestion() {
        let failure: core::LedgerFailure = serde_json::from_value(json!({
            "step": 3,
            "seen": "SCROLL_CONTAINER_UNREACHABLE: the scroll view on screen is covered by a fixed element, so a drag cannot reach it",
            "cause": "scroll_container_unreachable",
            "suggestion": "the scroll view is hidden behind a fixed element at this text size or state; use `Scroll down until <target>` so the walk reports the covering element, or remove the step"
        })).unwrap();
        let forwarded = step_failure(&failure);
        assert_eq!(forwarded.suggestion, failure.suggestion);
    }

    #[test]
    fn a_render_error_does_not_repeat_an_unchanged_tap_failure() {
        let root = runs_root("repeat-non-target");
        let unchanged: core::LedgerFailure = serde_json::from_value(json!({
            "step": 2,
            "seen": "the screen stayed unchanged after tapping Submit"
        }))
        .unwrap();
        let mut earlier = record("check-20261030T081500Z", "abc");
        earlier.failure = Some(step_failure(&unchanged));
        earlier.save(&root).unwrap();
        let render_error: core::LedgerFailure = serde_json::from_value(json!({
            "step": 2,
            "seen": "Render Error: the destination screen could not render"
        }))
        .unwrap();
        let failure = walk_failure(
            None,
            &|| plan_step_failure(Some(&render_error)),
            Some(&render_error),
            &root,
            &record("check-20261030T082000Z", "abc"),
            None,
        );
        assert_eq!(failure.code, FailureCode::PlanStepFailed);
        assert_eq!(failure.step, Some(2));
        assert!(failure.repeat.is_none());
        assert_eq!(
            failure.next_action.as_str(),
            "read the report, fix the app or the plan, then re-run"
        );
        let _ = std::fs::remove_dir_all(root);
    }

    // C1 exercises the core failure handoff and durable recovery.
    #[test]
    fn duplicate_wait_diagnostic_has_inspect_recovery_and_keeps_owner_precedence() {
        let root = runs_root("duplicate-wait");
        let suggestion = "Multiple captured elements carry the quoted testID (other at 0,0,402,874; other at 0,116,402,758). Give the intended view a unique testID and quote it in the Wait, or quote exact visible text that identifies it on this screen.";
        let seen: core::LedgerFailure = serde_json::from_value(json!({
            "step": 2, "seen": "target did not appear",
            "screen": screen(), "subreason": "duplicate-id", "suggestion": suggestion,
        }))
        .unwrap();
        let current = record("check-20261030T082000Z", "abc");
        let resolve = || plan_step_failure(Some(&seen));
        let fail = walk_failure(None, &resolve, Some(&seen), &root, &current, None);
        assert_eq!(fail.code, FailureCode::PlanStepFailed);
        assert_eq!(fail.step, Some(2));
        assert_eq!(fail.subreason.as_deref(), Some("duplicate-id"));
        assert!(fail.screen.is_some());
        assert_eq!(fail.next_action.as_str(), suggestion);
        let wire = serde_json::to_value(&fail).unwrap();
        let recovery = &wire["recovery"];
        assert_eq!(recovery["reason"], "duplicate_wait_target");
        assert_eq!(recovery["action"], "inspect_last_observed_screen");
        assert_eq!(recovery.get("next_rung"), Some(&serde_json::Value::Null));
        for flag in [
            "automatic",
            "destroys_state",
            "requires_user_ok",
            "own_cleanup_required",
        ] {
            assert_eq!(recovery[flag], false);
        }
        let rungs = recovery["ladder"].as_array().unwrap();
        assert_eq!(rungs.len(), 5);
        for (index, rung) in rungs.iter().enumerate() {
            assert_eq!(rung["rung"], index + 1);
            for flag in ["applicable", "destroys_state", "requires_user_ok"] {
                assert_eq!(rung[flag], false);
            }
        }
        let inputs =
            std::sync::Arc::new(crate::redact::InputValues::from_values(vec!["402".into()]));
        let durable =
            crate::redact::with_input_scope(inputs, || crate::redact::durable_json(&fail)).unwrap();
        let durable: serde_json::Value = serde_json::from_str(&durable).unwrap();
        let advice = durable["suggestion"].as_str().unwrap();
        assert!(!advice.contains("402"));
        assert!(advice.contains("Give the intended view a unique testID"));
        assert_eq!(durable["subreason"], "duplicate-id");
        assert_eq!(durable["recovery"]["reason"], "duplicate_wait_target");
        let cli = Failure::new("verify", FailureCode::CandidateDrifted, "drifted", "re-run");
        let fail = walk_failure(Some(cli), &resolve, Some(&seen), &root, &current, None);
        assert_eq!(fail.code, FailureCode::CandidateDrifted);
        assert!(fail.recovery.is_none());
        assert_eq!(fail.next_action.as_str(), "re-run");
        let _ = std::fs::remove_dir_all(root);
    }

    // AI-72: today's rule holds for the Metro-exit refusal too. When the iOS runner's cleanup needs
    // recovery, that recovery and its next action replace the failure's own, as for every failure; the
    // code, the phase, the detail and the log pointer stay.
    #[test]
    fn runner_cleanup_recovery_replaces_the_metro_exit_recovery_and_keeps_its_code() {
        let facts: crate::failure::AdmissionFacts = serde_json::from_value(json!({
            "attempt": 1, "lastStarted": "attach", "lastCompleted": "none",
            "inner": "target_list_unreachable", "relaunches": 0, "relaunchFailed": false,
            "liveness": "alive", "elapsedMs": 42, "remainingMs": 58958, "budgetMs": 59000
        }))
        .unwrap();
        let failure = core::RecordedMetro::new(4100, 8791, PathBuf::from("/runs/check-1/logs/metro.log"))
            .refusal(facts);
        let own = serde_json::to_value(&failure).unwrap();
        assert_eq!(own["recovery"]["cause"], "metro_exited");
        assert_eq!(own["next_action"], "inspect_metro_exit");
        let mut current = record("check-1", "abc");
        let mut receipt = Receipt::new(
            "check",
            &current.run_id,
            ReceiptResult::Refused,
            "cleaned",
            "2026-10-30T08:15:00Z".into(),
        );
        receipt.next_action = failure.next_action.to_string();
        receipt.failure = Some(failure.clone());
        // No runner cleanup cause: the projection changes nothing.
        crate::commands::cleanup::project_runner_recovery(&mut receipt, &current);
        assert_eq!(serde_json::to_value(&receipt).unwrap()["failure"], own);

        current.resources.runner_cleanup_cause = Some(RecoveryReason::StorageFailed);
        crate::commands::cleanup::project_runner_recovery(&mut receipt, &current);
        let json = serde_json::to_value(&receipt).unwrap();
        assert_eq!(json["failure"]["code"], "BUNDLE_LOAD_FAILED");
        assert_eq!(json["failure"]["phase"], "attach");
        assert_eq!(json["failure"]["detail"], own["detail"]);
        assert_eq!(json["failure"]["log"], own["log"]);
        assert_eq!(json["recovery"]["reason"], "storage_failed");
        assert_eq!(json["failure"]["recovery"], json["recovery"]);
        assert!(json["failure"]["recovery"].get("cause").is_none());
        assert_ne!(json["next_action"], "inspect_metro_exit");
        assert_eq!(json["failure"]["next_action"], json["next_action"]);
    }

    // C2 exercises receipt projection with a run-owned cleanup failure.
    #[test]
    fn duplicate_wait_diagnostic_preserves_suggestion_when_run_owns_cleanup() {
        let root = runs_root("duplicate-wait-cleanup");
        let suggestion = "Give the intended view a unique testID and quote it in the Wait.";
        let mut seen = ledger_failure(screen());
        seen.subreason = Some("duplicate-id".into());
        seen.suggestion = Some(OutputText::from_output(suggestion));
        let mut current = record("check-1", "abc");
        current.resources.runner_cleanup_cause = Some(RecoveryReason::StorageFailed);
        let failure = walk_failure(
            None,
            &|| plan_step_failure(Some(&seen)),
            Some(&seen),
            &root,
            &current,
            None,
        );
        let mut receipt = Receipt::new(
            "check",
            &current.run_id,
            ReceiptResult::Fail,
            "cleaned",
            "2026-10-30T08:15:00Z".into(),
        );
        receipt.recovery = failure.build_recovery().cloned();
        receipt.failure = Some(failure);
        crate::commands::cleanup::project_runner_recovery(&mut receipt, &current);
        let json = serde_json::to_value(&receipt).unwrap();
        assert_eq!(json["recovery"]["reason"], "storage_failed");
        assert_eq!(json["failure"]["recovery"], json["recovery"]);
        assert_eq!(json["failure"]["suggestion"], suggestion);
        assert_eq!(json["failure"]["subreason"], "duplicate-id");
        let action = json["next_action"].as_str().unwrap();
        assert!(action.contains("qaren cleanup check-1 --json"));
        assert!(action.ends_with(suggestion));
        assert_eq!(json["failure"]["next_action"], action);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn a_withheld_dismissal_after_a_planned_press_points_at_the_last_screen_on_every_run() {
        let root = runs_root("repeat-previous-press");
        let mut seen = ledger_failure(screen());
        seen.suggestion = None;
        seen.subreason = Some("previous-plan-press".into());
        let mut first = record("check-20261030T081500Z", "abc");
        let failure = walk_failure(
            None,
            &|| plan_step_failure(Some(&seen)),
            Some(&seen),
            &root,
            &first,
            None,
        );
        assert_eq!(failure.code, FailureCode::PlanStepFailed);
        assert!(failure.screen.is_some());
        assert_eq!(failure.next_action.as_str(), "inspect_last_observed_screen");
        let recovery = failure.build_recovery().unwrap();
        assert_eq!(recovery.reason, RecoveryReason::PreviousPlanPress);
        assert_eq!(recovery.next_rung, None);
        assert!(!recovery.destroys_state && !recovery.requires_user_ok);
        assert!(recovery.ladder.iter().all(|rung| !rung.applicable));
        let json = serde_json::to_value(&failure).unwrap();
        assert_eq!(json["recovery"]["reason"], "previous_plan_press");
        assert_eq!(json["recovery"]["action"], "inspect_last_observed_screen");
        first.failure = Some(failure);
        first.save(&root).unwrap();
        let again = walk_failure(
            None,
            &|| plan_step_failure(Some(&seen)),
            Some(&seen),
            &root,
            &record("check-20261030T082000Z", "abc"),
            None,
        );
        assert!(again.repeat.is_some());
        assert_eq!(again.next_action.as_str(), "inspect_last_observed_screen");
        assert_eq!(
            cleanup_first("qaren cleanup check-1 --json", &again),
            "qaren cleanup check-1 --json; then inspect_last_observed_screen"
        );
        let cli = Failure::new("verify", FailureCode::CandidateDrifted, "drifted", "re-run");
        let kept = walk_failure(
            Some(cli),
            &|| plan_step_failure(Some(&seen)),
            Some(&seen),
            &root,
            &record("check-20261030T083000Z", "abc"),
            None,
        );
        assert!(kept.recovery.is_none());
        assert_eq!(kept.next_action.as_str(), "re-run");
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn a_withheld_dismissal_after_a_planned_press_ladder_states_only_what_was_observed() {
        let root = runs_root("previous-press-wording");
        let suggestion = OutputText::from_output("Add a step after line 1: Tap \"Not now\".");
        let mut seen = ledger_failure(screen());
        seen.suggestion = Some(suggestion.clone());
        seen.subreason = Some("previous-plan-press".into());
        let failure = walk_failure(
            None,
            &|| plan_step_failure(Some(&seen)),
            Some(&seen),
            &root,
            &record("check-20261030T081500Z", "abc"),
            None,
        );
        assert_eq!(failure.code, FailureCode::PlanStepFailed);
        assert_eq!(failure.suggestion, Some(suggestion));
        assert_eq!(failure.subreason.as_deref(), Some("previous-plan-press"));
        assert!(failure.screen.is_some());
        assert_eq!(failure.next_action.as_str(), "inspect_last_observed_screen");
        let recovery = failure.build_recovery().unwrap();
        assert_eq!(recovery.reason, RecoveryReason::PreviousPlanPress);
        assert_eq!(recovery.next_rung, None);
        assert_eq!(
            recovery.action,
            crate::failure::RecoveryAction::InspectLastObservedScreen
        );
        assert!(!recovery.destroys_state && !recovery.requires_user_ok);
        assert_eq!(
            recovery.ladder.iter().map(|rung| rung.rung).collect::<Vec<_>>(),
            [1, 2, 3, 4, 5]
        );
        assert!(recovery
            .ladder
            .iter()
            .all(|rung| !rung.applicable && !rung.destroys_state));
        let instructions: Vec<&str> = recovery
            .ladder
            .iter()
            .map(|rung| rung.instruction.as_str())
            .collect();
        assert_eq!(
            instructions,
            [
                "inspect the last observed screen before retrying",
                "no restart of the app, Metro or the runner is indicated by this observation",
                "no device restart is indicated by this observation",
                "no native rebuild is indicated by this observation",
                "no cleanup or fresh prepare is indicated by this observation",
            ]
        );
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn a_different_platform_is_no_repeat() {
        let root = runs_root("repeat-platform");
        save_failed(&root, "check-20261030T081500Z", "abc");
        let mut current = record("check-20261030T082000Z", "abc");
        current.scenario.platform = Platform::Android;
        let failure = step_failure(&ledger_failure(screen()));
        assert!(repeat_of(&root, &current, &failure).is_none());
        current.scenario.platform = Platform::Ios;
        assert!(repeat_of(&root, &current, &failure).is_some());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn a_refused_block_start_keeps_its_code_and_carries_the_screen_and_its_repeat() {
        let root = runs_root("repeat-block-start");
        let mut seen = ledger_failure(screen());
        seen.seen = "BLOCK_START_MISSING: the block's quoted start marker is not on screen".into();
        let refusal = || {
            Failure::new(
                "prove",
                refusal_code("BLOCK_START_MISSING"),
                "BLOCK_START_MISSING: the block's quoted start marker is not on screen",
                "resolve the refusal, then re-run",
            )
        };
        let mut first = record("check-20261030T081500Z", "abc");
        let failure = walk_failure(None, &refusal, Some(&seen), &root, &first, None);
        assert_eq!(failure.code, FailureCode::BlockStartMissing);
        assert_eq!(failure.subreason.as_deref(), Some("absent"));
        assert!(failure.screen.is_some());
        assert!(failure.repeat.is_none());
        assert!(failure.next_action.starts_with("the target of line 2"));
        first.failure = Some(failure);
        first.save(&root).unwrap();
        let again = walk_failure(
            None,
            &refusal,
            Some(&seen),
            &root,
            &record("check-20261030T082000Z", "abc"),
            None,
        );
        assert_eq!(again.code, FailureCode::BlockStartMissing);
        assert_eq!(
            again.repeat.as_ref().unwrap().previous_run_id,
            "check-20261030T081500Z"
        );
        assert!(again
            .next_action
            .starts_with("same failure, plan unchanged: run check-20261030T081500Z"));
        let _ = std::fs::remove_dir_all(root);
    }

    // Intent: the advice for a start line that a system dialog covers is to answer the dialog. A second run that meets
    // the same dialog must not call a re-run pointless, since the plan was never the cause.
    #[test]
    fn a_start_covered_by_a_system_dialog_keeps_its_advice_on_a_repeat() {
        const NEXT: &str = "A system dialog covers the app, so QaReN could not look for the start text of line 2. Answer or close that dialog on the device, then run again.";
        let root = runs_root("repeat-covered-start");
        let mut seen = ledger_failure(screen());
        seen.subreason = Some("system-dialog-in-front".into());
        seen.suggestion = Some(OutputText::from_output(NEXT));
        let refused = |record: &RunRecord| {
            let core = || {
                Failure::new(
                    "prove",
                    refusal_code("BLOCK_START_MISSING"),
                    "BLOCK_START_MISSING: covered",
                    "resolve the refusal, then re-run",
                )
            };
            walk_failure(None, &core, Some(&seen), &root, record, None)
        };
        let mut first = record("check-20261030T081500Z", "abc");
        let failure = refused(&first);
        assert_eq!(failure.next_action.as_str(), NEXT);
        first.failure = Some(failure);
        first.save(&root).unwrap();
        assert_eq!(
            refused(&record("check-20261030T082000Z", "abc")).next_action.as_str(),
            format!("{NEXT} The same failure was recorded in run check-20261030T081500Z.")
        );
        let _ = std::fs::remove_dir_all(root);
    }

    // Intent of the Open link step: a link that the app dropped shows only at the next line, so that line's advice names it.
    #[test]
    fn a_line_that_fails_right_after_a_passed_link_line_names_the_link() {
        const NOTE: &str = "The app may have ignored the link on line 2. An app can drop a link that arrives while it is still loading. If line 2 ran on a loading screen, put Wait for \"<text or testID of the ready screen>\" before it and re-run. Otherwise check the app's link handling.";
        let row = |line: u64, outcome: &str| {
            json!({ "block": "b", "origin": "plan", "line": line, "attempt": 1, "kind": "step",
                "resolvedBy": "exact", "t": 0, "outcome": outcome })
        };
        let link = || {
            let mut row = row(2, "pass");
            row["link"] = json!({ "start": "open", "prompt": "none" });
            row
        };
        let advice = |steps: Vec<Value>, step: u64, subreason: &str, code: FailureCode| {
            let ledger: core::Ledger = serde_json::from_value(json!({
                "verdict": "FAIL", "path": "walk", "blocks": [], "steps": steps,
                "jev": { "calls": 0, "medianMs": 0 },
                "llmTurns": 0, "escapes": 0, "recoveries": 0,
                "failure": { "step": step, "seen": "TARGET_WAIT_TIMEOUT: not observed", "subreason": subreason }
            }))
            .unwrap();
            let core = || Failure::new("walk", code, "line failed", "read the report, then re-run");
            let failure = walk_failure(
                None,
                &core,
                ledger.failure.as_ref(),
                Path::new("/nonexistent-qaren-runs"),
                &record("check-20261030T090000Z", "abc"),
                None,
            );
            with_link_note(failure, &ledger).next_action.to_string()
        };
        let failed = FailureCode::PlanStepFailed;
        assert_eq!(
            advice(vec![link(), row(3, "fail"), row(3, "fail")], 3, "absent", failed),
            format!("read the report, then re-run. {NOTE}")
        );
        let start = advice(vec![link(), row(4, "fail")], 4, "absent", FailureCode::BlockStartMissing);
        assert!(start.ends_with(NOTE), "{start}");
        for steps in [
            vec![link(), row(3, "pass"), row(4, "fail")],
            vec![row(1, "pass"), row(4, "fail")],
        ] {
            let other = advice(steps, 4, "absent", failed);
            assert!(!other.contains("ignored the link"), "{other}");
        }
        for subreason in [
            "duplicate-id",
            "app-alert-in-front",
            "system-dialog-in-front",
            "previous-plan-press",
        ] {
            let named = advice(vec![link(), row(3, "fail")], 3, subreason, failed);
            assert!(!named.contains("ignored the link"), "{subreason}: {named}");
        }
    }

    #[test]
    fn a_cli_owned_failure_keeps_its_own_guidance_over_the_step_suggestion() {
        let drift = Failure::new(
            "verify",
            FailureCode::CandidateDrifted,
            "the candidate changed during the walk",
            "re-run the check against an unchanged candidate",
        );
        let failure = walk_failure(
            Some(drift),
            &|| unreachable!("a CLI-owned failure supersedes the walk verdict"),
            Some(&ledger_failure(screen())),
            Path::new("/nonexistent-qaren-runs"),
            &record("check-20261030T090000Z", "abc"),
            None,
        );
        assert_eq!(failure.code, FailureCode::CandidateDrifted);
        assert_eq!(
            failure.next_action.as_str(),
            "re-run the check against an unchanged candidate"
        );
        assert!(failure.screen.is_none() && failure.suggestion.is_none());
    }

    #[test]
    fn a_saved_plan_flagged_broken_is_still_the_same_failure_on_rerun() {
        let plan = "## Save\n\n1. Tap \"Submit\"\n";
        let flagged = format!("<!-- qaren:broken ios -->\n{plan}");
        let root = runs_root("repeat-flagged");
        let identify = |record: &mut RunRecord, text: &str| {
            let (sha, markers) = plan_identity(text);
            record.plan_sha256 = Some(sha);
            record.plan_marker_lines = Some(markers);
        };
        let mut first = record("check-20261030T081500Z", "abc");
        identify(&mut first, plan);
        first.failure = Some(step_failure(&ledger_failure(screen())));
        first.save(&root).unwrap();
        // The flag prepends one marker line, so the same step is now on the next physical line.
        let mut current = record("check-20261030T082000Z", "abc");
        identify(&mut current, &flagged);
        assert_eq!(current.plan_sha256, first.plan_sha256);
        let mut seen = ledger_failure(screen());
        seen.step = 3;
        let failure = walk_failure(
            None,
            &|| plan_step_failure(Some(&seen)),
            Some(&seen),
            &root,
            &current,
            None,
        );
        assert_eq!(failure.step, Some(3));
        assert_eq!(
            failure.repeat.as_ref().unwrap().previous_run_id,
            "check-20261030T081500Z"
        );
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn runner_recovery_preserves_target_guidance_in_both_next_actions() {
        let mut record = record("check-1", "abc");
        record.resources.runner_cleanup_cause = Some(crate::failure::RecoveryReason::StorageFailed);
        let recovery = "Check that this run's record storage is writable, restore it if needed, then rerun qaren cleanup check-1 --json once; do not remove its lease manually.";
        for (suggestion, repeat, guidance) in [
            (true, false, "insert the missing step before line 2"),
            (false, true, "same failure, plan unchanged"),
            (false, false, "fix the plan"),
        ] {
            let mut failure = Failure::new("walk", FailureCode::PlanStepFailed, "line 2", guidance);
            if suggestion {
                failure.suggestion = Some(OutputText::from_output(guidance));
            }
            if repeat {
                failure.repeat = Some(Repeat {
                    previous_run_id: "check-0".into(),
                    count: 2,
                    same_recorded_revision: true,
                    passed_since: None,
                });
            }
            let mut receipt = Receipt::new(
                "check",
                &record.run_id,
                ReceiptResult::Fail,
                "cleaned",
                "2026-10-30T08:15:00Z".into(),
            );
            receipt.failure = Some(failure);
            crate::commands::cleanup::project_runner_recovery(&mut receipt, &record);
            let expected = if suggestion || repeat {
                format!("{recovery}; then {guidance}")
            } else {
                recovery.to_string()
            };
            assert_eq!(receipt.next_action, expected);
            let failure = receipt.failure.unwrap();
            assert_eq!(failure.next_action.as_str(), expected);
            assert_eq!(failure.code, FailureCode::PlanStepFailed);
            assert_eq!(failure.suggestion.is_some(), suggestion);
            assert_eq!(failure.repeat.is_some(), repeat);
            assert_eq!(
                receipt.recovery.unwrap().key.as_deref(),
                Some("ios_runner_cleanup")
            );
        }
    }

    #[test]
    fn an_unclean_teardown_puts_cleanup_first_and_keeps_the_target_guidance() {
        let cleanup = "qaren cleanup check-1 --json";
        let failure = step_failure(&ledger_failure(screen()));
        assert_eq!(
            cleanup_first(cleanup, &failure),
            format!("{cleanup}; then {}", failure.next_action.as_str())
        );
        assert!(cleanup_first(cleanup, &failure).contains("the target of line 2"));
        let plain = Failure::new(
            "walk",
            FailureCode::PlanStepFailed,
            "line 1",
            "fix the plan",
        );
        assert_eq!(cleanup_first(cleanup, &plain), cleanup);
        let unavailable = Failure::candidate_unavailable("verify");
        assert_eq!(
            cleanup_first(cleanup, &unavailable),
            format!("{cleanup}; then {}", unavailable.next_action.as_str())
        );
        let ipv6_only = Failure::new(
            "build",
            FailureCode::MetroBindIpv6Only,
            "Metro answered on [::1]:8081",
            "check the DNS order",
        );
        assert_eq!(
            cleanup_first(cleanup, &ipv6_only),
            format!("{cleanup}; then check the DNS order")
        );
    }

    #[test]
    fn a_different_recorded_revision_is_no_repeat() {
        let root = runs_root("repeat-revision");
        save_failed(&root, "check-20261030T081500Z", "abc");
        let current = record("check-20261030T082000Z", "def");
        let failure = step_failure(&ledger_failure(screen()));
        assert!(repeat_of(&root, &current, &failure).is_none());
        let _ = std::fs::remove_dir_all(root);
    }

    const MODE: &str = "This run used --installed-app: QaReN read the native screen only. A target must carry an accessibility identifier (testID) or an exact visible label; a control known only to React is not found, a name shared by a labelled container of unproven role and a control inside it is ambiguous, and an unplanned app screen or login wall is not handled (add those steps to the plan). Quote the control's own testID, or run without --installed-app.";
    const GENERAL: &str = "read the report, fix the app or the plan, then re-run";

    fn installed_failure(seen: &core::LedgerFailure, root: &Path, run_id: &str) -> Failure {
        walk_failure(
            None,
            &|| plan_step_failure(Some(seen)),
            Some(seen),
            root,
            &record(run_id, "abc"),
            Some(INSTALLED_APP_STEP),
        )
    }

    fn unsuggested(subreason: &str) -> core::LedgerFailure {
        let mut seen = ledger_failure(screen());
        seen.suggestion = None;
        seen.subreason = Some(subreason.into());
        seen
    }

    #[test]
    fn app_alert_wait_preserves_its_retry_condition_on_a_repeat() {
        let next = "QaReN can retry the Wait once the app closes its alert and the target is visible.";
        let seen: core::LedgerFailure = serde_json::from_value(json!({
            "step": 2,
            "seen": "a native alert from the app is in front",
            "subreason": "app-alert-in-front",
            "suggestion": next,
        }))
        .unwrap();
        let failure = step_failure(&seen);
        assert_eq!(failure.code, FailureCode::PlanStepFailed);
        assert_eq!(failure.subreason.as_deref(), Some("app-alert-in-front"));
        assert_eq!(failure.next_action.as_str(), next);
        assert_eq!(failure.detail.as_str(), "line 2: a native alert from the app is in front");
        assert!(failure.screen.is_none());
        let wire = serde_json::to_value(&failure).unwrap();
        assert_eq!(wire["code"], "PLAN_STEP_FAILED");
        assert_eq!(wire["subreason"], "app-alert-in-front");
        assert_eq!(wire["next_action"], next);
        let repeat = Repeat {
            previous_run_id: "check-20261030T080000Z".into(),
            count: 1,
            same_recorded_revision: true,
            passed_since: None,
        };
        assert_eq!(
            repeat_note(&failure, &repeat),
            format!(
                "{next} The same failure was recorded in run {}.",
                repeat.previous_run_id
            )
        );
    }

    #[test]
    fn an_unanswered_app_alert_carries_its_value_free_facts_into_the_receipt() {
        let seen: core::LedgerFailure = serde_json::from_value(json!({
            "step": 4,
            "seen": "APP_ALERT_UNANSWERED: the app's own alert is in front",
            "subreason": "app-alert-unanswered",
            "suggestion": "Tap the alert button you intend by its quoted label.",
            "appAlert": {"kind": "alert", "actions": 2, "missing": ["single-action", "a-newer-gap"]},
        }))
        .unwrap();
        let failure = step_failure(&seen);
        assert_eq!(failure.subreason.as_deref(), Some("app-alert-unanswered"));
        let wire = serde_json::to_value(&failure).unwrap();
        assert_eq!(
            wire["app_alert"],
            json!({"kind": "alert", "actions": 2, "missing": ["single-action"]})
        );
        let malformed: core::LedgerFailure = serde_json::from_value(json!({
            "step": 4,
            "seen": "APP_ALERT_UNANSWERED",
            "subreason": "app-alert-unanswered",
            "appAlert": {"kind": "a-window"},
        }))
        .unwrap();
        assert!(malformed.app_alert.is_none());
        assert!(step_failure(&malformed).app_alert.is_none());
    }

    #[test]
    fn an_installed_app_step_failure_names_the_mode_after_the_general_line() {
        let failure = installed_failure(
            &unsuggested("absent"),
            Path::new("/nonexistent-qaren-runs"),
            "check-20261030T090000Z",
        );
        let expected = format!("{GENERAL}. {MODE}");
        assert_eq!(failure.code, FailureCode::PlanStepFailed);
        assert_eq!(failure.next_action.as_str(), expected);
        assert_eq!(failure.suggestion.as_deref(), Some(expected.as_str()));
        assert!(failure.repeat.is_none());
    }

    #[test]
    fn an_installed_app_step_failure_names_the_mode_after_the_ledger_suggestion() {
        let seen = ledger_failure(screen());
        let failure = installed_failure(
            &seen,
            Path::new("/nonexistent-qaren-runs"),
            "check-20261030T090000Z",
        );
        let expected = format!("{}. {MODE}", seen.suggestion.as_deref().unwrap());
        assert_eq!(failure.next_action.as_str(), expected);
        assert_eq!(failure.suggestion.as_deref(), Some(expected.as_str()));
    }

    #[test]
    fn an_installed_app_step_failure_does_not_double_a_suggestion_s_closing_period() {
        let mut seen = ledger_failure(screen());
        seen.suggestion = Some(OutputText::from_output(
            "Add a step after line 1: Tap \"Don't Allow\".",
        ));
        let failure = installed_failure(
            &seen,
            Path::new("/nonexistent-qaren-runs"),
            "check-20261030T090000Z",
        );
        let expected = format!("Add a step after line 1: Tap \"Don't Allow\". {MODE}");
        assert_eq!(failure.next_action.as_str(), expected);
        assert_eq!(failure.suggestion.as_deref(), Some(expected.as_str()));
    }

    #[test]
    fn a_repeated_installed_app_step_failure_keeps_the_same_failure_note_around_the_mode() {
        for (subreason, name) in [("absent", "d1"), ("evidence-incomplete", "d2")] {
            let root = runs_root(&format!("repeat-installed-{name}"));
            let seen = unsuggested(subreason);
            let mut earlier = record("check-20261030T081500Z", "abc");
            earlier.failure = Some(installed_failure(&seen, &root, &earlier.run_id));
            earlier.save(&root).unwrap();
            let failure = installed_failure(&seen, &root, "check-20261030T082000Z");
            let mode = format!("{GENERAL}. {MODE}");
            assert_eq!(
                failure.repeat.as_ref().unwrap().previous_run_id,
                "check-20261030T081500Z",
                "{name}"
            );
            assert_eq!(failure.suggestion.as_deref(), Some(mode.as_str()), "{name}");
            let next = failure.next_action.as_str();
            if subreason == "absent" {
                assert!(next.starts_with("same failure, plan unchanged"), "{next}");
                assert!(next.ends_with(MODE), "{next}");
            } else {
                assert_eq!(
                    next,
                    format!("{mode}; the same failure was recorded in run check-20261030T081500Z")
                );
            }
            let _ = std::fs::remove_dir_all(root);
        }
    }

    #[test]
    fn installed_app_leaves_a_previous_press_and_a_cli_owned_failure_without_the_mode() {
        let pressed = installed_failure(
            &unsuggested(PREVIOUS_PLAN_PRESS),
            Path::new("/nonexistent-qaren-runs"),
            "check-20261030T090000Z",
        );
        assert_eq!(pressed.next_action.as_str(), "inspect_last_observed_screen");
        assert!(pressed.suggestion.is_none());
        for cli in [
            Failure::new("verify", FailureCode::CandidateDrifted, "drifted", "re-run"),
            Failure::new(
                "walk",
                FailureCode::WalkDeadlineExceeded,
                "deadline",
                "raise the budget",
            ),
        ] {
            let own = cli.next_action.as_str().to_string();
            let kept = walk_failure(
                Some(cli),
                &|| unreachable!("a CLI-owned failure supersedes the walk verdict"),
                Some(&ledger_failure(screen())),
                Path::new("/nonexistent-qaren-runs"),
                &record("check-20261030T090000Z", "abc"),
                Some(INSTALLED_APP_STEP),
            );
            assert_eq!(kept.next_action.as_str(), own);
            assert!(kept.suggestion.is_none());
        }
    }
}

#[cfg(test)]
mod uncertain_reason_tests {
    use super::*;
    use serde_json::json;

    const WORDS: [(&str, &str); 7] = [
        ("keyboard-visible", "The device runner refused the tap because of the on-screen keyboard"),
        ("alert-blocked", "An app alert was open over the gesture point and the device runner did not perform the drag"),
        ("dispatch-unconfirmed", "QaReN could not confirm the outcome of the action"),
        ("context-unverified", "QaReN could no longer validate the dispatch context after the action was authorized"),
        ("deadline-expired", "The time allowed for the action ran out after it was authorized"),
        ("scroll-unverified", "A scroll towards the target was not confirmed and the capture after it could not be used"),
        ("unknown", "QaReN recorded no classified reason for the uncertain outcome"),
    ];
    const GENERIC: &str = "read the report, fix the app or the plan, then re-run";

    fn seen(subreason: &str) -> core::LedgerFailure {
        serde_json::from_value(json!({
            "step": 7,
            "seen": "ACTION_OUTCOME_UNCERTAIN; last observed on screen: PRIVATE-screen-label private-canary",
            "subreason": subreason,
        }))
        .unwrap()
    }

    fn record(run_id: &str, platform: &str) -> RunRecord {
        serde_json::from_value(json!({
            "schema": RUN_SCHEMA, "run_id": run_id, "created_at": "2026-10-30T08:15:00Z",
            "scenario": {"schema": "qaren/1", "name": "test", "platform": platform,
                "candidate": {"project_root": ".", "app_id": "test", "revision": "HEAD"}},
            "scenario_path": "scenario.yaml", "scenario_sha256": "0", "plan_sha256": "plan",
            "candidate": {"repo_root": ".", "project_root": ".", "app_id": "test",
                "git_sha": "abc", "git_dirty": false, "lockfile_sha256": null},
            "phase": "cleaned", "prepare": null
        }))
        .unwrap()
    }

    fn walk(
        seen: &core::LedgerFailure,
        root: &Path,
        record: &RunRecord,
        installed: bool,
    ) -> Failure {
        walk_failure(
            None,
            &|| plan_step_failure(Some(seen)),
            Some(seen),
            root,
            record,
            installed.then_some(INSTALLED_APP_STEP),
        )
    }

    fn runs_root(name: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!("qaren-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        root
    }

    #[test]
    fn l1_each_reason_stands_in_front_of_the_usual_next_action() {
        let none = Path::new("/nonexistent-qaren-runs");
        for (word, words) in WORDS {
            for platform in ["ios", "android"] {
                let failure = walk(&seen(word), none, &record("check-1", platform), false);
                assert_eq!(failure.code, FailureCode::PlanStepFailed);
                assert_eq!(failure.step, Some(7));
                assert_eq!(failure.subreason.as_deref(), Some(word));
                assert!(failure.suggestion.is_none() && failure.repeat.is_none());
                assert!(failure.recovery.is_none());
                assert_eq!(failure.next_action.as_str(), format!("{words}; {GENERIC}"));
            }
            // --installed-app adds no sentence to an uncertain step: its target advice ends in a re-run.
            let installed = walk(&seen(word), none, &record("check-1", "ios"), true);
            assert_eq!(installed.next_action.as_str(), format!("{words}; {GENERIC}"));
            assert!(installed.suggestion.is_none());
            assert!(installed.recovery.is_none() && installed.repeat.is_none());
        }
        for word in ["absent", "gremlins"] {
            let failure = walk(&seen(word), none, &record("check-1", "ios"), false);
            assert_eq!(failure.next_action.as_str(), GENERIC);
        }
        let refused = walk_failure(
            None,
            &|| {
                Failure::new(
                    "walk",
                    FailureCode::CoreRefused,
                    "refused",
                    "follow the refusal",
                )
            },
            Some(&seen("unknown")),
            none,
            &record("check-1", "ios"),
            None,
        );
        assert_eq!(refused.next_action.as_str(), "follow the refusal");
    }

    #[test]
    fn l2_an_identical_earlier_uncertain_failure_is_not_a_repeat() {
        let root = runs_root("uncertain-repeat");
        let seen = seen("dispatch-unconfirmed");
        let mut first = record("check-20261030T081500Z", "ios");
        let failure = walk(&seen, &root, &first, false);
        let fixed = failure.next_action.as_str().to_string();
        first.failure = Some(failure);
        first.save(&root).unwrap();
        let again = walk(
            &seen,
            &root,
            &record("check-20261030T082000Z", "ios"),
            false,
        );
        assert!(again.repeat.is_none());
        assert_eq!(again.next_action.as_str(), fixed);
        assert_eq!(
            fixed,
            format!("QaReN could not confirm the outcome of the action; {GENERIC}")
        );
        // A target-class failure on the same records still repeats.
        let mut absent = record("check-20261030T083000Z", "ios");
        let target = super::uncertain_reason_tests::seen("absent");
        absent.failure = Some(walk(&target, &root, &absent, false));
        absent.save(&root).unwrap();
        assert!(walk(
            &target,
            &root,
            &record("check-20261030T084000Z", "ios"),
            false
        )
        .repeat
        .is_some());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn l3_a_ledger_suggestion_stays_the_suggestion_and_follows_the_reason() {
        let suggestion = "line 12 targets this control; if the interruption is optional, move that step before line 7 or remove it";
        let mut seen = seen("dispatch-unconfirmed");
        seen.suggestion = Some(OutputText::from_output(suggestion));
        let failure = walk(
            &seen,
            Path::new("/nonexistent-qaren-runs"),
            &record("check-1", "ios"),
            false,
        );
        assert_eq!(failure.suggestion.as_deref(), Some(suggestion));
        assert_eq!(
            failure.next_action.as_str(),
            format!("QaReN could not confirm the outcome of the action; {suggestion}")
        );
    }

    #[test]
    fn keyboard_hide_uncertain_words_name_hide_not_a_tap() {
        let none = Path::new("/nonexistent-qaren-runs");
        let hide = |subreason: &str| -> core::LedgerFailure {
            serde_json::from_value(json!({
                "step": 7,
                "seen": "ACTION_OUTCOME_UNCERTAIN: Hide the keyboard may have acted, and the keyboard was not proven hidden afterwards",
                "subreason": subreason,
                "cause": "keyboard_hide",
            }))
            .unwrap()
        };
        for (subreason, words) in [
            ("keyboard-visible", "Hide the keyboard may have acted, and the keyboard was still shown afterwards"),
            ("deadline-expired", "Hide the keyboard may have acted, and the time allowed ran out before the keyboard was proven hidden"),
            ("context-unverified", "Hide the keyboard may have acted, and QaReN could no longer prove the same app in front afterwards"),
            ("app-process-changed", "Hide the keyboard may have acted, and the original app process changed or stopped"),
        ] {
            let record = record("check-1", "android");
            let failure = walk(&hide(subreason), none, &record, false);
            assert_eq!(failure.code, FailureCode::PlanStepFailed);
            assert_eq!(failure.step_cause, Some(core::StepCause::KeyboardHide));
            assert_eq!(failure.next_action.as_str(), format!("{words}; {GENERIC}"));
            let mut receipt = Receipt::new(
                "check",
                &record.run_id,
                ReceiptResult::Fail,
                "cleaned",
                "2026-10-30T08:15:00Z".into(),
            );
            let stored: Failure =
                serde_json::from_value(serde_json::to_value(&failure).unwrap()).unwrap();
            receipt.failure = Some(stored);
            settle_uncertain(&mut receipt, &Owed::read(&record, true));
            assert!(receipt.next_action.starts_with(&format!("{words}; ")), "{subreason}");
            assert!(!receipt.next_action.contains("tap"), "{subreason}");
        }
        // The same diagnostic on an earlier run must not turn uncertainty into repeat advice.
        let root = crate::test_tmp::TestDir::new("hide-repeat");
        let changed = hide("app-process-changed");
        let mut first = record("check-1", "android");
        first.failure = Some(walk(&changed, &root, &first, false));
        first.save(&root).unwrap();
        let next = record("check-2", "android");
        let failure = walk(&changed, &root, &next, false);
        assert!(failure.repeat.is_none());
        let mut receipt = Receipt::new("check", &next.run_id, ReceiptResult::Fail, "walking", next.created_at.clone());
        receipt.failure = Some(failure);
        settle_uncertain(&mut receipt, &Owed::read(&next, false));
        let advice = &receipt.next_action;
        let (before, after) = advice.split_once("qaren cleanup check-2 --json").unwrap();
        assert!(before.contains(crate::failure::UNCERTAIN_REVIEW));
        assert!(after.ends_with(crate::failure::UNCERTAIN_STOP));
        assert_eq!(receipt.failure.unwrap().next_action.as_str(), advice);
        assert!(receipt.recovery.unwrap().own_cleanup_required);
        for cause in [None, Some(core::StepCause::ScrollDispatchFailed)] {
            let mut other = hide("app-process-changed");
            other.cause = cause;
            assert_eq!(walk(&other, none, &next, false).next_action.as_str(), GENERIC);
        }
        // A scroll cause keeps the receipt exactly as before: no step cause, the shared words.
        let scroll: core::LedgerFailure = serde_json::from_value(json!({
            "step": 7, "seen": "x", "subreason": "keyboard-visible", "cause": "scroll_dispatch_failed",
        }))
        .unwrap();
        let failure = walk(&scroll, none, &record("check-1", "android"), false);
        assert_eq!(failure.step_cause, None);
        assert!(serde_json::to_value(&failure).unwrap().get("step_cause").is_none());
        assert_eq!(
            failure.next_action.as_str(),
            format!("The device runner refused the tap because of the on-screen keyboard; {GENERIC}")
        );
    }

    // A guard: it passes on the base. The receipt's cleanup rules treat this failure as they do today.
    #[test]
    fn l5_cleanup_and_runner_recovery_treat_the_failure_as_before() {
        let mut record = record("check-1", "ios");
        let none = Path::new("/nonexistent-qaren-runs");
        let failure = walk(&seen("dispatch-unconfirmed"), none, &record, false);
        let cleanup = "qaren cleanup check-1 --json";
        assert_eq!(cleanup_first(cleanup, &failure), cleanup);
        let retain = "Leave the process, device and lease untouched; report the missing ownership proof and request the owning run or device owner to resolve it.";
        record.resources.runner_cleanup_cause = Some(RecoveryReason::LeaseUnproven);
        let mut receipt = Receipt::new(
            "check",
            &record.run_id,
            ReceiptResult::Fail,
            "cleaned",
            "2026-10-30T08:15:00Z".into(),
        );
        receipt.failure = Some(failure);
        crate::commands::cleanup::project_runner_recovery(&mut receipt, &record);
        assert_eq!(receipt.next_action, retain);
        let failure = receipt.failure.unwrap();
        assert_eq!(failure.next_action.as_str(), retain);
        assert_eq!(failure.subreason.as_deref(), Some("dispatch-unconfirmed"));
        assert_eq!(
            receipt.recovery.unwrap().key.as_deref(),
            Some("ios_runner_cleanup")
        );
    }

    #[test]
    fn l4_no_input_value_or_screen_label_reaches_the_reason_or_the_next_action() {
        let inputs = std::sync::Arc::new(crate::redact::InputValues::from_values(vec![
            "private-canary".into(),
        ]));
        let record = record("check-1", "ios");
        let none = Path::new("/nonexistent-qaren-runs");
        crate::redact::with_input_scope(inputs, || {
            for (word, words) in WORDS {
                let failure = walk(&seen(word), none, &record, false);
                let before = serde_json::to_value(&failure).unwrap();
                let text = crate::redact::durable_json(&json!({ "failure": failure })).unwrap();
                assert!(!text.contains("private-canary"), "{text}");
                let after: Value = serde_json::from_str(&text).unwrap();
                for json in [&before, &after["failure"]] {
                    assert_eq!(json["subreason"], word);
                    assert_eq!(json["next_action"], format!("{words}; {GENERIC}"));
                    assert!(json.get("recovery").is_none());
                }
            }
        });
    }

    // AI-786: `back-left-app` is a plain step failure; the core's fixed next action is the receipt's,
    // no uncertain explanation, review or recovery is added, and it repeats like a target failure.
    const LEFT_SEEN: &str = "Back left the app: its window was no longer in front afterwards; front: launcher (com.google.android.apps.nexuslauncher); last observed on screen: PRIVATE-screen-label";
    const LEFT_NEXT: &str = "Back on this screen closes the app. Close it with its own control in the plan, or fix the app's Back handling.";

    fn left() -> core::LedgerFailure {
        serde_json::from_value(json!({
            "step": 2,
            "seen": LEFT_SEEN,
            "subreason": "back-left-app",
            "suggestion": LEFT_NEXT,
        }))
        .unwrap()
    }

    #[test]
    fn l9_back_left_app_is_a_plain_step_failure_with_its_fixed_next_action() {
        let none = Path::new("/nonexistent-qaren-runs");
        let record = record("check-1", "android");
        let failure = walk(&left(), none, &record, false);
        assert_eq!(failure.code, FailureCode::PlanStepFailed);
        assert_eq!(failure.step, Some(2));
        assert_eq!(failure.subreason.as_deref(), Some("back-left-app"));
        assert_eq!(failure.detail.as_str(), format!("line 2: {LEFT_SEEN}"));
        assert_eq!(failure.next_action.as_str(), LEFT_NEXT);
        assert_eq!(failure.suggestion.as_deref(), Some(LEFT_NEXT));
        assert!(failure.recovery.is_none() && failure.repeat.is_none());
        // The final writer of uncertain steps leaves it as it is.
        let mut receipt = Receipt::new(
            "check",
            &record.run_id,
            ReceiptResult::Fail,
            "cleaned",
            "2026-10-30T08:15:00Z".into(),
        );
        receipt.next_action = failure.next_action.to_string();
        receipt.failure = Some(failure);
        settle_uncertain(&mut receipt, &Owed::read(&record, true));
        assert_eq!(receipt.next_action, LEFT_NEXT);
        assert!(receipt.recovery.is_none());
        let failure = receipt.failure.unwrap();
        assert_eq!(failure.next_action.as_str(), LEFT_NEXT);
        assert!(failure.recovery.is_none());
    }

    #[test]
    fn l10_an_identical_earlier_back_left_app_is_a_repeat() {
        let root = runs_root("back-left-app-repeat");
        let mut first = record("check-20261030T081500Z", "android");
        first.failure = Some(walk(&left(), &root, &first, false));
        first.save(&root).unwrap();
        let again = walk(
            &left(),
            &root,
            &record("check-20261030T082000Z", "android"),
            false,
        );
        assert_eq!(again.subreason.as_deref(), Some("back-left-app"));
        assert!(again.repeat.is_some());
        assert!(again.next_action.as_str().contains(LEFT_NEXT));
        let _ = std::fs::remove_dir_all(root);
    }
}

// AI-703: the owner's whole table (names the new owner, so it builds only with the change).
#[cfg(test)]
mod uncertain_ladder_tests {
    use super::*;
    use crate::exec::{CmdOutput, MockRunner};
    use crate::failure::{Recovery, RecoveryAction};
    use crate::runrecord::Held;
    use crate::scenario::Platform;
    use serde_json::{json, Value};

    const DISPATCH: &str = "QaReN could not confirm the outcome of the action";
    const REVIEW: &str = "review any available evidence without repeating the action, starting with this run's report.";
    const HELD: &str = " This run recorded metro, simulator, device_lease for inspection; check qaren status check-1 for their current status.";
    const STOP: &str = " If you cannot establish whether the action took effect, leave the outcome unresolved and stop.";
    // The owed cleanup's sentences, written out in full for each condition.
    const CLEANUP: &str = "After reviewing the evidence, run qaren cleanup check-1 --json. It attempts to release this run's recorded resources.";
    const HELD_CLEANUP: &str = "After reviewing the evidence, and only with the user's OK to end the hold and the inspection it keeps open, run qaren cleanup check-1 --json. It attempts to release this run's recorded resources.";
    const STORAGE_CLEANUP: &str = "After reviewing the evidence, check that this run's record storage is writable, restore it if needed, then run qaren cleanup check-1 --json once; do not remove its lease manually. It attempts to release this run's recorded resources.";
    const RESULT: &str = " Check the cleanup receipt for the result.";
    const ENDS_HOLD: &str = " It may end the hold.";
    const LOCK: &str = " It may release the build lock that teardown did not release.";
    const WORKTREE: &str = " It may remove this run's PR worktree with any files in it.";
    const SIM_STOP: &str = " It may shut the simulator down and remove its log store, as --shutdown-device-on-exit asked.";
    const RETAIN: &str = "leave the process, device and lease untouched. Report the recorded runner cleanup reason to the run or device owner.";
    const NOT_SELECTED: [&str; 5] = [
        "not selected: a cleanup retry after the recorded driver exits",
        "not selected: an immediate cleanup of this run's runner",
        "not selected: a shutdown of this run's simulator",
        "not selected: a native rebuild, which cannot clear a surviving runner process",
        "not selected: cleanup and a fresh qaren prepare; a new qaren check or qaren pr starts the plan from its first step and can repeat an action that already took effect",
    ];
    const OWNERSHIP: &str = "line 4 targets this control; if the interruption is optional, move that step before line 2 or remove it";
    const LABEL: &str = "tap PRIVATE-label again";
    const LSTART: &str = "Mon Nov 24 08:00:00 2026";
    const UDID: &str = "8F1C2A34-5B6D-4E7F-8091-A2B3C4D5E6F7";
    // The runner test command production records (tests/orphaned_runner_cleanup.rs argv shape): it names this simulator.
    const DRIVER_COMMAND: &str = "/Applications/Xcode.app/Contents/Developer/usr/bin/xcodebuild test-without-building -project /private/runtime/QarenIosRunner/QarenIosRunner.xcodeproj -scheme QarenIosRunner -destination platform=iOS Simulator,id=8F1C2A34-5B6D-4E7F-8091-A2B3C4D5E6F7 -derivedDataPath /private/derived data -only-testing:QarenIosRunnerUITests/QarenIosRunnerTests/testCommand";

    fn seen(subreason: &str) -> core::LedgerFailure {
        serde_json::from_value(json!({
            "step": 7,
            "seen": "ACTION_OUTCOME_UNCERTAIN; last observed on screen: PRIVATE-screen-label",
            "subreason": subreason,
        }))
        .unwrap()
    }

    fn record() -> RunRecord {
        record_on("ios", "walking")
    }

    fn record_on(platform: &str, phase: &str) -> RunRecord {
        serde_json::from_value(json!({
            "schema": RUN_SCHEMA, "run_id": "check-1", "created_at": "2026-11-24T08:15:00Z",
            "scenario": {"schema": "qaren/1", "name": "test", "platform": platform,
                "candidate": {"project_root": ".", "app_id": "test", "revision": "HEAD"}},
            "scenario_path": "scenario.yaml", "scenario_sha256": "0", "plan_sha256": "plan",
            "candidate": {"repo_root": ".", "project_root": ".", "app_id": "test",
                "git_sha": "abc", "git_dirty": false, "lockfile_sha256": null},
            "phase": phase, "prepare": null
        }))
        .unwrap()
    }

    // A runs directory whose path trips the private-key rule: the owner must never interpolate it.
    fn runs_root(name: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!("qaren-private key-ai703-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        root
    }

    // What a run's record still holds after teardown. `clean` is teardown's all_clean: the record is saved in phase
    // `cleaned` when it is true and stays `walking` otherwise (run.rs:1799-1803).
    #[derive(Clone, Copy, Default)]
    struct Kept {
        android: bool,
        clean: bool,
        simulator: bool,
        lease: bool,
        metro: bool,
        held: bool,
        lock: bool,
        worktree: bool,
        stop: bool,
        driver: bool,
        runner_host: bool,
    }

    // The record a check or pr run leaves after teardown, built with production's own helpers where one exists: a
    // borrowed device (run.rs:750), a canonical simulator identity, the lease from lease::acquire (its lock exists on
    // disk), the runner driver admitted by run::runner_driver, the worktree at worktree::pr_worktree_path, the hold's
    // retained list by teardown's own rule (run.rs:3036-3052). Saved and loaded back through the record-load checks.
    fn final_record(root: &Path, kept: Kept) -> RunRecord {
        let run_dir = RunRecord::run_dir(root, "check-1");
        let (platform, device) = if kept.android { (Platform::Android, "emulator-5554") } else { (Platform::Ios, UDID) };
        let mut resources = json!({"device_borrowed": true});
        if kept.android {
            // The borrowed emulator and its adb route, as the run records them (run.rs:763-792) and teardown keeps them.
            resources["adb_path"] = "/sdk/platform-tools/adb".into();
            resources["adb_local_serial"] = device.into();
            resources["android_emulator"] = json!({"serial": device, "avd": "Pixel_9_API_35", "server_port": 5037,
                "api_level": 35, "abi": "arm64-v8a"});
        }
        if kept.simulator {
            resources["ios_simulator"] = json!({"udid": UDID, "name": "iPhone 17",
                "device_type": "com.apple.CoreSimulator.SimDeviceType.iPhone-17",
                "runtime": "com.apple.CoreSimulator.SimRuntime.iOS-26-0"});
        }
        if kept.metro {
            // Prepare refuses a Metro whose identity it could not capture, so a recorded Metro always has one.
            let mut mock = MockRunner::new();
            mock.expect_run("lstart=", CmdOutput::success(LSTART));
            mock.expect_run("command=", CmdOutput::success("node /repo/test-app/node_modules/.bin/expo start --port 8081"));
            let identity = capture_pid_identity(&mut mock, 6000).unwrap();
            resources["metro"] = json!({"port": 8081, "endpoint": "http://127.0.0.1:8081",
                "spawned": {"pid": 6000, "pgid": 6000}, "identity": identity, "log": run_dir.join("logs/metro.log")});
        }
        if kept.lock {
            resources["build_lock"] = json!({"lock_dir": root.join("locks/android-build"), "holder": "qaren-check-1"});
        }
        if kept.worktree {
            resources["pr_worktree"] = json!({"repo_root": "/repo", "path": worktree::pr_worktree_path(&run_dir)});
        }
        if kept.stop {
            resources["borrowed_ios_stop"] = "pending".into();
            resources["clear_log_on_stop"] = true.into();
        }
        if kept.runner_host {
            resources["runner_host"] = json!({"udid": UDID,
                "bundle_ids": [ios::RUNNER_HOST_BUNDLE_ID, ios::RUNNER_TEST_HOST_BUNDLE_ID]});
        }
        let mut record = record_on(if kept.android { "android" } else { "ios" }, if kept.clean { "cleaned" } else { "walking" });
        record.resources = serde_json::from_value(resources).unwrap();
        if kept.lease {
            let lease = crate::lease::acquire(&mut MockRunner::new(), &root.join("locks"), platform, device, "check-1", None);
            record.resources.lease = Some(lease.unwrap());
        }
        if kept.driver {
            let mut mock = MockRunner::new();
            mock.expect_run("pgid=", CmdOutput::success("7000\n"));
            mock.expect_run("lstart=", CmdOutput::success(LSTART));
            mock.expect_run("command=", CmdOutput::success(DRIVER_COMMAND));
            record.resources.runner_drivers.push(runner_driver(&mut mock, 7000, UDID).unwrap());
            assert_eq!(mock.remaining(), 0);
        }
        if kept.held {
            let r = &record.resources;
            let retained = [("metro", r.metro.is_some()), ("simulator", r.ios_simulator.is_some()), ("device_lease", r.lease.is_some())];
            record.held = Some(Held {
                since: "2026-11-24T08:15:00Z".into(),
                reason: HOLD_REASON.into(),
                retained: retained.into_iter().filter(|(_, k)| *k).map(|(n, _)| n.to_string()).collect(),
            });
        }
        record.save(root).unwrap();
        RunRecord::load(root, "check-1").unwrap()
    }

    fn failure(suggestion: Option<&str>) -> Failure {
        let mut seen = seen("dispatch-unconfirmed");
        seen.suggestion = suggestion.map(OutputText::from_output);
        walk_failure(
            None,
            &|| plan_step_failure(Some(&seen)),
            Some(&seen),
            Path::new("/nonexistent-qaren-runs"),
            &record(),
            None,
        )
    }

    // The three process probes graceful runner cleanup reads, in its order (cleanup/runner.rs graceful_inner).
    fn group(mock: &mut MockRunner, present: bool) {
        let rows = if present { "1 1 S\n7000 7000 S\n7001 7000 S\n" } else { "1 1 S\n" };
        mock.expect_run("ps -A", CmdOutput::success(rows));
    }
    fn alive(mock: &mut MockRunner) {
        mock.expect_run("lstart=", CmdOutput::success(LSTART));
        mock.expect_run("stat=", CmdOutput::success("S"));
    }
    // A matching driver gets INT (identity probed twice: liveness, then birth).
    fn signalled(mock: &mut MockRunner) {
        group(mock, true);
        alive(mock);
        alive(mock);
        mock.expect_run("/bin/kill -INT -- 7000", CmdOutput::success(""));
    }

    #[derive(Clone, Copy, Debug)]
    enum Driver {
        // INT sent, the group stays and the leader dies: a per-driver reason, no top-level cause.
        GroupRemaining,
        // The group inventory cannot be read: a per-driver reason, no signal.
        InventoryUnknown,
        // INT sent, the driver still runs after the bounded wait.
        GracefulPending,
        // The driver is gone, but saving its retirement fails: the top-level cause, the driver still recorded.
        StorageFailed,
        // No driver: the runner host is proven absent, but saving that fails (cleanup.rs:2167-2173).
        HostStorageFailed,
    }

    // Writers 1 and 2 for real, on the record the run's own graceful runner cleanup left; then the owner.
    fn runner_receipt(name: &str, kept: Kept, driver: Driver, suggestion: Option<&str>) -> (String, Value) {
        let root = runs_root(name);
        // The runner rows' records: an iOS run whose runner leg is unclean keeps its simulator and lease.
        let host_only = matches!(driver, Driver::HostStorageFailed);
        let kept = Kept { simulator: true, lease: true, metro: kept.metro || kept.held, driver: !host_only, runner_host: host_only, ..kept };
        let mut record = final_record(&root, kept);
        let mut mock = MockRunner::new();
        // A storage row saves under the record file itself, so the save cannot create its run directory.
        let storage = matches!(driver, Driver::StorageFailed | Driver::HostStorageFailed);
        let save_root = if storage { RunRecord::path(&root, "check-1") } else { root.clone() };
        match driver {
            Driver::GroupRemaining => {
                signalled(&mut mock);
                group(&mut mock, true);
                mock.expect_run("lstart=", CmdOutput::success(""));
            }
            Driver::InventoryUnknown => mock.expect_run("ps -A", CmdOutput::success("")),
            Driver::GracefulPending => {
                signalled(&mut mock);
                for _ in 0..30 {
                    group(&mut mock, true);
                    alive(&mut mock);
                }
            }
            Driver::StorageFailed => {
                group(&mut mock, false);
                mock.expect_run("lstart=", CmdOutput::success(""));
            }
            Driver::HostStorageFailed => {
                // The simulator is booted and shows no runner host: the host leg is clean, then its save fails.
                let devices = json!({"devices": {"com.apple.CoreSimulator.SimRuntime.iOS-26-0": [{"udid": UDID,
                    "name": "iPhone 17", "state": "Booted", "isAvailable": true,
                    "deviceTypeIdentifier": "com.apple.CoreSimulator.SimDeviceType.iPhone-17"}]}});
                mock.expect_run("simctl list devices -j", CmdOutput::success(&devices.to_string()));
                mock.expect_run(&format!("simctl spawn {UDID} launchctl list"),
                    CmdOutput::success("PID\tStatus\tLabel\n1\t0\tcom.apple.SpringBoard\n"));
            }
        }
        let outcome = if matches!(driver, Driver::HostStorageFailed) {
            crate::commands::cleanup::cleanup_runner_host(&mut mock, &mut record, &save_root, true).unwrap()
        } else {
            crate::commands::cleanup::cleanup_runner_drivers(&mut mock, &mut record, &save_root).unwrap()
        };
        assert!(!outcome.clean(), "{driver:?}");
        assert_eq!(mock.remaining(), 0, "{driver:?}");
        match driver {
            Driver::GroupRemaining | Driver::InventoryUnknown | Driver::GracefulPending => {
                let evidence = record.resources.runner_driver_cleanup.as_ref().unwrap();
                assert!(record.resources.runner_cleanup_cause.is_none(), "{driver:?}");
                let expected = match driver {
                    Driver::GroupRemaining => RecoveryReason::GroupRemaining,
                    Driver::InventoryUnknown => RecoveryReason::InventoryUnknown,
                    _ => RecoveryReason::GracefulPending,
                };
                assert_eq!(evidence.details.drivers[0].reason, Some(expected));
            }
            Driver::StorageFailed => {
                assert_eq!(record.resources.runner_cleanup_cause, Some(RecoveryReason::StorageFailed));
                assert_eq!(record.resources.runner_drivers.len(), 1);
            }
            Driver::HostStorageFailed => {
                assert_eq!(record.resources.runner_cleanup_cause, Some(RecoveryReason::StorageFailed));
                assert!(record.resources.runner_drivers.is_empty() && record.resources.runner_driver_cleanup.is_none());
            }
        }
        // The runner leg is unclean, so teardown's all_clean is false.
        let owed = Owed::read(&record, false);
        let mut runner = MockRunner::new();
        let ctx = Ctx {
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
            verb: "check",
            bundle_requests_at_launch: None,
            app_launched_ms: None,
            android_launch_url: None,
            manifest_warm: None,
            lane_owned: false,
            build_deadline_ms: None,
            build_limit: None,
            mock_launch: None,
            check_video: None,
            host_wait_ms: 0,
            continuation: None,
        };
        let mut receipt = finish_receipt(ctx, ReceiptResult::Fail, Some(failure(suggestion)));
        assert_eq!(receipt.recovery.as_ref().unwrap().key.as_deref(), Some("ios_runner_cleanup"));
        receipt.artifacts.insert("report".into(), RunRecord::run_dir(&root, "check-1").join("report.md"));
        settle_uncertain(&mut receipt, &owed);
        let _ = std::fs::remove_dir_all(&root);
        parts(&receipt)
    }

    // A receipt as finish_receipt, the artifacts and the unclean rule leave it (a stale top-level next action), then the owner.
    fn settled(failure: Failure, record: &RunRecord, all_clean: bool) -> Receipt {
        let mut receipt = Receipt::new("check", "check-1", ReceiptResult::Fail, "walking", "2026-11-24T08:15:00Z".into());
        receipt.held = record.held.clone();
        receipt.next_action = "stale".into();
        receipt.artifacts.insert("report".into(), PathBuf::from("/home/u/private key/runs/check-1/report.md"));
        receipt.artifacts.insert("ledger".into(), PathBuf::from("/home/u/private key/runs/check-1/ledger.json"));
        receipt.failure = Some(failure);
        settle_uncertain(&mut receipt, &Owed::read(record, all_clean));
        receipt
    }

    // Both next actions and both recovery copies, as stdout prints them; they are equal.
    fn parts(receipt: &Receipt) -> (String, Value) {
        let printed: Value = serde_json::from_str(&receipt.to_json()).unwrap();
        assert_eq!(printed["failure"]["recovery"], printed["recovery"]);
        assert_eq!(printed["failure"]["next_action"], printed["next_action"]);
        (printed["next_action"].as_str().unwrap().to_string(), printed["recovery"].clone())
    }

    fn banned(text: &str) {
        for banned in [
            "then re-run", "--installed-app", "ledger.json", "run again", "last observed screen", "PRIVATE", "line 4",
            "private key", "withheld", "stay held", "missing ownership proof", "continue to", "it can prove ownership",
            "reports anything left unresolved", "when you have finished",
        ] {
            assert!(!text.contains(banned), "{banned}: {text}");
        }
    }

    // The literal runner ladder: one selected rung (instruction, action, flags) or none, every other rung only described.
    fn runner_ladder(selected: Option<(u8, &str, &str, bool, bool)>) -> Value {
        let ladder: Vec<Value> = (1..=5u8)
            .map(|rung| match selected {
                Some((at, action, text, destroys, ok)) if at == rung => json!({"rung": rung, "applicable": true,
                    "destroys_state": destroys, "requires_user_ok": ok, "instruction": text, "action": action}),
                _ => json!({"rung": rung, "applicable": false, "destroys_state": false, "requires_user_ok": false,
                    "instruction": NOT_SELECTED[usize::from(rung) - 1]}),
            })
            .collect();
        Value::from(ladder)
    }

    #[test]
    fn press_retry_details_and_guidance_survive_the_final_receipt() {
        for reason in [
            "press-retry-screen-changed",
            "press-retry-target-changed",
            "press-retry-no-effect",
            "press-retry-keyboard-closed",
            "press-retry-evidence-unavailable",
        ] {
            let detail = "ACTION_OUTCOME_UNCERTAIN: No effect was observed within the window. The original action may have taken effect.";
            let seen: core::LedgerFailure = serde_json::from_value(json!({
                "step": 7, "seen": detail, "subreason": reason
            })).unwrap();
            for kept in [
                Kept { clean: true, ..Kept::default() },
                Kept { held: true, metro: true, simulator: true, lease: true, ..Kept::default() },
                Kept { android: true, metro: true, lease: true, ..Kept::default() },
            ] {
                let root = runs_root(reason);
                let record = final_record(&root, kept);
                let failure = walk_failure(None, &|| plan_step_failure(Some(&seen)), Some(&seen), &root, &record, None);
                let receipt = settled(failure, &record, kept.clean);
                let printed: Value = serde_json::from_str(&receipt.to_json()).unwrap();
                assert_eq!(printed["result"], "fail");
                assert_eq!(printed["failure"]["step"], 7);
                assert_eq!(printed["failure"]["detail"], format!("line 7: {detail}"));
                assert_eq!(printed["failure"]["subreason"], reason);
                let (next, recovery) = parts(&receipt);
                assert!(next.contains(REVIEW) && next.ends_with(STOP), "{next}");
                assert!(!next.contains("re-run"), "{next}");
                assert_eq!(next.contains("qaren cleanup"), !kept.clean);
                assert_eq!(recovery["own_cleanup_required"], !kept.clean);
                assert_eq!(recovery["ladder"].as_array().unwrap().len(), 5);
                let _ = std::fs::remove_dir_all(&root);
            }
        }
    }

    #[test]
    fn an_uncertain_tap_that_only_closes_the_keyboard_says_how_to_change_the_plan() {
        let next = |reason: &str, cause: Option<&str>, kept: Kept| {
            let seen: core::LedgerFailure = serde_json::from_value(json!({
                "step": 9, "seen": "ACTION_OUTCOME_UNCERTAIN: PRIVATE", "subreason": reason, "cause": cause, "suggestion": LABEL,
            })).unwrap();
            // The path trips the private-key rule, as runs_root's does.
            let root = crate::test_tmp::TestDir::new("qaren-private key-ai703-keyboard");
            let record = final_record(&root, kept);
            let failure = walk_failure(None, &|| plan_step_failure(Some(&seen)), Some(&seen), &root, &record, None);
            let (next, _) = parts(&settled(failure, &record, kept.clean));
            banned(&next);
            next
        };
        let clean = Kept { clean: true, ..Kept::default() };
        let unclean = Kept { lease: true, metro: true, simulator: true, ..Kept::default() };
        const STILL: &str = "No effect was observed within the window";
        const DELETE: &str = "if this line only closes the keyboard, delete it, or replace it with a Tap on plain text in the same scroll view, such as a heading, when the next step needs the keyboard closed. For this run, ";
        // The keyboard may have closed under a decline QaReN tapped for a check, so the advice names the line, not a Tap.
        const HEADING: &str = "before this line, add a Tap on plain text in the same scroll view, such as a heading. For this run, ";
        let closed_first = Some("keyboard_closed_first");
        assert_eq!(next("press-retry-no-effect", closed_first, clean), format!("{STILL}; {DELETE}{REVIEW}{STOP}"));
        assert_eq!(next("press-retry-no-effect", closed_first, unclean), format!("{STILL}; {DELETE}{REVIEW} {CLEANUP}{RESULT}{STOP}"));
        assert_eq!(next("press-retry-no-effect", None, clean), format!("{STILL}; {REVIEW}{STOP}"));
        assert_eq!(next("press-retry-no-effect", Some("scroll_dispatch_failed"), clean), format!("{STILL}; {REVIEW}{STOP}"));
        assert_eq!(
            next("press-retry-keyboard-closed", None, clean),
            format!("Only the keyboard closed, because the scroll view around the control takes the first touch while it is open; {HEADING}{REVIEW}{STOP}")
        );
        // The failed line is the login block's: "this line" alone would send the reader to the step it interrupted.
        const LOGIN: &str = "in the saved login block: ";
        let in_login = |cause: &str, reason: &str| next(reason, Some(cause), clean);
        assert_eq!(in_login("saved_login_keyboard_closed_first", "press-retry-no-effect"), format!("{STILL}; {LOGIN}{DELETE}{REVIEW}{STOP}"));
        assert!(in_login("saved_login", "press-retry-keyboard-closed").contains(&format!("; {LOGIN}{HEADING}{REVIEW}")));
        assert_eq!(in_login("saved_login", "press-retry-no-effect"), format!("{STILL}; {REVIEW}{STOP}"));
    }

    #[test]
    fn every_state_has_one_true_next_action_and_recovery() {
        let k = Kept::default();
        // An iOS check keeps its simulator identity; a held or unclean one keeps the lease; Metro stays when held or when
        // its group survived (U); the build lock is the Android case of F7; the worktree is an iOS pr run's.
        let ios = Kept { simulator: true, ..k };
        let held = Kept { lease: true, metro: true, held: true, ..ios };
        // (state, kept, next action, cleanup owed)
        let rows: Vec<(&str, Kept, String, bool)> = vec![
            ("C", Kept { clean: true, ..ios }, format!("{DISPATCH}; {REVIEW}{STOP}"), false),
            ("C+lock", Kept { android: true, clean: true, lock: true, ..k }, format!("{DISPATCH}; {REVIEW} {CLEANUP}{LOCK}{RESULT}{STOP}"), true),
            ("H", held, format!("{DISPATCH}; {REVIEW}{HELD} {HELD_CLEANUP}{ENDS_HOLD}{RESULT}{STOP}"), true),
            ("H+stop", Kept { stop: true, ..held }, format!("{DISPATCH}; {REVIEW}{HELD} {HELD_CLEANUP}{ENDS_HOLD}{SIM_STOP}{RESULT}{STOP}"), true),
            ("U", Kept { lease: true, metro: true, ..ios }, format!("{DISPATCH}; {REVIEW} {CLEANUP}{RESULT}{STOP}"), true),
            ("U+lock", Kept { android: true, lease: true, lock: true, ..k }, format!("{DISPATCH}; {REVIEW} {CLEANUP}{LOCK}{RESULT}{STOP}"), true),
            ("U+worktree", Kept { worktree: true, ..ios }, format!("{DISPATCH}; {REVIEW} {CLEANUP}{WORKTREE}{RESULT}{STOP}"), true),
            ("U+stop", Kept { lease: true, stop: true, ..ios }, format!("{DISPATCH}; {REVIEW} {CLEANUP}{SIM_STOP}{RESULT}{STOP}"), true),
        ];
        for (i, (state, kept, next, owed)) in rows.into_iter().enumerate() {
            let root = runs_root(&format!("state-{i}"));
            let record = final_record(&root, kept);
            assert_eq!(record.phase, if kept.clean { Phase::Cleaned } else { Phase::Walking }, "{state}");
            for suggestion in [None, Some(OWNERSHIP), Some(LABEL)] {
                let receipt = settled(failure(suggestion), &record, kept.clean);
                let (got, recovery) = parts(&receipt);
                assert_eq!(got, next, "{state} {suggestion:?}");
                banned(&got);
                assert_eq!(recovery["reason"], "action_outcome_uncertain", "{state}");
                assert!(recovery["next_rung"].is_null(), "{state}");
                assert_eq!(recovery["action"], "check_action_effect", "{state}");
                assert_eq!(recovery["automatic"], false, "{state}");
                assert_eq!(recovery["destroys_state"], false, "{state}");
                assert_eq!(recovery["requires_user_ok"], false, "{state}");
                assert_eq!(recovery["own_cleanup_required"], owed, "{state}");
                assert_eq!(recovery["own_run_id"], if owed { Value::from("check-1") } else { Value::Null }, "{state}");
                let ladder = recovery["ladder"].as_array().unwrap();
                assert_eq!(ladder.len(), 5, "{state}");
                for (i, rung) in ladder.iter().enumerate() {
                    assert_eq!(rung["rung"], i + 1, "{state}");
                    assert_eq!(rung["applicable"], false, "{state}");
                    assert_eq!(rung["destroys_state"], false, "{state}");
                    assert_eq!(rung["requires_user_ok"], false, "{state}");
                    assert!(rung["action"].is_null(), "{state}");
                    banned(rung["instruction"].as_str().unwrap());
                }
                assert!(ladder[0]["instruction"].as_str().unwrap().contains("a new qaren check or qaren pr starts the plan from its first step"));
                let last = ladder[4]["instruction"].as_str().unwrap();
                assert_eq!(last.contains("teardown was clean"), !owed, "{state}");
                assert_eq!(last.contains("separate obligation"), owed, "{state}");
                // The suggestion stays evidence in its own field and never enters the owned texts.
                assert_eq!(receipt.failure.as_ref().unwrap().suggestion.as_deref(), suggestion, "{state}");
                assert_eq!(receipt.failure.as_ref().unwrap().subreason.as_deref(), Some("dispatch-unconfirmed"));
            }
            let _ = std::fs::remove_dir_all(&root);
        }
    }

    #[test]
    fn a_missing_ledger_changes_nothing() {
        let root = runs_root("ledger");
        let record = final_record(&root, Kept { clean: true, simulator: true, ..Kept::default() });
        let written = settled(failure(None), &record, true);
        let mut receipt = Receipt::new("check", "check-1", ReceiptResult::Fail, "walking", "2026-11-24T08:15:00Z".into());
        receipt.next_action = "stale".into();
        receipt.outcomes.insert("ledger".into(), "could not persist /home/u/private key/runs/check-1/ledger.json: denied".into());
        receipt.artifacts.insert("report".into(), PathBuf::from("/home/u/private key/runs/check-1/report.md"));
        receipt.artifacts.insert("ledger".into(), PathBuf::from("/home/u/private key/runs/check-1/ledger.json"));
        receipt.failure = Some(failure(None));
        settle_uncertain(&mut receipt, &Owed::read(&record, true));
        assert_eq!(parts(&receipt), parts(&written));
        let _ = std::fs::remove_dir_all(&root);
    }

    // Runner recovery through the run's own graceful cleanup and the real writers: independent literal texts, every rung.
    #[test]
    fn runner_recovery_is_settled_whole_by_the_owner() {
        let k = Kept::default();
        for (i, suggestion) in [None, Some(OWNERSHIP), Some(LABEL)].into_iter().enumerate() {
            // Held, cleanup selected: ending the hold ends the inspection, so it is the user's OK, and the rung says so.
            let (next, recovery) = runner_receipt(&format!("held-pending-{i}"), Kept { held: true, ..k }, Driver::GracefulPending, suggestion);
            let step = "After reviewing the evidence, and only with the user's OK to end the hold and the inspection it keeps open, run qaren cleanup check-1 --json. It attempts to release this run's recorded resources. It may end the hold. Check the cleanup receipt for the result.";
            assert_eq!(next, format!("{DISPATCH}; {REVIEW}{HELD} {step}{STOP}"), "{suggestion:?}");
            assert_eq!(recovery, json!({"key": "ios_runner_cleanup", "reason": "graceful_pending", "next_rung": 2,
                "action": "cleanup_owned_runner", "automatic": false, "destroys_state": true, "requires_user_ok": true,
                "own_cleanup_required": true, "own_run_id": "check-1",
                "ladder": runner_ladder(Some((2, "cleanup_owned_runner", step, true, true)))}));

            // Unheld pr run with its worktree kept: cleanup removes the run's own files; no further OK. Unheld with a
            // pending exit stop: --shutdown-device-on-exit already authorized the shutdown and the log removal.
            for (name, kept, effect) in [("worktree", Kept { worktree: true, ..k }, WORKTREE), ("stop", Kept { stop: true, ..k }, SIM_STOP)] {
                let (next, recovery) = runner_receipt(&format!("{name}-{i}"), kept, Driver::GracefulPending, suggestion);
                let step = format!("{CLEANUP}{effect}{RESULT}");
                assert_eq!(next, format!("{DISPATCH}; {REVIEW} {step}{STOP}"), "{name}");
                assert_eq!(recovery["ladder"], runner_ladder(Some((2, "cleanup_owned_runner", &step, true, false))), "{name}");
                assert_eq!((recovery["destroys_state"].clone(), recovery["requires_user_ok"].clone()), (Value::from(true), Value::from(false)));
            }

            // Storage could not be saved, with a driver recorded (its retirement) or without one (the host's absence):
            // the storage check comes first, then one cleanup; nothing destroyed.
            for (j, driver) in [Driver::StorageFailed, Driver::HostStorageFailed].into_iter().enumerate() {
                let (next, recovery) = runner_receipt(&format!("storage-{i}-{j}"), k, driver, suggestion);
                let step = format!("{STORAGE_CLEANUP}{RESULT}");
                assert_eq!(next, format!("{DISPATCH}; {REVIEW} {step}{STOP}"), "{driver:?}");
                assert_eq!(recovery, json!({"key": "ios_runner_cleanup", "reason": "storage_failed", "next_rung": 1,
                    "action": "repair_record_storage", "automatic": false, "destroys_state": false, "requires_user_ok": false,
                    "own_cleanup_required": true, "own_run_id": "check-1",
                    "ladder": runner_ladder(Some((1, "repair_record_storage", &step, false, false)))}), "{driver:?}");
            }

            // Retain and report on a reachable per-driver reason, held or not: no review, hold text or cleanup after it.
            for (j, (kept, driver, reason)) in [
                (Kept { held: true, ..k }, Driver::GroupRemaining, "group_remaining"),
                (k, Driver::InventoryUnknown, "inventory_unknown"),
            ]
            .into_iter()
            .enumerate()
            {
                let (next, recovery) = runner_receipt(&format!("retain-{i}-{j}"), kept, driver, suggestion);
                assert_eq!(next, format!("{DISPATCH}; {RETAIN}"), "{reason}");
                assert_eq!(recovery, json!({"key": "ios_runner_cleanup", "reason": reason, "next_rung": null,
                    "action": "retain_and_report", "automatic": false, "destroys_state": false, "requires_user_ok": false,
                    "own_cleanup_required": true, "ladder": runner_ladder(None)}), "{reason}");
            }
        }
    }

    // Synthetic stress row: every runner reason at the pin (25), with the projection's arguments, under all 16 combinations
    // of kept resources, including combinations the run cannot reach (F14: only StorageFailed, GracefulPending and the
    // retain-and-report reasons reach this receipt; the production shapes are the rows above). The owner keeps the typed
    // reason and selection and writes every text and flag; no rung but the selected one instructs. The containment check
    // below runs with no input masking in scope (see the masking row).
    #[test]
    fn every_runner_reason_is_settled_without_inherited_text() {
        use RecoveryReason::*;
        let every = [
            BudgetExhausted, BuildBudgetExhausted, BuildProcessFailed, BuildTimeLimit, OwnershipUnresolved,
            PersistenceFailed, IdentityUnavailable, ForeignAdmissionUnresolved, CandidateDrifted, RunCancelled,
            GracefulPending, IdentityMismatch, IdentityUnknown, CommandIneligible, LeaseUnproven, OwnerUnproven,
            CoreUnproven, InventoryUnknown, DriverSurvived, GroupRemaining, HostRemaining, HostCleanupFailed,
            DriverExited, StorageFailed, PreviousPlanPress, DuplicateWaitTarget,
        ];
        for reason in every {
            for destroys in [false, true] {
                let projected = Recovery::ios_runner(reason, "check-1", destroys, false, true);
                for bits in 0..16u8 {
                    let owed = Owed {
                        held: bits & 1 != 0,
                        unclean: true,
                        build_lock: bits & 2 != 0,
                        pr_worktree: bits & 4 != 0,
                        simulator_stop: bits & 8 != 0,
                    };
                    let mut receipt = Receipt::new("check", "check-1", ReceiptResult::Fail, "walking", "2026-11-24T08:15:00Z".into());
                    receipt.failure = Some(failure(None));
                    receipt.recovery = Some(projected.clone());
                    settle_uncertain(&mut receipt, &owed);
                    let (next, _) = parts(&receipt);
                    let settled = receipt.recovery.as_ref().unwrap();
                    let at = format!("{reason:?} {bits}");
                    assert_eq!(settled.key.as_deref(), Some("ios_runner_cleanup"), "{at}");
                    assert_eq!(settled.reason, reason, "{at}");
                    assert_eq!(settled.next_rung, projected.next_rung, "{at}");
                    assert_eq!(settled.action, projected.action, "{at}");
                    assert!(!settled.automatic && settled.own_cleanup_required, "{at}");
                    banned(&next);
                    let lent = projected.action == RecoveryAction::RequestExactSimulatorShutdown;
                    for step in &settled.ladder {
                        banned(&step.instruction);
                        if Some(step.rung) == settled.next_rung {
                            assert!(step.applicable, "{at}");
                            assert_eq!(step.action, Some(settled.action), "{at}");
                            assert_eq!((step.destroys_state, step.requires_user_ok), (settled.destroys_state, settled.requires_user_ok), "{at}");
                            assert_eq!(step.destroys_state, owed.held || owed.pr_worktree || owed.simulator_stop || lent, "{at}");
                            assert_eq!(step.requires_user_ok, owed.held || lent, "{at}");
                            assert_eq!(step.instruction.contains("only with the user's OK"), step.requires_user_ok, "{at}");
                            assert!(next.contains(&format!(" {} If you cannot", step.instruction)), "{at}");
                        } else {
                            assert_eq!(step.instruction, NOT_SELECTED[usize::from(step.rung) - 1], "{at}");
                            assert!(!step.applicable && !step.destroys_state && !step.requires_user_ok && step.action.is_none(), "{at}");
                        }
                    }
                    match settled.next_rung {
                        None => {
                            assert_eq!(next, format!("{DISPATCH}; {RETAIN}"), "{at}");
                            assert!(!settled.destroys_state && !settled.requires_user_ok && settled.own_run_id.is_none(), "{at}");
                        }
                        Some(_) => {
                            assert!(next.starts_with(&format!("{DISPATCH}; {REVIEW}")) && next.ends_with(STOP), "{at}");
                            assert_eq!(settled.own_run_id.as_deref(), Some("check-1"), "{at}");
                        }
                    }
                }
            }
        }
    }

    // D9: the selected step is reused verbatim before output masking. A protected input value that spans the step's end
    // and the stop sentence is masked in both printed next actions, while the printed rung keeps the whole step.
    #[test]
    fn the_selected_step_is_reused_before_output_masking() {
        let inputs = std::sync::Arc::new(crate::redact::InputValues::from_values(vec!["result. If you cannot".into()]));
        crate::redact::with_input_scope(inputs, || {
            let owed = Owed { held: true, unclean: true, build_lock: false, pr_worktree: false, simulator_stop: false };
            let mut receipt = Receipt::new("check", "check-1", ReceiptResult::Fail, "walking", "2026-11-24T08:15:00Z".into());
            receipt.failure = Some(failure(None));
            receipt.held = Some(Held {
                since: "2026-11-24T08:15:00Z".into(),
                reason: HOLD_REASON.into(),
                retained: vec!["metro".into(), "simulator".into(), "device_lease".into()],
            });
            receipt.recovery = Some(Recovery::ios_runner(RecoveryReason::GracefulPending, "check-1", false, false, true));
            settle_uncertain(&mut receipt, &owed);
            let printed: Value = serde_json::from_str(&receipt.to_json()).unwrap();
            let step = "After reviewing the evidence, and only with the user's OK to end the hold and the inspection it keeps open, run qaren cleanup check-1 --json. It attempts to release this run's recorded resources. It may end the hold. Check the cleanup receipt for the result.";
            let masked = format!("{DISPATCH}; {REVIEW}{HELD} {}[REDACTED_INPUT] establish whether the action took effect, leave the outcome unresolved and stop.", step.trim_end_matches("result."));
            assert_eq!(printed["next_action"], masked.as_str());
            assert_eq!(printed["failure"]["next_action"], masked.as_str());
            assert_eq!(printed["failure"]["recovery"], printed["recovery"]);
            let rung = &printed["recovery"]["ladder"][1];
            assert_eq!(rung["instruction"], step);
            assert_eq!((rung["destroys_state"].clone(), rung["requires_user_ok"].clone()), (Value::from(true), Value::from(true)));
            assert_eq!((printed["recovery"]["destroys_state"].clone(), printed["recovery"]["requires_user_ok"].clone()), (Value::from(true), Value::from(true)));
        });
    }

    #[test]
    fn owed_reads_the_hold_the_legs_the_lock_the_worktree_and_the_stop() {
        // Each record in its own runs root: a second real lease on the same device would be refused as busy.
        let read = |name: &str, kept: Kept, all_clean: bool| {
            let root = runs_root(name);
            let owed = Owed::read(&final_record(&root, kept), all_clean);
            let _ = std::fs::remove_dir_all(&root);
            owed
        };
        let k = Kept::default();
        let ios = Kept { simulator: true, ..k };
        let none = read("owed-none", Kept { clean: true, ..ios }, true);
        assert!(!none.any() && none.effects().is_empty());
        assert!(read("owed-unclean", ios, false).any());
        let lock = read("owed-lock", Kept { android: true, clean: true, lock: true, ..k }, true);
        assert!(lock.any());
        assert_eq!(lock.effects(), LOCK);
        // A held run's lease leg is Held, so its teardown is never clean.
        let held = read("owed-held", Kept { lease: true, metro: true, held: true, ..ios }, false);
        assert!(held.any());
        assert_eq!(held.effects(), ENDS_HOLD);
        // Synthetic: every effect at once, to fix their order.
        let all = read("owed-all", Kept { lease: true, held: true, lock: true, worktree: true, stop: true, ..ios }, false);
        assert_eq!(all.effects(), [ENDS_HOLD, LOCK, WORKTREE, SIM_STOP].concat());
    }

    #[test]
    fn other_failures_are_left_alone() {
        let target = walk_failure(
            None,
            &|| plan_step_failure(Some(&seen("absent"))),
            Some(&seen("absent")),
            Path::new("/nonexistent-qaren-runs"),
            &record(),
            None,
        );
        let mut refused = Failure::new("walk", FailureCode::CoreRefused, "refused", "follow the refusal");
        refused.subreason = Some("unknown".into());
        let mut cancelled = Failure::cancelled("finalize", "signal");
        cancelled.subreason = Some("dispatch-unconfirmed".into());
        let owed = Owed { held: true, unclean: true, build_lock: true, pr_worktree: true, simulator_stop: true };
        for failure in [target, refused, cancelled] {
            for recovery in [None, Some(Recovery::ios_runner(RecoveryReason::GracefulPending, "check-1", true, false, true))] {
                let mut receipt = Receipt::new("check", "check-1", ReceiptResult::Fail, "cleaned", "2026-11-24T08:15:00Z".into());
                receipt.next_action = "unchanged".into();
                receipt.failure = Some(failure.clone());
                receipt.recovery = recovery;
                let before = serde_json::to_value(&receipt).unwrap();
                settle_uncertain(&mut receipt, &owed);
                assert_eq!(serde_json::to_value(&receipt).unwrap(), before);
            }
        }
        let mut empty = Receipt::new("check", "check-1", ReceiptResult::Pass, "cleaned", "2026-11-24T08:15:00Z".into());
        settle_uncertain(&mut empty, &owed);
        assert!(empty.failure.is_none() && empty.recovery.is_none());
    }
}

#[cfg(test)]
mod request_fault_tests {
    use super::*;

    fn summary(matched: &[Option<u32>]) -> core::RequestFaultSummary {
        let rules: Vec<Value> = matched
            .iter()
            .enumerate()
            .map(|(i, matched)| {
                let mut rule = serde_json::json!({
                    "line": i as u64 + 2, "action": "network-error", "scope": "next", "count": 1
                });
                if let Some(matched) = matched {
                    rule["matched"] = (*matched).into();
                }
                rule
            })
            .collect();
        serde_json::from_value(serde_json::json!({"rules": rules, "cleanup": "cleared"})).unwrap()
    }

    #[test]
    fn a_rule_that_shaped_nothing_names_its_line_and_the_matching_rule() {
        let hint = request_fault_hint(&summary(&[Some(1), Some(0), None, Some(0)])).unwrap();
        assert_eq!(hint.code, "REQUEST_FAULT_UNMATCHED");
        assert_eq!(
            hint.text,
            "▸ request faults: no request matched the rule at line 3, 5; the quoted text must appear in the request URL exactly (case-sensitive), the request must start after that step, and an earlier rule matching the same request takes it first"
        );
        assert!(request_fault_hint(&summary(&[Some(1), None])).is_none());
    }
}
