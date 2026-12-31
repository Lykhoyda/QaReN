use qaren::commands::{cleanup, complete, doctor, prepare, prewarm, status, update};
use qaren::core::Budgets;
use qaren::exec::{RealRunner, Runner};
use qaren::failure::{Failure, FailureCode};
use qaren::mock_scenario::{MockScenarioName, MockSummary};
use qaren::receipt::{Receipt, ReceiptResult};
use qaren::run::{
    self, default_runtime_dir as runtime_dir, RunRequest, DEFAULT_STEP_SECONDS,
    DEFAULT_WALK_SECONDS,
};
use qaren::scenario::Platform;
use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::OnceLock;

// std::eprintln! panics when stderr is closed or its disk is full, and exit 101 would then replace the code
// the command returns, such as the one its receipt on stdout already states.
macro_rules! eprintln {
    ($($args:tt)*) => {{
        use std::io::Write;
        let _ = writeln!(std::io::stderr(), "{}", qaren::redact::redact_inputs(&format!($($args)*)));
    }};
}

// For a dry run's own words and line numbers only: eprintln!'s input masking would hide a number an input value spells.
fn print_unmasked(line: std::fmt::Arguments) {
    use std::io::Write;
    let _ = writeln!(std::io::stderr(), "{line}");
}

const USAGE: &str = "usage: qaren check --plan-file <plan.md> [--platform ios|android] [--device <udid>] [--config .qaren/config.yaml] [--fresh-install] [--installed-app] [--navigation-only] [--mock-scenario <name>] [--no-build] [--app <path.apk>] [--boot-device | --restart-device] [--shutdown-device-on-exit] [--hold | --no-hold] [--continue-from <run-id> [--relaunch-if-unproven]] [--record] [--pace <seconds>] [--team <team-id>] [--dry-run] [--json]\n       qaren pr <number|url> --plan-file <plan.md> [--commit <sha>] [--platform ios|android] [--device <udid>] [--config .qaren/config.yaml] [--fresh-install] [--boot-device | --restart-device] [--shutdown-device-on-exit] [--json]\n       qaren publish <run-id> [--json]\n       qaren prepare <scenario.yaml> [--new | --device <udid> [--boot-device]] [--json] [--dry-run]\n       qaren prewarm <scenario.yaml> [--json]\n       qaren watch [<run-id> | --latest] [--plain] [--json]\n       qaren status  <run-id> [--json]\n       qaren complete <run-id> <build-log> [--json]\n       qaren cleanup <run-id> [--json] [--remove-app --confirm-remove-app <run-id>/<remote-serial>/<app-id>]\n       qaren cleanup --deps-cache [--json]\n       qaren cleanup --remove-runner --device <android-serial> [--json]\n       qaren actions list [--json]\n       qaren actions show <slug>\n       qaren plans [--json]\n       qaren update [--check] [--force] [--link] [--verbose] [--json]\n       qaren doctor [--json] [--config .qaren/config.yaml] [--device <udid|iphone-udid|android-serial>]\n       qaren --version\n\ncheck walks the plan on the booted simulator against the working tree; runs land in ~/.qaren/runs/<run-id>/ (or $QAREN_HOME/runs).\npr walks the plan on a detached worktree at the pull request head, recording the screen; publish posts the reviewer comment and saves discovered blocks to the PR branch.\n--commit <sha> on pr names the full id of the only commit that may be tested: when GitHub already names another head, pr refuses with PR_HEAD_MOVED (exit 4) before it fetches anything; a push right after that lookup can still be fetched, but ends in PR_WORKTREE_FAILED before it is checked out.\nupdate, run from the root of a clone marked as a QaReN source install (the source installer sets qaren.sourceInstall), fast-forwards it, rebuilds and reinstalls it, printing timed phases and the verified tarball's figures, skipping the build when that commit is already installed (--force rebuilds, --link links ~/.local/bin/qaren, --verbose streams the build); elsewhere it compares this binary with the latest GitHub release and says how to update. --check only reports, changing nothing.\ndoctor checks this host, the installed build and the app config, and lists rn-dev-agent 1.x leftovers; it may establish a Watchman watch on the candidate directory. --device adds the ios-lane and ios-lane-log rows for that simulator, the ios-device-target row for a cabled physical iPhone UDID, or the android-target row for an attached Android phone or emulator serial.\nplans lists the saved plans in the current app's .qaren/plans with their blocks and the platforms they are flagged broken on.\n--fresh-install opts into removing the selected app and its data under the check device lease before installation.\n--mock-scenario <name> launches a development build on an iOS simulator or booted Android emulator with the named app-owned mock scenario ([a-z][a-z0-9-]{0,62}), requires app confirmation before walking, refuses request fault steps, and marks every receipt and report as mocked (not a real-server check).\n--boot-device opts into booting an exact iOS simulator UUID selected by --device under the check lease; cleanup leaves it running.\nprepare reuses a free QaReN-created iOS simulator from this home's pool (capped by ios.max_devices), creating one below the cap; cleanup shuts it down and keeps it.\nprepare --new creates a fresh temporary simulator outside the pool and deletes it at cleanup.\nprepare --device borrows that exact existing iOS simulator under the same lease instead of creating one; cleanup keeps it.\nprepare on iOS, and check or pr with --fresh-install (on the selected simulator) or with --device and --boot-device or --restart-device, pin that simulator's locale and keyboard before launch and refuse with LANE_NOT_WARM if it is not ready.\n--installed-app tests the release build already installed on the iOS simulator or Android emulator without building, installing or replacing it; with --device <physical iPhone UDID> it tests the build installed on that paired, unlocked, cabled iPhone, and --team (or ios.device.team in the config) names the Apple development team that signs QaReN's runner there; with --installed-app, check does not pin the lane, even with --boot-device or --restart-device (on iOS the session open still turns off the simulator's autocorrection and prediction).\n--navigation-only, only with --installed-app, sends only taps on the testIDs listed under installedApp.navigationTargets in the config, scrolls and Go back, and on a simulator may close an open keyboard; a plan that types, answers a dialog or taps anything else is refused before any device command. installedApp.interaction in the config sets the same mode; no flag turns it off.\n--no-build on check refuses with NATIVE_BUILD_REQUIRED (exit 4) instead of starting a native build when no stored build matches this worktree's native inputs; a matching stored build runs as usual. The dependency install still runs first. It cannot be combined with --installed-app or --fresh-install, and is not available for pr.\n--app <path.apk> on an Android check installs a copy of that development APK instead of building one: QaReN reads its package, debuggable flag, ABIs and link schemes with aapt2 from the Android SDK build-tools before borrowing a device, refuses with APP_FILE_UNSUITABLE (exit 4) before changing the device when it is not a development build of the configured appId for the device's ABI, never stores it in the native cache and never changes the file; the JavaScript still comes from this checkout through Metro. It cannot be combined with --installed-app or --continue-from, and is not available for pr.\n--dry-run on check, with or without --installed-app, checks the flags, config, inputs, team and plan as the run does, then stops before any device is read (the run alone checks the host platform, the native cache folder and the --app file); it starts no device command, sends nothing to the model and leaves no run folder, exits 0 with result planned, 1 with result failed when the config is missing, unreadable or invalid (as a real run does) or 4 with the run's own refusal, and lists what it did not check. Without --installed-app, plan lines that need the model are named by number: in needs_model with exit 0 when a usable TYPESAFE_API_KEY is set, else in a JEV_UNREACHABLE refusal with exit 4.\n--restart-device opts into restarting (or booting if Shutdown) an exact iOS simulator UUID selected by --device under the check lease.\n--shutdown-device-on-exit opts into shutting down the exact iOS simulator UUID selected by --device during teardown while this run holds its lease, then removing its system log store, which holds the log entries of every app on that simulator.\n--hold and --no-hold apply only to check: --hold keeps Metro, the simulator and the device lease after a failed iOS check until qaren cleanup <run-id> or the next run on that device; check holds by default unless CI is set, the plan has a ## Cleanup section or --shutdown-device-on-exit is given; QAREN_HOLD_ON_FAIL=0|1 sets the default; --no-hold keeps the normal teardown.\n--pace <seconds>, a whole number from 1 to 10, applies only to check and is for a run a person watches: before each tap, double tap, scroll, swipe, Back, Open link or dialog step it waits until that long has passed since the last step that acted or waited; checks run at once, and nothing waits before the first action or after the last line.\n--continue-from <run-id> applies only to a check on an iOS simulator or an Android device: it walks the plan on the app process that run left running, without relaunching or reinstalling it, and refuses with CONTINUATION_UNPROVEN when it cannot prove the process, device, Metro port, app folder, source and build are the same, or, on Android, when the kept app asks this run's Metro for a JavaScript bundle, which reloads it; every QAREN_INPUT_<NAME> that run declared must be exported again with the same value, or it refuses with CONTINUATION_INPUTS_MISSING or CONTINUATION_INPUTS_CHANGED. It cannot be combined with --fresh-install, --restart-device, --installed-app, --app or --dry-run, and is not available for pr.\n--relaunch-if-unproven, only with --continue-from, launches the app afresh instead of refusing when the process cannot be proven before the walk.\n--remove-app also uninstalls the app (and its data) this run installed on its leased Android emulator;\nthe confirmation must name exactly this run, its recorded emulator serial and its app id.\n--remove-runner stops and uninstalls only QaReN's two runner apps on that USB phone, under the same device lease and USB claim a check takes; a passing phone check leaves them installed for the next run.";

const PACE_VALUE: &str = "--pace takes a whole number of seconds from 1 to 10";

fn pace_ms(verb: &str, value: &str) -> Result<u64, &'static str> {
    if verb == "pr" {
        return Err("--pace is not available for qaren pr; use it with qaren check");
    }
    if verb != "check" {
        return Err("--pace is only valid for check");
    }
    // u64's own parser would also take a leading plus sign.
    value
        .bytes()
        .all(|b| b.is_ascii_digit())
        .then(|| value.parse::<u64>().ok())
        .flatten()
        .filter(|seconds| (1..=10).contains(seconds))
        .map(|seconds| seconds * 1000)
        .ok_or(PACE_VALUE)
}

// Refused before any device command, so a pairing that cannot honour --no-build never touches the device.
fn no_build_conflict(verb: &str, installed_app: bool, fresh_install: bool) -> Option<&'static str> {
    if verb == "pr" {
        return Some("--no-build is not available for qaren pr: on Android its build lives in a worktree removed after the run, so that build is never reused");
    }
    if verb != "check" {
        return Some("--no-build is only valid for check");
    }
    if installed_app {
        return Some("--no-build cannot be combined with --installed-app, which never builds");
    }
    if fresh_install {
        return Some("--no-build cannot be combined with --fresh-install: it removes the app before the build decision, so a refusal would leave the device without the app");
    }
    None
}

// `--app` names the development APK to install instead of building one; refused before any file or device is read.
fn app_conflict(
    verb: &str,
    android: bool,
    installed_app: bool,
    continue_from: bool,
) -> Option<&'static str> {
    if verb == "pr" {
        return Some(
            "--app is not available for qaren pr, which tests the build of the pull request head",
        );
    }
    if verb != "check" {
        return Some("--app is only valid for check");
    }
    if !android {
        return Some("--app takes an Android APK and needs --platform android");
    }
    if installed_app {
        return Some("--app cannot be combined with --installed-app, which tests the app already on the device without installing anything");
    }
    if continue_from {
        return Some("--app cannot be combined with --continue-from");
    }
    None
}

fn user_home() -> Result<PathBuf, String> {
    match std::env::var_os("HOME") {
        Some(home) if !home.is_empty() && PathBuf::from(&home).is_absolute() => {
            Ok(PathBuf::from(home))
        }
        _ => Err("HOME is not an absolute path".to_string()),
    }
}

fn qaren_home() -> Result<PathBuf, String> {
    qaren::qaren_home(
        std::env::var_os("QAREN_HOME").as_deref(),
        std::env::var_os("HOME").as_deref(),
    )
}

// Resolved once per process so every lock in one run shares a root.
fn lock_root() -> Result<PathBuf, String> {
    static ROOT: OnceLock<Result<PathBuf, String>> = OnceLock::new();
    ROOT.get_or_init(|| {
        qaren::buildplan::host_lock_root(
            std::env::var_os("QAREN_LOCK_ROOT").as_deref(),
            std::env::var_os(qaren::buildplan::MACHINE_LOCKS_ENV).as_deref(),
            std::env::var_os("HOME").as_deref(),
        )
    })
    .clone()
}

fn runs_root() -> Result<PathBuf, String> {
    qaren_home().map(|home| home.join("runs"))
}

fn native_cache_root() -> Result<PathBuf, String> {
    let explicit = std::env::var_os("QAREN_NATIVE_CACHE_ROOT");
    #[cfg(target_os = "macos")]
    {
        qaren::buildplan::resolve_native_cache_root(explicit.as_deref(), unsafe { libc::geteuid() })
    }
    #[cfg(not(target_os = "macos"))]
    {
        match explicit {
            Some(value) => qaren::buildplan::resolve_native_cache_root(Some(&value), unsafe {
                libc::geteuid()
            }),
            None => qaren::buildplan::resolve_native_cache_root(
                Some(user_home()?.join(".qaren").join("native-cache").as_os_str()),
                unsafe { libc::geteuid() },
            ),
        }
    }
}

// Records of QaReN-created iOS simulators that default prepare reuses.
fn pool_root() -> Result<PathBuf, String> {
    qaren_home().map(|home| home.join("pool"))
}

fn build_roots() -> Result<(PathBuf, PathBuf, PathBuf), String> {
    Ok((lock_root()?, runs_root()?, native_cache_root()?))
}

fn env_seconds(name: &str, default: u64) -> u64 {
    std::env::var(name)
        .ok()
        .and_then(|v| v.parse::<u64>().ok())
        .filter(|v| *v > 0)
        .unwrap_or(default)
}

fn check_budgets() -> Budgets {
    Budgets {
        walk_seconds: env_seconds("QAREN_WALK_SECONDS", DEFAULT_WALK_SECONDS),
        step_seconds: env_seconds("QAREN_STEP_SECONDS", DEFAULT_STEP_SECONDS),
    }
}

// Plain output is written and flushed here, so a lost last line is reported instead of dropped at exit.
fn deliver(verb: &str, text: &str, code: ExitCode) -> ExitCode {
    use std::io::Write;
    let mut out = std::io::stdout().lock();
    if out.write_all(text.as_bytes()).and_then(|()| out.flush()).is_ok() {
        return code;
    }
    if verb == "update" {
        eprintln!("qaren update: the update finished but its output could not be written; qaren --version shows the version now selected");
    } else {
        eprintln!("qaren {verb}: could not write its output; run it again with its output going somewhere writable");
    }
    ExitCode::from(1)
}

fn run_update(options: update::domain::UpdateOptions) -> ExitCode {
    use std::io::Write;
    use update::present;
    // A stop signal is caught, so the update can stop and reap the git or installer group it owns
    // and remove its own files before it exits; a repeated signal cannot cut that teardown short.
    qaren::cancel::install_latch();
    update::process::watch_caller();
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    let home = match qaren_home() {
        Ok(home) => home,
        Err(e) => {
            if options.json {
                let named = std::env::var_os("QAREN_HOME").map(PathBuf::from).unwrap_or_default();
                let report = update::home_refusal(named, &e);
                return deliver("update", &present::json(&report), ExitCode::from(report.exit_code()));
            }
            eprintln!("qaren update: {e}");
            return ExitCode::from(2);
        }
    };
    let releases = update::release::GithubReleases::default();
    let env = update::Environment {
        release: &releases,
        current_version: qaren::VERSION,
        current_binary: std::env::current_exe().ok(),
        offline: std::env::var_os("QAREN_OFFLINE").is_some_and(|v| v == "1"),
        path_env: std::env::var_os("PATH"),
        home_dir: user_home().ok(),
    };
    // Phase lines go to stderr; --json and QAREN_PROGRESS=off keep the run to its result alone.
    let quiet = options.json || std::env::var("QAREN_PROGRESS").is_ok_and(|mode| mode == "off");
    let mut progress: Box<dyn std::io::Write> = if quiet {
        Box::new(std::io::sink())
    } else {
        Box::new(std::io::stderr())
    };
    let report = update::update(&cwd, &home, options, &env, progress.as_mut());
    let code = ExitCode::from(report.exit_code());
    if options.json {
        return deliver("update", &present::json(&report), code);
    }
    if let Some(error) = &report.error {
        let _ = write!(std::io::stderr(), "{}", qaren::redact::redact_inputs(&present::error_block(error)));
        return code;
    }
    let delivered = deliver("update", &present::summary(&report), code);
    if report.outcome == update::domain::UpdateOutcome::Guidance && !quiet {
        let _ = write!(std::io::stderr(), "{}", present::guidance_note());
    }
    delivered
}

fn failed_receipt(verb: &str, failure: Failure, runner: &dyn Runner) -> Receipt {
    let mut receipt = Receipt::new(
        verb,
        "none",
        if failure.code.is_refusal() {
            ReceiptResult::Refused
        } else {
            ReceiptResult::Failed
        },
        &failure.phase.clone(),
        qaren::timefmt::iso8601_utc(runner.now_epoch_ms()),
    );
    receipt.next_action = failure.next_action.to_string();
    receipt.failure = Some(failure);
    receipt.commands_executed = runner.commands_executed();
    receipt
}

fn roots_failure(detail: String) -> Failure {
    let next_action = qaren::buildplan::lock_root_next_action(&detail).unwrap_or(
        "set HOME to an absolute path and QAREN_NATIVE_CACHE_ROOT to a supported private absolute directory",
    );
    Failure::new(
        "validate",
        FailureCode::PrereqMissing,
        format!("no host-level state root is available: {detail}"),
        next_action,
    )
}

// Saved plan blocks under the current app's .qaren/actions; read-only.
fn actions(args: &[String], json: bool) -> ExitCode {
    let mut runner = RealRunner::new();
    qaren::package_manager::restrict_from_current_dir(&mut runner);
    let app_root = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    let result = match args {
        [sub] if sub == "list" => qaren::actions::list(&mut runner, &app_root).map(|entries| {
            if json {
                format!(
                    "{}\n",
                    serde_json::to_string_pretty(&entries).unwrap_or_else(|_| "[]".to_string())
                )
            } else if entries.is_empty() {
                "no saved blocks in this app's .qaren/actions\n".to_string()
            } else {
                qaren::actions::render(&entries)
            }
        }),
        [sub, slug] if sub == "show" && !json => qaren::actions::show(&mut runner, &app_root, slug),
        _ => {
            eprintln!("usage: qaren actions list [--json] | qaren actions show <slug>\n{USAGE}");
            return ExitCode::from(2);
        }
    };
    match result {
        Ok(text) => deliver(
            "actions",
            &qaren::redact::redact_inputs(&text),
            ExitCode::from(0),
        ),
        Err(detail) => {
            eprintln!("qaren actions: {detail}");
            ExitCode::from(1)
        }
    }
}

// Saved plans under the current app's .qaren/plans; read-only.
fn plans(json: bool) -> ExitCode {
    let app_root = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    match qaren::recipes::list(&app_root) {
        Ok(entries) => {
            let text = if json {
                format!(
                    "{}\n",
                    serde_json::to_string_pretty(&entries).unwrap_or_else(|_| "[]".to_string())
                )
            } else if entries.is_empty() {
                "no saved plans in this app's .qaren/plans\n".to_string()
            } else {
                qaren::recipes::render(&entries)
            };
            deliver(
                "plans",
                &qaren::redact::redact_inputs(&text),
                ExitCode::from(0),
            )
        }
        Err(detail) => {
            eprintln!("qaren plans: {detail}");
            ExitCode::from(1)
        }
    }
}

fn main() -> ExitCode {
    // First: a stop signal leaves one line from here on (cancel.rs).
    qaren::cancel::install_stop_line();
    let raw_args: Vec<_> = std::env::args_os().skip(1).collect();
    if raw_args
        .first()
        .is_some_and(|arg| arg == qaren::volume::HELPER_ARG)
    {
        qaren::cancel::restore_stop_defaults();
        return ExitCode::from(match raw_args.as_slice() {
            [_, root] => qaren::volume::run_helper(std::path::Path::new(root)),
            _ => 2,
        });
    }
    if raw_args
        .first()
        .is_some_and(|arg| arg == qaren::process_observation::HELPER_ARG)
    {
        qaren::cancel::restore_stop_defaults();
        return ExitCode::from(qaren::process_observation::run_helper(&raw_args));
    }
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args
        .first()
        .is_some_and(|arg| arg == qaren::exec::log::HELPER_ARG)
    {
        qaren::cancel::restore_stop_defaults();
        let paired = args.iter().any(|arg| arg == qaren::exec::log::PAIRED_ARG);
        return ExitCode::from(u8::from(qaren::exec::log::run_helper(paired).is_err()));
    }
    let inputs = std::sync::Arc::new(qaren::redact::InputValues::capture());
    qaren::redact::with_input_scope(inputs, || main_inner(args))
}

fn main_inner(args: Vec<String>) -> ExitCode {
    if args == ["--version"] {
        return deliver("--version", &format!("qaren {}\n", qaren::VERSION), ExitCode::SUCCESS);
    }
    if args.first().is_some_and(|verb| verb == "watch") {
        return watch(&args[1..]);
    }
    let mut positional = Vec::new();
    let mut dry_run = false;
    let mut deps_cache = false;
    let mut fresh_install = false;
    let mut installed_app = false;
    let mut no_build = false;
    let mut navigation_only = false;
    let mut app_file: Option<String> = None;
    let mut record = false;
    let mut boot_device = false;
    let mut new_device = false;
    let mut restart_device = false;
    let mut shutdown_device_on_exit = false;
    let mut pace: Option<String> = None;
    let mut hold = false;
    let mut no_hold = false;
    let mut remove_app = false;
    let mut remove_runner = false;
    let mut confirm_remove_app: Option<String> = None;
    let mut plan_file: Option<String> = None;
    let mut platform: Option<String> = None;
    let mut config: Option<String> = None;
    let mut device: Option<String> = None;
    let mut continue_from: Option<String> = None;
    let mut relaunch_if_unproven = false;
    let mut team: Option<String> = None;
    let mut commit: Option<String> = None;
    let mut mock_scenario: Option<MockScenarioName> = None;
    let mut json = false;
    let mut update_options = update::domain::UpdateOptions::default();
    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        let value_for = |flag: &str, iter: &mut std::slice::Iter<String>| -> Option<String> {
            match iter.next() {
                Some(value) if !value.starts_with('-') => Some(value.clone()),
                _ => {
                    eprintln!("{flag} requires a value\n{USAGE}");
                    None
                }
            }
        };
        match arg.as_str() {
            "--json" => json = true,
            "--check" => update_options.check = true,
            "--force" => update_options.force = true,
            "--link" => update_options.link = true,
            "--verbose" => update_options.verbose = true,
            "--dry-run" => dry_run = true,
            "--fresh-install" => fresh_install = true,
            "--installed-app" => installed_app = true,
            "--no-build" => no_build = true,
            "--navigation-only" => navigation_only = true,
            "--record" => record = true,
            "--pace" => match iter.next() {
                Some(v) => pace = Some(v.clone()),
                None => {
                    eprintln!("{PACE_VALUE}\n{USAGE}");
                    return ExitCode::from(2);
                }
            },
            "--boot-device" => boot_device = true,
            "--new" => new_device = true,
            "--restart-device" => restart_device = true,
            "--shutdown-device-on-exit" => shutdown_device_on_exit = true,
            "--hold" => hold = true,
            "--no-hold" => no_hold = true,
            "--remove-app" => remove_app = true,
            "--remove-runner" => remove_runner = true,
            "--confirm-remove-app" => match value_for("--confirm-remove-app", &mut iter) {
                Some(v) => confirm_remove_app = Some(v),
                None => return ExitCode::from(2),
            },
            "--plan-file" => match value_for("--plan-file", &mut iter) {
                Some(v) => plan_file = Some(v),
                None => return ExitCode::from(2),
            },
            "--platform" => match value_for("--platform", &mut iter) {
                Some(v) => platform = Some(v),
                None => return ExitCode::from(2),
            },
            "--deps-cache" => deps_cache = true,
            "--config" => match value_for("--config", &mut iter) {
                Some(v) => config = Some(v),
                None => return ExitCode::from(2),
            },
            "--device" => match value_for("--device", &mut iter) {
                Some(v) => device = Some(v),
                None => return ExitCode::from(2),
            },
            "--continue-from" => match value_for("--continue-from", &mut iter) {
                Some(v) => continue_from = Some(v),
                None => return ExitCode::from(2),
            },
            "--relaunch-if-unproven" => relaunch_if_unproven = true,
            "--app" => match value_for("--app", &mut iter) {
                Some(v) => app_file = Some(v),
                None => return ExitCode::from(2),
            },
            "--commit" => match value_for("--commit", &mut iter) {
                Some(v) => commit = Some(v),
                None => return ExitCode::from(2),
            },
            "--team" => match value_for("--team", &mut iter) {
                Some(v) => team = Some(v),
                None => return ExitCode::from(2),
            },
            "--mock-scenario" => {
                let named = iter.next().filter(|name| !name.starts_with('-'));
                let problem = match &named {
                    _ if mock_scenario.is_some() => "may only be passed once",
                    None => "requires a value",
                    Some(_) => "must be a lowercase ASCII slug ([a-z][a-z0-9-]{0,62})",
                };
                match named.and_then(|name| MockScenarioName::parse(&name).ok()) {
                    Some(name) if mock_scenario.is_none() => mock_scenario = Some(name),
                    _ => {
                        eprintln!("--mock-scenario {problem}\n{USAGE}");
                        return ExitCode::from(2);
                    }
                }
            }
            other if other.starts_with("--mock-scenario=") => {
                eprintln!(
                    "--mock-scenario must be passed as --mock-scenario <name>, not equals form\n{USAGE}"
                );
                return ExitCode::from(2);
            }
            "-h" | "--help" => {
                eprintln!("{USAGE}");
                return ExitCode::from(0);
            }
            other if other.starts_with('-') => {
                eprintln!("unknown flag {other}\n{USAGE}");
                return ExitCode::from(2);
            }
            other => positional.push(other.to_string()),
        }
    }
    let Some(verb) = positional.first().cloned() else {
        eprintln!("{USAGE}");
        return ExitCode::from(2);
    };
    let expected_positionals = match verb.as_str() {
        "cleanup" if deps_cache || remove_runner => 1,
        "check" | "update" | "doctor" | "plans" => 1,
        "pr" | "publish" => 2,
        "complete" => 3,
        "actions" if positional.get(1).is_some_and(|sub| sub == "show") => 3,
        _ => 2,
    };
    if positional.len() != expected_positionals {
        eprintln!("wrong number of arguments for {verb}\n{USAGE}");
        return ExitCode::from(2);
    }
    if deps_cache && (verb != "cleanup" || remove_app || confirm_remove_app.is_some()) {
        eprintln!(
            "--deps-cache is only valid for cleanup without a run target or app removal\n{USAGE}"
        );
        return ExitCode::from(2);
    }
    if remove_runner
        && (verb != "cleanup" || deps_cache || remove_app || confirm_remove_app.is_some() || device.is_none())
    {
        eprintln!(
            "--remove-runner is only valid for cleanup with --device <android-serial>, without a run target, --deps-cache or app removal\n{USAGE}"
        );
        return ExitCode::from(2);
    }
    if remove_app != confirm_remove_app.is_some() {
        eprintln!("--remove-app and --confirm-remove-app must be given together\n{USAGE}");
        return ExitCode::from(2);
    }
    if remove_app && verb != "cleanup" {
        eprintln!("--remove-app is only valid for cleanup\n{USAGE}");
        return ExitCode::from(2);
    }
    if (update_options.check || update_options.force || update_options.link || update_options.verbose)
        && verb != "update"
    {
        eprintln!("--check, --force, --link and --verbose are only valid for update\n{USAGE}");
        return ExitCode::from(2);
    }
    if update_options.check && (update_options.force || update_options.link) {
        eprintln!("--check only reports and cannot be combined with --force or --link\n{USAGE}");
        return ExitCode::from(2);
    }
    if dry_run && verb != "prepare" && verb != "check" {
        eprintln!("--dry-run is only valid for prepare and check\n{USAGE}");
        return ExitCode::from(2);
    }
    // Entered before any root is resolved, so an early failure is answered as the dry run's.
    let check_dry_run = dry_run && verb == "check";
    let _scope = check_dry_run.then(qaren::redact::DryRunScope::enter);
    if (plan_file.is_some()
        || platform.is_some()
        || (config.is_some() && verb != "doctor")
        || (device.is_some() && verb != "prepare" && verb != "doctor" && !remove_runner)
        || (boot_device && verb != "prepare")
        || fresh_install
        || restart_device
        || shutdown_device_on_exit
        || record)
        && verb != "check"
        && verb != "pr"
    {
        eprintln!(
            "--plan-file, --platform, --config, --device, --fresh-install, --boot-device, --restart-device, --shutdown-device-on-exit and --record are only valid for check and pr (--config and --device also for doctor; --device and --boot-device also for prepare)\n{USAGE}"
        );
        return ExitCode::from(2);
    }
    if installed_app && verb != "check" {
        eprintln!("--installed-app is only valid for check\n{USAGE}");
        return ExitCode::from(2);
    }
    if let Some(conflict) = no_build.then(|| no_build_conflict(&verb, installed_app, fresh_install)).flatten() {
        eprintln!("{conflict}\n{USAGE}");
        return ExitCode::from(2);
    }
    if navigation_only && !installed_app {
        eprintln!("--navigation-only is only valid for check --installed-app\n{USAGE}");
        return ExitCode::from(2);
    }
    if let Some(conflict) = app_file
        .is_some()
        .then(|| {
            app_conflict(
                &verb,
                platform.as_deref() == Some("android"),
                installed_app,
                continue_from.is_some(),
            )
        })
        .flatten()
    {
        eprintln!("{conflict}\n{USAGE}");
        return ExitCode::from(2);
    }
    if mock_scenario.is_some() && verb != "check" {
        eprintln!("--mock-scenario is only valid for check\n{USAGE}");
        return ExitCode::from(2);
    }
    if team.is_some()
        && (verb != "check"
            || !device
                .as_deref()
                .is_some_and(qaren::ios_target::is_physical_udid))
    {
        eprintln!("--team is only valid for check with --device <physical iPhone UDID>\n{USAGE}");
        return ExitCode::from(2);
    }
    if let Some(commit) = &commit {
        let full = commit.len() == 40
            && commit
                .bytes()
                .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'));
        if verb != "pr" || !full {
            eprintln!(
                "--commit is only valid for pr and takes a full lowercase commit id\n{USAGE}"
            );
            return ExitCode::from(2);
        }
    }
    if new_device && verb != "prepare" {
        eprintln!("--new is only valid for prepare\n{USAGE}");
        return ExitCode::from(2);
    }
    let pace_ms = match pace.as_deref().map(|value| pace_ms(&verb, value)) {
        None => None,
        Some(Ok(ms)) => Some(ms),
        Some(Err(problem)) => {
            eprintln!("{problem}\n{USAGE}");
            return ExitCode::from(2);
        }
    };
    if (hold || no_hold) && verb != "check" {
        eprintln!("--hold and --no-hold are only valid for check\n{USAGE}");
        return ExitCode::from(2);
    }
    if hold && no_hold {
        eprintln!("--hold and --no-hold cannot be combined\n{USAGE}");
        return ExitCode::from(2);
    }
    if let Some(conflict) = qaren::continuation::usage_conflict(
        &verb,
        qaren::continuation::Flags {
            continue_from: continue_from.is_some(),
            relaunch_if_unproven,
            fresh_install,
            restart_device,
            installed_app,
        },
    ) {
        eprintln!("{conflict}\n{USAGE}");
        return ExitCode::from(2);
    }
    if let Some(Err(failure)) = continue_from
        .as_deref()
        .map(qaren::runrecord::validate_run_id)
    {
        eprintln!("{}\n{USAGE}", failure.detail);
        return ExitCode::from(2);
    }
    let mut android_target = None;
    let mut iphone_target = None;
    if verb == "prepare" || verb == "doctor" {
        if new_device && (device.is_some() || boot_device) {
            eprintln!("--new creates a fresh simulator and cannot be combined with --device or --boot-device\n{USAGE}");
            return ExitCode::from(2);
        }
        if boot_device && device.is_none() {
            eprintln!("--boot-device requires --device with an exact iOS simulator UUID\n{USAGE}");
            return ExitCode::from(2);
        }
        if let Some(raw) = device.take() {
            match qaren::adapters::ios::canonical_udid(&raw) {
                Some(canonical) => device = Some(canonical),
                // A physical iPhone UDID can also pass as a USB serial, so it is read first.
                None if verb == "doctor" && qaren::ios_target::is_physical_udid(&raw) => {
                    iphone_target = qaren::ios_target::canonical_physical_udid(&raw)
                }
                // `booted` is the simulator alias, never an Android serial.
                None if verb == "doctor"
                    && raw != "booted"
                    && (qaren::scenario::is_usb_serial(&raw)
                        || qaren::scenario::is_emulator_serial(&raw)
                        || qaren::scenario::is_wireless_serial(&raw)) =>
                {
                    android_target = Some(raw)
                }
                None => {
                    eprintln!("--device must be an exact iOS simulator UUID, or for doctor a physical iPhone UDID or an Android device serial; not a name or booted alias\n{USAGE}");
                    return ExitCode::from(2);
                }
            }
        }
    }
    if verb == "actions" {
        return actions(&positional[1..], json);
    }
    if verb == "plans" {
        return plans(json);
    }
    if verb == "update" {
        update_options.json = json;
        return run_update(update_options);
    }
    if verb == "doctor" {
        let (home, qaren_home) = match user_home().and_then(|home| Ok((home, qaren_home()?))) {
            Ok(homes) => homes,
            Err(e) => {
                eprintln!("qaren doctor: {e}");
                return ExitCode::from(2);
            }
        };
        let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
        let mut runner = RealRunner::new();
        let mut report = doctor::doctor(
            &mut runner,
            &home,
            &qaren_home,
            &cwd,
            std::env::current_exe().ok(),
            runtime_dir(),
            config.as_deref().map(std::path::Path::new),
        );
        report
            .checks
            .push(doctor::build_lock_row(&mut runner, lock_root()));
        report
            .checks
            .push(doctor::native_cache_row(native_cache_root()));
        if let Some(udid) = device.as_deref() {
            let mut row = doctor::lane_row(&mut runner, &home, udid);
            if let Some(note) = lock_root()
                .ok()
                .zip(runs_root().ok())
                .and_then(|(lock_root, runs_root)| doctor::held_note(&lock_root, &runs_root, udid))
            {
                row.detail.push_str(&note);
            }
            report.checks.push(row);
            report
                .checks
                .push(doctor::lane_log_row(&mut runner, udid));
        }
        if let Some(serial) = android_target.as_deref() {
            report
                .checks
                .push(doctor::android_target_row(&runner, serial));
        }
        if let Some(udid) = iphone_target.as_deref() {
            report
                .checks
                .push(doctor::ios_device_target_row(&mut runner, udid));
        }
        let text = if json {
            format!("{}\n", report.to_json())
        } else {
            report.render()
        };
        return deliver("doctor", &text, ExitCode::from(report.exit_code()));
    }
    let mut runner = RealRunner::new();
    // These four are told their app and set its rules themselves.
    if !matches!(verb.as_str(), "check" | "pr" | "prepare" | "prewarm") {
        qaren::package_manager::restrict_from_current_dir(&mut runner);
    }
    let receipt = match verb.as_str() {
        "check" | "pr" => {
            let platform = match platform.as_deref() {
                None | Some("ios") => Platform::Ios,
                Some("android") => Platform::Android,
                Some(other) => {
                    eprintln!("--platform must be ios or android, not {other}\n{USAGE}");
                    return ExitCode::from(2);
                }
            };
            // A physical iPhone's lifecycle flags get the run's typed refusal instead.
            let physical = platform == Platform::Ios
                && device
                    .as_deref()
                    .is_some_and(qaren::ios_target::is_physical_udid);
            let device_lifecycle = boot_device || restart_device || shutdown_device_on_exit;
            let needs_device = continue_from.is_some() || mock_scenario.is_some();
            if dry_run && (hold || needs_device || (device_lifecycle && !physical)) {
                eprintln!("check --dry-run reads no device, so it cannot be combined with --hold, --boot-device, --restart-device, --shutdown-device-on-exit, --continue-from or --mock-scenario\n{USAGE}");
                return ExitCode::from(2);
            }
            let checked = if physical {
                Ok(())
            } else {
                run::validate_boot_device(
                    platform,
                    device.as_deref(),
                    boot_device,
                    restart_device,
                    shutdown_device_on_exit,
                )
            };
            if let Err(failure) = checked {
                eprintln!("{}\n{USAGE}", failure.detail);
                return ExitCode::from(2);
            }
            let Some(plan_file) = plan_file else {
                eprintln!("{verb} requires --plan-file <plan.md>\n{USAGE}");
                return ExitCode::from(2);
            };
            let mock_marker = mock_scenario
                .clone()
                .map(MockSummary::requested);
            qaren::cancel::install();
            runner.watch_caller();
            qaren::progress::enable();
            qaren::events::init();
            match build_roots() {
                Ok((lock_root, runs_root, native_cache_root)) => {
                    let project_root =
                        std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
                    let app_file = app_file.as_deref().map(|path| project_root.join(path));
                    let request = RunRequest {
                        config_path: project_root.join(
                            config
                                .as_deref()
                                .unwrap_or(qaren::config::DEFAULT_CONFIG_PATH),
                        ),
                        plan_file: project_root.join(plan_file),
                        project_root,
                        platform,
                        device,
                        boot_device,
                        restart_device,
                        shutdown_device_on_exit,
                        fresh_install,
                        installed_app,
                        navigation_only,
                        mock_scenario,
                        record,
                        runtime_dir: runtime_dir(),
                        node: std::env::var_os("QAREN_NODE")
                            .filter(|v| !v.is_empty())
                            .map(PathBuf::from),
                        lock_root,
                        runs_root,
                        native_cache_root,
                        android_home: std::env::var("ANDROID_HOME").ok(),
                        budgets: check_budgets(),
                        pr: (verb == "pr").then(|| run::PrTarget {
                            target: positional[1].clone(),
                            commit: commit.clone(),
                        }),
                        pace_ms,
                        hold: (verb == "check" && (hold || no_hold)).then_some(hold),
                        continuation: continue_from.clone().map(|from_run| {
                            qaren::continuation::Request {
                                from_run,
                                relaunch_if_unproven,
                            }
                        }),
                        team,
                        dry_run,
                        host_os: std::env::consts::OS,
                        no_build,
                        app_file,
                    };
                    run::run(&mut runner, &request)
                }
                Err(detail) => failed_receipt(&verb, roots_failure(detail), &runner)
                    .with_mock(mock_marker)
                    .with_dry_run(check_dry_run),
            }
        }
        "publish" => match runs_root() {
            Ok(runs_root) => qaren::publish::publish(
                &mut runner,
                &runs_root,
                &positional[1],
                &qaren::redact::MachineIdentity::current(),
            ),
            Err(detail) => failed_receipt("publish", roots_failure(detail), &runner),
        },
        "prepare" => match build_roots().and_then(|roots| Ok((roots, pool_root()?))) {
            Ok(((lock_root, runs_root, native_cache_root), pool_root)) => {
                let prepare_args = prepare::PrepareArgs {
                    scenario_path: PathBuf::from(&positional[1]),
                    dry_run,
                    android_home: std::env::var("ANDROID_HOME").ok(),
                    lock_root,
                    runs_root,
                    native_cache_root,
                    device,
                    boot_device,
                    pool_root,
                    new_device,
                };
                prepare::prepare(&mut runner, &prepare_args)
            }
            Err(detail) => failed_receipt("prepare", roots_failure(detail), &runner),
        },
        "prewarm" => match lock_root() {
            Ok(lock_root) => {
                let prewarm_args = prewarm::PrewarmArgs {
                    scenario_path: PathBuf::from(&positional[1]),
                };
                prewarm::prewarm(&mut runner, &prewarm_args, &lock_root)
            }
            Err(detail) => failed_receipt("prewarm", roots_failure(detail), &runner),
        },
        "cleanup" if remove_runner => match (runs_root(), lock_root()) {
            (Ok(runs_root), Ok(lock_root)) => cleanup::remove_runner(
                &mut runner,
                &runs_root,
                &lock_root,
                std::env::var("ANDROID_HOME").ok().as_deref(),
                device.as_deref().expect("validated with --remove-runner"),
            ),
            (Err(detail), _) | (_, Err(detail)) => {
                failed_receipt("cleanup", roots_failure(detail), &runner)
            }
        },
        "status" | "cleanup" | "complete" => {
            let target = if deps_cache {
                "deps-cache"
            } else {
                positional[1].as_str()
            };
            match runs_root() {
                Ok(runs_root) => match verb.as_str() {
                    "status" => status::status(&mut runner, &runs_root, target),
                    "cleanup" if deps_cache => cleanup::cleanup_deps_cache(&mut runner, &runs_root),
                    "cleanup" => cleanup::cleanup_with_orphan_locks_policy(
                        &mut runner,
                        &runs_root,
                        lock_root().ok().as_deref(),
                        target,
                        confirm_remove_app.as_deref(),
                        cleanup::RunnerCleanupPolicy::ReapRecordedDriver,
                    ),
                    _ => complete::complete(
                        &mut runner,
                        &runs_root,
                        target,
                        std::path::Path::new(&positional[2]),
                    ),
                },
                Err(detail) => {
                    let failure = roots_failure(detail);
                    let mut receipt = Receipt::new(
                        &verb,
                        target,
                        ReceiptResult::Unknown,
                        "load",
                        qaren::timefmt::iso8601_utc(runner.now_epoch_ms()),
                    );
                    receipt.next_action = failure.next_action.to_string();
                    receipt.failure = Some(failure);
                    receipt.commands_executed = runner.commands_executed();
                    receipt
                }
            }
        }
        other => {
            eprintln!("unknown verb {other}\n{USAGE}");
            return ExitCode::from(2);
        }
    };

    qaren::events::end(&receipt, receipt_exit_code(receipt.result));
    qaren::events::finish();
    qaren::progress::close();
    let receipt_delivered = {
        use std::io::Write;
        writeln!(std::io::stdout(), "{}", receipt.to_json()).is_ok()
    };
    if !receipt_delivered {
        // Fixed text: the run id is not echoed, since the receipt may name a run that was never saved.
        eprintln!(
            "qaren {}: could not write its receipt to stdout; if it started or changed a run, check that run with qaren status before running it again with its output going somewhere writable",
            receipt.verb
        );
        return ExitCode::from(1);
    }
    let mock_label = receipt
        .mock
        .as_ref()
        .map_or(String::new(), |mock| format!(" · {}", mock.verdict_label()));
    eprintln!(
        "qaren {}: {}{} (run {}, phase {}, {} commands)",
        receipt.verb,
        qaren::report::qualified_verdict(
            result_str(receipt.result),
            receipt
                .ledger
                .as_ref()
                .map_or(0, |summary| summary.dev_overlay_warnings),
            receipt
                .ledger
                .as_ref()
                .map_or(0, |summary| summary.unproven_scrolls())
        ),
        mock_label,
        receipt.run_id,
        receipt.phase,
        receipt.commands_executed
    );
    if let Some(failure) = &receipt.failure {
        if check_dry_run && qaren::run::is_dry_run_fact("/failure/detail", &failure.detail) {
            print_unmasked(format_args!(
                "failure: {} — next: {}",
                failure.detail,
                qaren::redact::redact_inputs(&failure.next_action)
            ));
        } else {
            eprintln!(
                "failure: {} — next: {}",
                failure.detail, failure.next_action
            );
        }
    }
    if let Some(line) = receipt.outcomes.get("video_summary") {
        eprintln!(
            "{}",
            qaren::report::term_safe(&qaren::redact::redact_secrets(line))
        );
    }
    let say = |line: std::fmt::Arguments| {
        if check_dry_run {
            print_unmasked(line);
        } else {
            eprintln!("{line}");
        }
    };
    if let Some(unchecked) = receipt.outcomes.get("not_checked") {
        say(format_args!("not checked: {unchecked}"));
    }
    if let Some(lines) = receipt.outcomes.get("needs_model") {
        say(format_args!("needs the model: {lines}"));
    }
    for line in check_video_summary(&receipt) {
        eprintln!("{line}");
    }
    if let Some(line) = check_play_protect_summary(&receipt) {
        eprintln!("{line}");
    }
    if let Some(faults) = receipt
        .ledger
        .as_ref()
        .and_then(|summary| summary.request_faults.as_ref())
    {
        eprintln!("request faults: {}", faults.summary_line());
    }
    if let Some(continuation) = &receipt.continuation {
        eprintln!("{}", continuation.summary());
    }
    if let Some(report) = receipt.artifacts.get("report") {
        eprintln!("report: {}", report.display());
    }
    if let Some(recipe) = &receipt.recipe {
        eprintln!("plan: {}", recipe.render());
    }
    for hint in &receipt.hints {
        eprintln!("{}", hint.text);
    }

    ExitCode::from(receipt_exit_code(receipt.result))
}

fn watch(args: &[String]) -> ExitCode {
    let mut id = None;
    let mut latest = false;
    let mut plain = false;
    let mut json = false;
    for arg in args {
        match arg.as_str() {
            "--latest" => latest = true,
            "--plain" => plain = true,
            "--json" => json = true,
            "--help" | "-h" => {
                eprintln!("usage: qaren watch [<run-id> | --latest] [--plain] [--json]");
                return ExitCode::SUCCESS;
            }
            value if !value.starts_with('-') && id.is_none() => id = Some(value.to_string()),
            _ => {
                eprintln!("usage: qaren watch [<run-id> | --latest] [--plain] [--json]");
                return ExitCode::from(2);
            }
        }
    }
    let target = match (id, latest) {
        (Some(id), false) => qaren::watch::Target::RunId(id),
        (None, true) => qaren::watch::Target::Latest,
        _ => {
            eprintln!("usage: qaren watch [<run-id> | --latest] [--plain] [--json]");
            return ExitCode::from(2);
        }
    };
    let code = match runs_root() {
        Ok(root) => qaren::watch::watch(
            &root,
            qaren::watch::WatchArgs {
                target,
                plain,
                json,
            },
        ),
        Err(_) => 1,
    };
    if code != 0 {
        eprintln!(
            "qaren watch: {}",
            match code {
                1 => "no such run",
                2 => "invalid run id",
                _ => "telemetry unavailable",
            }
        );
    }
    ExitCode::from(code)
}

fn receipt_exit_code(result: ReceiptResult) -> u8 {
    match result {
        ReceiptResult::Ready
        | ReceiptResult::Cleaned
        | ReceiptResult::Planned
        | ReceiptResult::Prewarmed
        | ReceiptResult::Working
        | ReceiptResult::Pass
        | ReceiptResult::Published => 0,
        ReceiptResult::Failed | ReceiptResult::Fail => 1,
        ReceiptResult::Unknown => 3,
        ReceiptResult::Refused => 4,
    }
}

fn check_video_summary(receipt: &Receipt) -> Vec<String> {
    if receipt.verb != "check" {
        return Vec::new();
    }
    [("video", "video"), ("video_file", "video file")]
        .into_iter()
        .filter_map(|(key, label)| {
            receipt
                .outcomes
                .get(key)
                .map(|value| format!("{label}: {value}"))
        })
        .collect()
}

fn check_play_protect_summary(receipt: &Receipt) -> Option<String> {
    if receipt.verb != "check" {
        return None;
    }
    receipt
        .play_protect
        .as_ref()
        .map(|summary| format!("play protect: {}", summary.summary_line()))
}

fn result_str(result: ReceiptResult) -> &'static str {
    match result {
        ReceiptResult::Ready => "ready",
        ReceiptResult::Working => "working",
        ReceiptResult::Failed => "failed",
        ReceiptResult::Cleaned => "cleaned",
        ReceiptResult::Refused => "refused",
        ReceiptResult::Unknown => "unknown",
        ReceiptResult::Planned => "planned",
        ReceiptResult::Prewarmed => "prewarmed",
        ReceiptResult::Pass => "pass",
        ReceiptResult::Fail => "fail",
        ReceiptResult::Published => "published",
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn only_a_check_summary_prints_its_video_lines() {
        use qaren::receipt::{Receipt, ReceiptResult};
        for verb in ["check", "pr"] {
            let mut receipt = Receipt::new(verb, "run", ReceiptResult::Pass, "cleaned", "t".into());
            assert!(super::check_video_summary(&receipt).is_empty());
            receipt.outcomes.insert("video".into(), "available".into());
            receipt
                .outcomes
                .insert("video_file".into(), "media/video-published.mp4".into());
            let expected: &[&str] = if verb == "check" {
                &["video: available", "video file: media/video-published.mp4"]
            } else {
                &[]
            };
            assert_eq!(super::check_video_summary(&receipt), expected);
        }
    }

    #[test]
    fn play_protect_stderr_is_check_only_and_names_the_observed_outcome() {
        use qaren::receipt::{Receipt, ReceiptResult};
        use qaren::runrecord::PlayProtectSummary;
        use serde_json::json;
        let mut receipt = Receipt::new(
            "check",
            "check-test",
            ReceiptResult::Pass,
            "cleaned",
            "t".into(),
        );
        assert_eq!(super::check_play_protect_summary(&receipt), None);
        let declined =
            json!({"phase": "install", "outcome": "declined", "declined": true, "pressed": true});
        let cleared = json!({"phase": "open", "outcome": "cleared", "declined": false, "pressed": false, "reason": "moved"});
        let manual = json!({"phase": "install", "outcome": "left_to_operator", "declined": false, "pressed": false, "reason": "cleared_during_install"});
        let unresolved = json!({"phase": "mid_walk", "outcome": "unresolved", "declined": false, "pressed": true, "reason": "not_closed"});
        for (auto, status, pressed, declined_count, left, unresolved_count, entries, expected) in [
            (true, "none", 0, 0, 0, 0, vec![], "0 shown"),
            (false, "none", 0, 0, 0, 0, vec![], "0 shown (auto-decline disabled)"),
            (true, "declined", 1, 1, 0, 0, vec![declined.clone()], "1 shown, 1 declined (install: 1 declined)"),
            (true, "declined", 1, 1, 0, 0, vec![declined, cleared.clone()], "2 shown, 1 declined, 1 cleared without press (install: 1 declined; open: 1 cleared without press)"),
            (true, "cleared", 0, 0, 0, 0, vec![cleared], "1 shown, 0 declined, 1 cleared without press (open: 1 cleared without press)"),
            (false, "left_to_operator", 0, 0, 1, 0, vec![manual], "1 shown, 0 declined, 1 left to operator (install: 1 left to operator; auto-decline disabled)"),
            (true, "unresolved", 1, 0, 0, 1, vec![unresolved], "1 shown, 1 pressed, 0 declined, 1 unresolved (mid_walk: 1 unresolved)"),
        ] {
            let summary: PlayProtectSummary = serde_json::from_value(json!({
                "auto_decline": auto, "status": status, "prompt_shown": !entries.is_empty(),
                "shown": entries.len(), "pressed": pressed, "declined": declined_count,
                "left_to_operator": left, "unresolved": unresolved_count, "outcomes": entries
            })).unwrap();
            assert!(summary.validate().is_ok());
            receipt.play_protect = Some(summary);
            assert_eq!(super::check_play_protect_summary(&receipt), Some(format!("play protect: {expected}")));
        }
        for (summary, expected) in [
            (PlayProtectSummary::not_reached(true), "not reached"),
            (
                PlayProtectSummary::not_reached(false),
                "not reached (auto-decline disabled)",
            ),
            (
                PlayProtectSummary::unresolved_interrupted(false),
                "unresolved (core_interrupted)",
            ),
            (
                PlayProtectSummary::unresolved_missing_core(true),
                "unresolved (core_result_missing)",
            ),
        ] {
            receipt.play_protect = Some(summary);
            assert_eq!(
                super::check_play_protect_summary(&receipt),
                Some(format!("play protect: {expected}"))
            );
        }
        for verb in ["pr", "status"] {
            receipt.verb = verb.into();
            assert_eq!(super::check_play_protect_summary(&receipt), None);
        }
    }

    #[test]
    fn native_cache_root_child() {
        use qaren::buildplan::*;
        let Some(role) = std::env::var_os("QAREN_TEST_CACHE_CHILD") else {
            return;
        };
        let root = super::native_cache_root().unwrap();
        let dir = store_dir(&root, "ios", "com.example.fixture", "rnfp1:abcd");
        if role == "publish" {
            let app =
                std::path::PathBuf::from(std::env::var_os("HOME").unwrap()).join("fixture.app");
            std::fs::create_dir_all(&app).unwrap();
            std::fs::write(app.join("fixture"), "harmless fixture").unwrap();
            let root = open_native_store_root(&root, true).unwrap().unwrap();
            let entry = root
                .entry(
                    std::path::Path::new("ios/com.example.fixture/rnfp1-abcd"),
                    true,
                )
                .unwrap()
                .unwrap();
            let copy = entry
                .copy_app(
                    &qaren::exec::MockRunner::new(),
                    &app,
                    std::ffi::OsStr::new("run"),
                    &hash_artifact(&app).unwrap(),
                )
                .unwrap();
            let record = StoreRecord {
                artifact: copy.retain(),
                built_at: "fixture".into(),
                candidate_sha: "a".repeat(40),
            };
            assert!(publish_store_record(&entry, &record).unwrap());
            std::fs::write(
                std::env::var_os("QAREN_TEST_CACHE_BARRIER").unwrap(),
                std::fs::read(dir.join(STORE_RECORD)).unwrap(),
            )
            .unwrap();
        } else {
            let before =
                std::fs::read(std::env::var_os("QAREN_TEST_CACHE_BARRIER").unwrap()).unwrap();
            let root = open_native_store_root(&root, false).unwrap().unwrap();
            let entry = root
                .entry(
                    std::path::Path::new("ios/com.example.fixture/rnfp1-abcd"),
                    false,
                )
                .unwrap()
                .unwrap();
            let record = load_store_record(&entry)
                .unwrap()
                .expect("second HOME must see the first publication");
            assert_eq!(
                hash_artifact(&record.artifact.path).unwrap(),
                record.artifact.sha256
            );
            let parts = std::collections::BTreeMap::new();
            let worktree =
                std::path::PathBuf::from(std::env::var_os("QAREN_TEST_WORKTREE").unwrap());
            assert!(!state_path(&worktree, "ios", "com.example.fixture").exists());
            assert_eq!(
                super::runs_root().unwrap(),
                std::path::PathBuf::from(std::env::var_os("HOME").unwrap()).join(".qaren/runs")
            );
            let inputs = DecisionInputs {
                platform: "ios",
                app_id: "com.example.fixture",
                worktree_root: &worktree,
                candidate_sha: "bbbb",
                fingerprint: "rnfp1:abcd",
                fingerprint_parts: &parts,
                fingerprint_complete: true,
                incompleteness: &[],
                expo_unavailable: None,
                scheme: Some("fixture"),
                force_clean: false,
                native_dir_exists: false,
                native_dir_in_candidate: false,
            };
            assert_eq!(
                decide(
                    &inputs,
                    &StateStatus::Missing,
                    Some((record, ArtifactStatus::Verified))
                )
                .decision,
                BuildDecision::Reuse
            );
            assert_eq!(std::fs::read(dir.join(STORE_RECORD)).unwrap(), before);
        }
    }

    #[test]
    fn native_cache_root_reuses_across_home_processes() {
        use std::os::unix::fs::DirBuilderExt;
        let fixture =
            std::env::temp_dir().join(format!("qaren-cache-process-{}", std::process::id()));
        std::fs::DirBuilder::new()
            .mode(0o700)
            .create(&fixture)
            .unwrap();
        let fixture = fixture.canonicalize().unwrap();
        for separate_worktrees in [false, true] {
            let case = fixture.join(if separate_worktrees {
                "separate"
            } else {
                "same"
            });
            std::fs::DirBuilder::new()
                .mode(0o700)
                .create(&case)
                .unwrap();
            for role in ["publish", "reuse"] {
                let output = std::process::Command::new(std::env::current_exe().unwrap())
                    .args(["--exact", "tests::native_cache_root_child", "--nocapture"])
                    .env("HOME", case.join(role))
                    // An exported QAREN_HOME outranks HOME, where the child expects its runs.
                    .env_remove("QAREN_HOME")
                    .env("QAREN_NATIVE_CACHE_ROOT", case.join("store"))
                    .env(
                        "QAREN_TEST_WORKTREE",
                        case.join(if separate_worktrees { role } else { "worktree" }),
                    )
                    .env("QAREN_TEST_CACHE_CHILD", role)
                    .env("QAREN_TEST_CACHE_BARRIER", case.join("published"))
                    .output()
                    .unwrap();
                assert!(
                    output.status.success(),
                    "{role}: {}{}",
                    String::from_utf8_lossy(&output.stdout),
                    String::from_utf8_lossy(&output.stderr)
                );
            }
        }
        std::fs::remove_dir_all(fixture).unwrap();
    }

    #[test]
    fn native_cache_root_adapter_child() {
        let Some(expected) = std::env::var_os("QAREN_TEST_EXPECT_CACHE") else {
            return;
        };
        if expected == "invalid" || expected == "utf8" {
            assert_eq!(
                super::native_cache_root().unwrap_err(),
                if expected == "utf8" {
                    "native cache root: path must be valid UTF-8"
                } else {
                    "native cache root: invalid absolute path"
                }
            );
        } else {
            assert_eq!(super::native_cache_root().unwrap().as_os_str(), expected);
        }
    }

    #[test]
    fn native_cache_root_adapter_preserves_presence_os_strings_and_default() {
        use std::os::unix::ffi::OsStringExt;
        let mut cases = vec![
            (
                Some(std::ffi::OsString::from("")),
                std::ffi::OsString::from("invalid"),
            ),
            (Some("relative".into()), "invalid".into()),
            (Some("/".into()), "invalid".into()),
            (Some("/private/./cache".into()), "invalid".into()),
            (Some("/private/../cache".into()), "invalid".into()),
            (
                Some("/private/exact-cache".into()),
                "/private/exact-cache".into(),
            ),
            (
                Some(std::ffi::OsString::from_vec(
                    b"/private/cache-\xff".to_vec(),
                )),
                "utf8".into(),
            ),
        ];
        #[cfg(target_os = "macos")]
        cases.push((
            None,
            qaren::buildplan::resolve_native_cache_root(None, unsafe { libc::geteuid() })
                .unwrap()
                .into_os_string(),
        ));
        #[cfg(not(target_os = "macos"))]
        cases.push((None, "/home-fixture/.qaren/native-cache".into()));
        for (explicit, expected) in cases {
            let mut child = std::process::Command::new(std::env::current_exe().unwrap());
            child
                .args([
                    "--exact",
                    "tests::native_cache_root_adapter_child",
                    "--nocapture",
                ])
                .env("HOME", "/home-fixture")
                .env("QAREN_HOME", "/irrelevant-qaren")
                .env("TMPDIR", "/irrelevant-temp")
                .env("XDG_CACHE_HOME", "/irrelevant-xdg")
                .env("QAREN_LOCK_ROOT", "/irrelevant-locks")
                .env("QAREN_TEST_EXPECT_CACHE", expected);
            if let Some(value) = explicit {
                child.env("QAREN_NATIVE_CACHE_ROOT", value);
            } else {
                child.env_remove("QAREN_NATIVE_CACHE_ROOT");
            }
            let output = child.output().unwrap();
            assert!(
                output.status.success(),
                "{}{}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            );
        }
    }

    #[test]
    fn check_uses_the_run_defaults_and_honors_a_small_step_override() {
        let names = ["QAREN_STEP_SECONDS", "QAREN_WALK_SECONDS"];
        let prior = names.map(std::env::var_os);
        for name in names {
            std::env::remove_var(name);
        }
        assert_eq!(
            super::check_budgets().step_seconds,
            super::DEFAULT_STEP_SECONDS
        );
        assert_eq!(
            super::check_budgets().walk_seconds,
            super::DEFAULT_WALK_SECONDS
        );
        std::env::set_var("QAREN_STEP_SECONDS", "5");
        assert_eq!(super::check_budgets().step_seconds, 5);
        assert_eq!(
            super::check_budgets().walk_seconds,
            super::DEFAULT_WALK_SECONDS
        );
        for (name, value) in names.into_iter().zip(prior) {
            match value {
                Some(value) => std::env::set_var(name, value),
                None => std::env::remove_var(name),
            }
        }
    }

    #[test]
    fn runtime_dir_prefers_the_env_var_then_the_installed_layout_then_the_checkout() {
        let root = std::env::temp_dir().join(format!("qaren-runtime-dir-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let install = root.join("install");
        std::fs::create_dir_all(install.join("bin")).unwrap();
        std::fs::create_dir_all(install.join("runtime/qa")).unwrap();
        let exe = install.join("bin/qaren");

        assert_eq!(
            qaren::run::runtime_dir_from(Some("/explicit".into()), Some(exe.clone())),
            std::path::PathBuf::from("/explicit")
        );

        let checkout = install.join("bin/../../../qaren-core/dist");
        assert_eq!(
            qaren::run::runtime_dir_from(None, Some(exe.clone())),
            checkout
        );

        std::fs::write(install.join("runtime/qa/walk.js"), "").unwrap();
        let installed = install.join("runtime").canonicalize().unwrap();
        assert_eq!(
            qaren::run::runtime_dir_from(None, Some(exe.clone())),
            installed
        );
        assert_eq!(
            qaren::run::runtime_dir_from(Some("".into()), Some(exe)),
            installed
        );
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn runtime_dir_follows_a_symlinked_binary_to_its_installed_runtime() {
        let root = std::env::temp_dir().join(format!("qaren-runtime-link-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let install = root.join("install");
        std::fs::create_dir_all(install.join("bin")).unwrap();
        std::fs::create_dir_all(install.join("runtime/qa")).unwrap();
        std::fs::create_dir_all(root.join("links")).unwrap();
        std::fs::write(install.join("bin/qaren"), "").unwrap();
        std::fs::write(install.join("runtime/qa/walk.js"), "").unwrap();
        let link = root.join("links/qaren");
        std::os::unix::fs::symlink(install.join("bin/qaren"), &link).unwrap();

        assert_eq!(
            qaren::run::runtime_dir_from(None, Some(link)),
            install.join("runtime").canonicalize().unwrap()
        );
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn a_refused_receipt_exits_four_not_one() {
        assert_eq!(super::receipt_exit_code(super::ReceiptResult::Refused), 4);
        assert_eq!(super::receipt_exit_code(super::ReceiptResult::Fail), 1);
    }
}
