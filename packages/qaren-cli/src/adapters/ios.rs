use crate::exec::{CmdSpec, PrivateOutput, Runner};
use crate::failure::{Failure, FailureCode};
use crate::package_manager::Manager;
use crate::pnpm_start::{AppStart, StartStop};
use crate::scenario::IosWorkspaceBuild;
use std::path::{Path, PathBuf};
use std::time::Duration;

pub fn require_build(
    runner: &mut dyn Runner,
    project_root: &Path,
    workspace: Option<&IosWorkspaceBuild>,
) -> Result<(), crate::failure::Failure> {
    require_build_for(runner, project_root, workspace, Manager::Pnpm, true)
}

// The probe asks the same Expo CLI the build launches: `node_modules/.bin/expo` for pnpm, and for npm
// the package's own `expo/bin/cli` through node. No pnpm runs, so a dry run can ask before the install: `installed` says
// whether a Node that the app pins has to be there.
pub fn require_build_for(
    runner: &mut dyn Runner,
    project_root: &Path,
    workspace: Option<&IosWorkspaceBuild>,
    manager: Manager,
    installed: bool,
) -> Result<(), crate::failure::Failure> {
    if let Some(workspace) = workspace {
        return validate_workspace(project_root, workspace);
    }
    use std::os::unix::fs::PermissionsExt;
    let refused = crate::failure::Failure::new(
        "preflight",
        crate::failure::FailureCode::IosBuildCapabilityUnavailable,
        "app-local Expo CLI does not prove generic iOS build-only support with --output and --no-bundler",
        "use an app-local Expo CLI supporting generic build-only output, or configure ios.build.workspace and ios.build.scheme for an existing native workspace",
    );
    let help = if manager == Manager::Pnpm {
        let expo = crate::pnpm_start::expo_start_file(project_root);
        match std::fs::metadata(&expo) {
            Ok(meta) if meta.is_file() && meta.permissions().mode() & 0o111 != 0 => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return Err(StartStop::StartFileMissing.failure("preflight"));
            }
            _ => return Err(refused),
        }
        let pin = if installed {
            crate::package_manager::installed_pin(project_root, "preflight")?
        } else {
            crate::package_manager::planned_pin(project_root)
        };
        let mut help = CmdSpec::new(
            "expo-ios-build-help",
            &expo.to_string_lossy(),
            &["run:ios", "--help"],
            15,
        );
        help.app_start = Some(AppStart::expo_without_pnpm(project_root, pin));
        help
    } else {
        if !std::fs::metadata(project_root.join("node_modules/expo/bin/cli"))
            .is_ok_and(|meta| meta.is_file())
        {
            return Err(refused);
        }
        crate::package_manager::planned_app_cli_spec(
            CmdSpec::new(
                "expo-ios-build-help",
                "pnpm",
                &["exec", "expo", "run:ios", "--help"],
                15,
            ),
            manager,
            project_root,
        )
    };
    let output = runner.run_private(
        &help
            .cwd(project_root)
            .env_remove("CI")
            .env("EXPO_NO_TELEMETRY", "1")
            .env("EXPO_OFFLINE", "1")
            .env("COREPACK_ENABLE_NETWORK", "0")
            .env("NO_COLOR", "1"),
        &[],
    );
    if let Some(stop) = output.start_stop() {
        return Err(stop.failure("preflight"));
    }
    let option = |flag: &str| {
        output.stdout().lines().find_map(|line| {
            let line = line.trim_start();
            let line = line
                .strip_prefix("-d, ")
                .or_else(|| line.strip_prefix("-o, "))
                .unwrap_or(line);
            line.strip_prefix(flag)
                .and_then(|tail| tail.strip_prefix(' '))
        })
    };
    if !output.clean()
        || output.stdout().len() > 64 * 1024
        || option("--no-bundler").is_none()
        || !option("--output").is_some_and(|tail| tail.starts_with("<path>"))
        || !option("--device").is_some_and(|tail| tail.contains("\"generic\" for build-only"))
    {
        return Err(refused);
    }
    Ok(())
}

pub fn validate_workspace(project_root: &Path, spec: &IosWorkspaceBuild) -> Result<(), Failure> {
    let refused = || {
        Failure::new(
            "preflight",
            FailureCode::IosBuildCapabilityUnavailable,
            "explicit iOS build requires a plain workspace directory and contents.xcworkspacedata file",
            "provide an existing project-relative workspace under ios/ and an explicit scheme",
        )
    };
    spec.validate().map_err(|_| refused())?;
    if !std::fs::symlink_metadata(project_root).is_ok_and(|meta| meta.is_dir()) {
        return Err(refused());
    }
    let mut path = project_root.to_path_buf();
    for component in Path::new(&spec.workspace).components() {
        path.push(component);
        if !std::fs::symlink_metadata(&path).is_ok_and(|meta| meta.is_dir()) {
            return Err(refused());
        }
    }
    if !std::fs::symlink_metadata(path.join("contents.xcworkspacedata"))
        .is_ok_and(|meta| meta.is_file())
    {
        return Err(refused());
    }
    Ok(())
}

pub fn xcode_version_spec() -> CmdSpec {
    CmdSpec::new("xcode-version", "xcodebuild", &["-version"], 30)
}

pub fn swift_version_spec() -> CmdSpec {
    CmdSpec::new("swift-version", "xcrun", &["swift", "--version"], 10)
}

pub fn list_runtimes_spec() -> CmdSpec {
    CmdSpec::new(
        "simctl-list-runtimes",
        "xcrun",
        &["simctl", "list", "runtimes", "--json"],
        30,
    )
}

pub fn list_devicetypes_spec() -> CmdSpec {
    CmdSpec::new(
        "simctl-list-devicetypes",
        "xcrun",
        &["simctl", "list", "devicetypes", "--json"],
        30,
    )
}

// (name, identifier) of each installed device type.
pub fn parse_devicetypes(list_json: &str) -> Vec<(String, String)> {
    let parsed: serde_json::Value = serde_json::from_str(list_json).unwrap_or_default();
    parsed
        .get("devicetypes")
        .and_then(serde_json::Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|t| {
            Some((
                t.get("name")?.as_str()?.to_string(),
                t.get("identifier")?.as_str()?.to_string(),
            ))
        })
        .collect()
}

// (name, identifier) of each available iOS runtime; `simctl create` accepts either.
pub fn parse_available_runtimes(list_json: &str) -> Vec<(String, String)> {
    let parsed: serde_json::Value = serde_json::from_str(list_json).unwrap_or_default();
    let field = |runtime: &serde_json::Value, key: &str| {
        runtime
            .get(key)
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default()
            .to_string()
    };
    parsed
        .get("runtimes")
        .and_then(serde_json::Value::as_array)
        .into_iter()
        .flatten()
        .filter(|runtime| {
            runtime
                .get("isAvailable")
                .and_then(serde_json::Value::as_bool)
                == Some(true)
                && runtime.get("platform").and_then(serde_json::Value::as_str) == Some("iOS")
        })
        .map(|runtime| (field(runtime, "name"), field(runtime, "identifier")))
        .collect()
}

pub fn sim_name(run_id: &str) -> String {
    format!("qaren-{run_id}")
}

pub fn pool_sim_name(run_id: &str) -> String {
    format!("qaren-pool-{run_id}")
}

pub fn keychain_reset_spec(udid: &str) -> CmdSpec {
    CmdSpec::new(
        "simctl-keychain-reset",
        "xcrun",
        &["simctl", "keychain", udid, "reset"],
        30,
    )
}

pub fn create_spec(name: &str, device_type: &str, runtime: &str) -> CmdSpec {
    CmdSpec::new(
        "simctl-create",
        "xcrun",
        &["simctl", "create", name, device_type, runtime],
        120,
    )
}

pub fn bootstatus_spec(udid: &str, deadline_seconds: u64) -> CmdSpec {
    CmdSpec::new(
        "simctl-bootstatus",
        "xcrun",
        &["simctl", "bootstatus", udid, "-b"],
        deadline_seconds,
    )
}

pub fn canonical_udid(udid: &str) -> Option<String> {
    (udid.len() == 36
        && udid.bytes().enumerate().all(|(i, b)| match i {
            8 | 13 | 18 | 23 => b == b'-',
            _ => b.is_ascii_hexdigit(),
        }))
    .then(|| udid.to_ascii_uppercase())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SimState {
    Booted,
    Shutdown,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Simulator {
    pub udid: String,
    pub name: String,
    pub device_type: String,
    pub runtime: String,
    pub state: SimState,
}

fn parse_sim(runtime: &str, device: &serde_json::Value) -> Option<Simulator> {
    let field = |key: &str| device.get(key).and_then(|v| v.as_str()).unwrap_or("");
    let sim = Simulator {
        udid: field("udid").to_string(),
        name: field("name").to_string(),
        device_type: field("deviceTypeIdentifier").to_string(),
        runtime: runtime.to_string(),
        state: match field("state") {
            "Booted" => SimState::Booted,
            "Shutdown" => SimState::Shutdown,
            _ => return None,
        },
    };
    if sim.udid.is_empty() || sim.device_type.is_empty() {
        return None;
    }
    Some(sim)
}

// Booted iOS simulators only; paired watchOS/tvOS runtimes are not walk targets.
pub fn parse_booted_sims(parsed: &serde_json::Value) -> Option<Vec<Simulator>> {
    let devices = parsed.get("devices")?.as_object()?;
    let mut out = Vec::new();
    for (runtime, list) in devices {
        if !runtime.contains("SimRuntime.iOS") {
            continue;
        }
        for device in list.as_array()? {
            if device.get("state").and_then(|s| s.as_str()) != Some("Booted") {
                continue;
            }
            out.push(parse_sim(runtime, device)?);
        }
    }
    Some(out)
}

pub fn parse_selected_sim(list_json: &str, udid: &str) -> Option<Simulator> {
    let parsed: serde_json::Value = serde_json::from_str(list_json).ok()?;
    parse_selected_sim_value(&parsed, udid)
}

pub fn parse_selected_sim_value(parsed: &serde_json::Value, udid: &str) -> Option<Simulator> {
    let udid = canonical_udid(udid)?;
    let devices = parsed.get("devices")?.as_object()?;
    let mut selected = None;
    for (runtime, list) in devices {
        for device in list.as_array()? {
            let observed = device.get("udid")?.as_str()?;
            if !observed.eq_ignore_ascii_case(&udid) {
                continue;
            }
            if selected.is_some()
                || observed != udid
                || !device.get("isAvailable")?.as_bool()?
                || runtime
                    .strip_prefix("com.apple.CoreSimulator.SimRuntime.iOS-")?
                    .is_empty()
            {
                return None;
            }
            let sim = parse_sim(runtime, device)?;
            if sim.name.trim().is_empty() || sim.device_type.trim().is_empty() {
                return None;
            }
            selected = Some(sim);
        }
    }
    selected
}

pub fn list_devices_spec() -> CmdSpec {
    CmdSpec::new(
        "simctl-list",
        "xcrun",
        &["simctl", "list", "devices", "-j"],
        30,
    )
}

// The simulator's data directory as `simctl list -j` names it; an empty string is no path.
pub fn parse_sim_data_path(list_json: &str, udid: &str) -> Option<PathBuf> {
    serde_json::from_str::<serde_json::Value>(list_json)
        .ok()?
        .get("devices")?
        .as_object()?
        .values()
        .filter_map(|v| v.as_array())
        .flatten()
        .find(|device| device["udid"].as_str() == Some(udid))?["dataPath"]
        .as_str()
        .filter(|path| !path.is_empty())
        .map(PathBuf::from)
}

// The simulator's system log store under its checked data directory, or why it is refused.
pub fn log_store_path(data_path: &Path, udid: &str) -> Result<PathBuf, String> {
    if !data_path.is_absolute() {
        return Err(format!("{} is not absolute", data_path.display()));
    }
    let data = std::fs::canonicalize(data_path)
        .map_err(|e| format!("{} cannot be resolved: {e}", data_path.display()))?;
    let mut tail = data.components().rev().map(|c| c.as_os_str().to_str());
    let owned = tail.next() == Some(Some("data"))
        && tail.next().flatten().is_some_and(|name| name.eq_ignore_ascii_case(udid))
        && tail.next() == Some(Some("Devices"))
        && tail.next() == Some(Some("CoreSimulator"));
    if !owned {
        return Err(format!(
            "{} does not end with CoreSimulator/Devices/{udid}/data",
            data.display()
        ));
    }
    let mut component = data.clone();
    for part in ["var", "db", "diagnostics"] {
        component.push(part);
        match std::fs::symlink_metadata(&component) {
            Ok(meta) if meta.file_type().is_symlink() => {
                return Err(format!("{} is a symlink", component.display()))
            }
            Ok(_) => {}
            // The store may be absent; nothing below a missing component can exist.
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => break,
            Err(e) => return Err(format!("{} cannot be read: {e}", component.display())),
        }
    }
    Ok(data.join("var/db/diagnostics"))
}

// One bounded `simctl list` read of a device-budget inventory proof.
pub const INVENTORY_READ_TIMEOUT: Duration = Duration::from_secs(10);

pub struct InventoryRead<'a> {
    pub attempts: u32,
    pub per_read_timeout: Duration,
    pub pause: Duration,
    pub deadline_ms: Option<u64>,
    pub cwd: Option<PathBuf>,
    pub env: Vec<(String, String)>,
    pub between: &'a mut dyn FnMut(&dyn Runner) -> Result<(), Failure>,
}

impl<'a> InventoryRead<'a> {
    pub fn device(
        deadline_ms: u64,
        between: &'a mut dyn FnMut(&dyn Runner) -> Result<(), Failure>,
    ) -> Self {
        Self {
            attempts: 3,
            per_read_timeout: INVENTORY_READ_TIMEOUT,
            pause: Duration::from_secs(2),
            deadline_ms: Some(deadline_ms),
            cwd: None,
            env: Vec::new(),
            between,
        }
    }

    // Proof after a boot or shutdown: its own fixed budget (3 × 10 s reads, 2 × 2 s pauses),
    // so a slow but successful device change never leaves the proof without a read.
    pub fn after_effect(between: &'a mut dyn FnMut(&dyn Runner) -> Result<(), Failure>) -> Self {
        Self {
            deadline_ms: None,
            ..Self::device(0, between)
        }
    }
}

#[derive(Debug)]
pub struct Inventory {
    pub value: serde_json::Value,
    pub attempts: u32,
    pub latency_ms: u64,
}

#[derive(Debug)]
pub enum InventoryReadLast {
    TimedOut { timeout_ms: u64 },
    // Receipts show only the exit; doctor shows the redacted summary.
    Failed { exit: String, summary: String },
    Unparseable,
    TooLarge,
    DeadlineSpent,
    Interrupted(Box<Failure>),
}

#[derive(Debug)]
pub struct InventoryUnavailable {
    pub attempts: u32,
    pub latency_ms: u64,
    pub last: InventoryReadLast,
}

impl InventoryUnavailable {
    pub fn detail(&self) -> String {
        let last = match &self.last {
            InventoryReadLast::TimedOut { timeout_ms } => {
                format!("timed out after {:.1} s", *timeout_ms as f64 / 1000.0)
            }
            InventoryReadLast::Failed { exit, .. } => format!("command failed: exit={exit}"),
            InventoryReadLast::Unparseable => "unreadable inventory".into(),
            InventoryReadLast::TooLarge => "inventory reached the 1 MiB limit".into(),
            InventoryReadLast::DeadlineSpent => "deadline spent".into(),
            InventoryReadLast::Interrupted(_) => "run cancelled".into(),
        };
        format!(
            "simctl list did not answer usably in {} attempts over {:.1} s (last: {last})",
            self.attempts,
            self.latency_ms as f64 / 1000.0
        )
    }

    pub fn into_failure(self, stage: &str, code: FailureCode) -> Failure {
        let detail = self.detail();
        if let InventoryReadLast::Interrupted(failure) = self.last {
            return *failure;
        }
        Failure::new(stage, code, detail, "the simulator service is overloaded or wedged; wait for the Mac's load to drop, then re-run; `qaren doctor` shows the service row")
    }
}

pub fn read_inventory(
    runner: &mut dyn Runner,
    opts: InventoryRead<'_>,
) -> Result<Inventory, InventoryUnavailable> {
    let start = runner.monotonic_ms();
    let mut attempts = 0;
    let mut last = InventoryReadLast::DeadlineSpent;
    let unavailable = |runner: &dyn Runner, attempts, last| InventoryUnavailable {
        attempts,
        latency_ms: runner.monotonic_ms().saturating_sub(start),
        last,
    };
    loop {
        if let Err(failure) = (opts.between)(runner) {
            return Err(unavailable(
                runner,
                attempts,
                InventoryReadLast::Interrupted(Box::new(failure)),
            ));
        }
        let remaining = opts.deadline_ms.map_or(u64::MAX, |deadline| {
            deadline.saturating_sub(runner.monotonic_ms())
        });
        let timeout_ms = (opts.per_read_timeout.as_millis() as u64).min(remaining);
        if timeout_ms < 1000 {
            return Err(unavailable(
                runner,
                attempts,
                InventoryReadLast::DeadlineSpent,
            ));
        }
        if attempts >= opts.attempts {
            return Err(unavailable(runner, attempts, last));
        }
        let mut spec = list_devices_spec();
        spec.timeout_seconds = timeout_ms / 1000;
        spec.cwd = opts.cwd.clone();
        spec.env = opts.env.clone();
        let output = runner.run(&spec);
        attempts += 1;
        if let Err(failure) = (opts.between)(runner) {
            return Err(unavailable(
                runner,
                attempts,
                InventoryReadLast::Interrupted(Box::new(failure)),
            ));
        }
        last = if output.timed_out {
            InventoryReadLast::TimedOut {
                timeout_ms: spec.timeout_seconds * 1000,
            }
        } else if !output.ok() {
            InventoryReadLast::Failed {
                exit: output
                    .exit_code
                    .map_or("signal".into(), |code| code.to_string()),
                summary: output.summary(),
            }
        } else if output.stdout.len() >= 1024 * 1024 {
            InventoryReadLast::TooLarge
        } else if !output.stderr.is_empty() {
            InventoryReadLast::Unparseable
        } else {
            match serde_json::from_str::<serde_json::Value>(&output.stdout) {
                Ok(value)
                    if value
                        .get("devices")
                        .and_then(serde_json::Value::as_object)
                        .is_some_and(|devices| {
                            devices.values().all(serde_json::Value::is_array)
                        }) =>
                {
                    return Ok(Inventory {
                        value,
                        attempts,
                        latency_ms: runner.monotonic_ms().saturating_sub(start),
                    });
                }
                _ => InventoryReadLast::Unparseable,
            }
        };
        if attempts < opts.attempts {
            let remaining = opts.deadline_ms.map_or(u64::MAX, |deadline| {
                deadline.saturating_sub(runner.monotonic_ms())
            });
            // No read can start after this pause: stop now instead of sleeping for nothing.
            if remaining < (opts.pause.as_millis() as u64).saturating_add(1000) {
                return Err(unavailable(
                    runner,
                    attempts,
                    InventoryReadLast::DeadlineSpent,
                ));
            }
            runner.sleep(opts.pause.min(Duration::from_millis(remaining)));
        }
    }
}

pub fn app_container_spec(udid: &str, app_id: &str) -> CmdSpec {
    CmdSpec::new(
        "simctl-app-container",
        "xcrun",
        &["simctl", "get_app_container", udid, app_id, "app"],
        20,
    )
}

pub fn launchctl_list_spec(udid: &str) -> CmdSpec {
    CmdSpec::new(
        "simctl-launchctl",
        "xcrun",
        &["simctl", "spawn", udid, "launchctl", "list"],
        20,
    )
}

pub fn terminate_spec(udid: &str, bundle_id: &str) -> CmdSpec {
    CmdSpec::new(
        "simctl-terminate",
        "xcrun",
        &["simctl", "terminate", udid, bundle_id],
        20,
    )
}

pub fn install_app_spec(udid: &str, app_path: &Path) -> CmdSpec {
    CmdSpec::new(
        "simctl-install",
        "xcrun",
        &["simctl", "install", udid, &app_path.to_string_lossy()],
        120,
    )
}

// The install coordinator answers this way on a simulator's first boot before its stores are usable; stderr only.
pub fn install_refusal_is_transient(stderr: &str) -> bool {
    let s = stderr.to_ascii_lowercase();
    s.split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
        .any(|word| word == "ixerrordomain")
        && (s.contains("promise") || s.contains("metadata"))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AppPresence {
    Installed,
    ProvenAbsent,
    Unknown,
}

pub fn probe_app_presence(runner: &mut dyn Runner, udid: &str, app_id: &str) -> AppPresence {
    let output = runner.run_private(
        &CmdSpec::new(
            "simctl-listapps",
            "xcrun",
            &["simctl", "listapps", udid],
            30,
        ),
        &[],
    );
    if !output.clean() {
        return AppPresence::Unknown;
    }
    let converted = runner.run_private(
        &CmdSpec::new(
            "app-list-json",
            "plutil",
            &["-convert", "json", "-o", "-", "-"],
            10,
        ),
        output.stdout().as_bytes(),
    );
    if !converted.clean() {
        return AppPresence::Unknown;
    }
    let Ok(serde_json::Value::Object(apps)) = serde_json::from_str(converted.stdout()) else {
        return AppPresence::Unknown;
    };
    if apps.iter().any(|(id, info)| {
        info.get("CFBundleIdentifier")
            .and_then(serde_json::Value::as_str)
            != Some(id.as_str())
    }) {
        return AppPresence::Unknown;
    }
    if apps.contains_key(app_id) {
        AppPresence::Installed
    } else {
        AppPresence::ProvenAbsent
    }
}

// Mirrors RN_FAST_RUNNER_APP_BUNDLE_ID in the runner's Xcode project.
pub const RUNNER_HOST_BUNDLE_ID: &str = "dev.lykhoyda.rndevagent.fastrunner";

// Xcode adds .xctrunner to RN_FAST_RUNNER_TEST_BUNDLE_ID for the XCTest host.
pub const RUNNER_TEST_HOST_BUNDLE_ID: &str = "dev.lykhoyda.rndevagent.fastrunner.uitests.xctrunner";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RunnerHostPresence {
    Present,
    Absent,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunnerHostInventory {
    pub bundle_ids: Vec<&'static str>,
    pub foreign_runner: bool,
}

impl RunnerHostInventory {
    pub(crate) fn presence(&self) -> RunnerHostPresence {
        if self.bundle_ids.is_empty() {
            RunnerHostPresence::Absent
        } else {
            RunnerHostPresence::Present
        }
    }
}

pub fn parse_runner_hosts(output: &str) -> RunnerHostPresence {
    parse_runner_host_inventory(output).map_or(RunnerHostPresence::Unknown, |inventory| {
        inventory.presence()
    })
}

pub fn parse_runner_host_inventory(output: &str) -> Option<RunnerHostInventory> {
    if output.len() >= 1024 * 1024
        || !output.ends_with('\n')
        || output
            .bytes()
            .any(|b| !b.is_ascii_graphic() && !matches!(b, b' ' | b'\t' | b'\n'))
    {
        return None;
    }
    let mut lines = output.lines();
    if !lines
        .next()
        .is_some_and(|line| line.split_whitespace().eq(["PID", "Status", "Label"]))
    {
        return None;
    }
    let mut labels = std::collections::HashSet::new();
    let mut bundle_ids = Vec::new();
    let mut foreign_runner = false;
    for row in lines {
        let cols: Vec<_> = row.split_whitespace().collect();
        if cols.len() != 3
            || (cols[0] != "-"
                && !(cols[0].bytes().all(|b| b.is_ascii_digit())
                    && cols[0].parse::<i32>().is_ok_and(|pid| pid > 0)))
            || cols[1].parse::<i32>().is_err()
            || !labels.insert(cols[2])
            || labels.len() > 16_384
        {
            return None;
        }
        let bundle = if let Some(label) = cols[2].strip_prefix("UIKitApplication:") {
            let Some((bundle, suffix)) = label.split_once('[') else {
                return None;
            };
            if bundle.is_empty()
                || !bundle
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b".-_".contains(&b))
            {
                return None;
            }
            let mut tail = suffix;
            loop {
                let Some((identifier, rest)) = tail.split_once(']') else {
                    return None;
                };
                if identifier.is_empty() || identifier.contains('[') {
                    return None;
                }
                if rest.is_empty() {
                    break;
                }
                let Some(next) = rest.strip_prefix('[') else {
                    return None;
                };
                tail = next;
            }
            bundle
        } else {
            cols[2]
        };
        if bundle != RUNNER_HOST_BUNDLE_ID && bundle != RUNNER_TEST_HOST_BUNDLE_ID {
            foreign_runner |=
                bundle.ends_with(".xctrunner") || bundle.starts_with(RUNNER_HOST_BUNDLE_ID);
        }
        if cols[0] != "-" {
            match bundle {
                RUNNER_HOST_BUNDLE_ID => {
                    if !bundle_ids.contains(&RUNNER_HOST_BUNDLE_ID) {
                        bundle_ids.push(RUNNER_HOST_BUNDLE_ID);
                    }
                }
                RUNNER_TEST_HOST_BUNDLE_ID => {
                    if !bundle_ids.contains(&RUNNER_TEST_HOST_BUNDLE_ID) {
                        bundle_ids.push(RUNNER_TEST_HOST_BUNDLE_ID);
                    }
                }
                _ => {}
            }
        }
    }
    (!labels.is_empty()).then_some(RunnerHostInventory {
        bundle_ids,
        foreign_runner,
    })
}

// The bundle of the one app job the simulator's launchd lists with this pid (AI-468). None unless the listing is
// complete and well formed and exactly one row has the pid, as an app.
pub fn app_bundle_for_pid(output: &str, pid: u32) -> Option<String> {
    parse_runner_host_inventory(output)?;
    let pid = pid.to_string();
    let mut found = None;
    for row in output.lines().skip(1) {
        let cols: Vec<_> = row.split_whitespace().collect();
        if cols[0] != pid {
            continue;
        }
        let (bundle, _) = cols[2].strip_prefix("UIKitApplication:")?.split_once('[')?;
        if found.replace(bundle.to_string()).is_some() {
            return None;
        }
    }
    found
}

pub fn probe_runner_host_inventory(
    runner: &mut dyn Runner,
    udid: &str,
) -> Option<RunnerHostInventory> {
    if canonical_udid(udid).as_deref() != Some(udid) {
        return None;
    }
    let inventory = runner.run(&list_devices_spec());
    if !inventory.ok() || !inventory.stderr.is_empty() || inventory.stdout.len() >= 1024 * 1024 {
        return None;
    }
    match parse_selected_sim(&inventory.stdout, udid).map(|sim| sim.state) {
        Some(SimState::Shutdown) => Some(RunnerHostInventory {
            bundle_ids: vec![],
            foreign_runner: false,
        }),
        Some(SimState::Booted) => {
            let output = runner.run(&launchctl_list_spec(udid));
            if output.ok() && output.stderr.is_empty() {
                parse_runner_host_inventory(&output.stdout)
            } else {
                None
            }
        }
        None => None,
    }
}

pub fn probe_runner_hosts(runner: &mut dyn Runner, udid: &str) -> RunnerHostPresence {
    probe_runner_host_inventory(runner, udid).map_or(RunnerHostPresence::Unknown, |inventory| {
        inventory.presence()
    })
}

pub fn uninstall_app_spec(udid: &str, app_id: &str) -> CmdSpec {
    CmdSpec::new(
        "simctl-uninstall",
        "xcrun",
        &["simctl", "uninstall", udid, app_id],
        60,
    )
}

// Expo dev-client preferences written before launch: no floating gear, launch menu or onboarding sheet.
pub fn devmenu_defaults_specs(udid: &str, app_id: &str) -> Vec<CmdSpec> {
    [
        ("EXDevMenuShowFloatingActionButton", "NO"),
        ("EXDevMenuShowsAtLaunch", "NO"),
        ("EXDevMenuIsOnboardingFinished", "YES"),
    ]
    .into_iter()
    .map(|(key, value)| {
        CmdSpec::new(
            "simctl-devmenu-defaults",
            "xcrun",
            &[
                "simctl", "spawn", udid, "defaults", "write", app_id, key, "-bool", value,
            ],
            20,
        )
    })
    .collect()
}

pub const LANE_LAYOUT: &str = "en_US@sw=QWERTY;hw=Automatic";
pub const LANE_LOCALE: &str = "en_US";
const LANE_DOMAINS: [&str; 2] = ["-g", "com.apple.Preferences"];
const LANE_KEYBOARD_OFF: [&str; 4] = [
    "KeyboardAutocorrection",
    "KeyboardPrediction",
    "KeyboardShowPredictionBar",
    "KeyboardAutocapitalization",
];

// (domain index, key, `defaults write` type and value, the value as `defaults export` prints it)
pub fn lane_defaults() -> Vec<(usize, &'static str, [&'static str; 2], &'static str)> {
    let mut pinned = vec![
        (
            0,
            "AppleLanguages",
            ["-array", "en"],
            "<array><string>en</string></array>",
        ),
        (
            0,
            "AppleLocale",
            ["-string", LANE_LOCALE],
            "<string>en_US</string>",
        ),
        (
            0,
            "AppleKeyboards",
            ["-array", LANE_LAYOUT],
            "<array><string>en_US@sw=QWERTY;hw=Automatic</string></array>",
        ),
    ];
    for domain in 0..LANE_DOMAINS.len() {
        for key in LANE_KEYBOARD_OFF {
            pinned.push((domain, key, ["-bool", "false"], "<false/>"));
        }
    }
    pinned
}

pub fn lane_read_specs(udid: &str) -> Vec<CmdSpec> {
    LANE_DOMAINS
        .iter()
        .map(|domain| {
            CmdSpec::new(
                "simctl-lane-read",
                "xcrun",
                &["simctl", "spawn", udid, "defaults", "export", domain, "-"],
                20,
            )
        })
        .collect()
}

pub fn lane_write_spec(udid: &str, entry: usize) -> CmdSpec {
    let (domain, key, [kind, value], _) = lane_defaults()[entry];
    CmdSpec::new(
        "simctl-lane-defaults",
        "xcrun",
        &[
            "simctl",
            "spawn",
            udid,
            "defaults",
            "write",
            LANE_DOMAINS[domain],
            key,
            kind,
            value,
        ],
        20,
    )
}

// shortcut: relies on `defaults export` putting top-level keys one tab deep (iOS 26.5 and 27); fails closed, use a plist parser if a runtime changes it.
fn exported_value(xml: &str, key: &str) -> Option<String> {
    let mut lines = xml
        .lines()
        .skip_while(|line| *line != format!("\t<key>{key}</key>"));
    lines.next()?;
    Some(
        lines
            .take_while(|line| *line != "</dict>" && !line.starts_with("\t<key>"))
            .map(str::trim)
            .collect(),
    )
}

// Indexes into lane_defaults() whose exported value differs; an unread domain counts as unpinned.
pub fn lane_unpinned(exports: &[Option<String>]) -> Vec<usize> {
    lane_defaults()
        .iter()
        .enumerate()
        .filter(|(_, (domain, key, _, exported))| {
            exports
                .get(*domain)
                .and_then(Option::as_deref)
                .and_then(|xml| exported_value(xml, key))
                .as_deref()
                != Some(*exported)
        })
        .map(|(entry, _)| entry)
        .collect()
}

pub fn hardware_keyboard_spec(home: &Path, udid: &str) -> CmdSpec {
    let plist = home.join("Library/Preferences/com.apple.iphonesimulator.plist");
    CmdSpec::new(
        "plistbuddy-hardware-keyboard",
        "/usr/libexec/PlistBuddy",
        &[
            "-c",
            &format!("Print :DevicePreferences:{udid}:ConnectHardwareKeyboard"),
            &plist.to_string_lossy(),
        ],
        10,
    )
}

// PlistBuddy creates a missing plist but not its directory, which an isolated HOME may lack.
pub fn simulator_preferences_dir_spec(home: &Path) -> CmdSpec {
    CmdSpec::new(
        "mkdir-simulator-preferences",
        "/bin/mkdir",
        &["-p", &home.join("Library/Preferences").to_string_lossy()],
        10,
    )
}

pub fn hardware_keyboard_write_spec(home: &Path, udid: &str, create: bool) -> CmdSpec {
    let mut spec = hardware_keyboard_spec(home, udid);
    spec.label = "plistbuddy-hardware-keyboard-write".to_string();
    spec.args[1] = if create {
        format!("Add :DevicePreferences:{udid}:ConnectHardwareKeyboard bool false")
    } else {
        format!("Set :DevicePreferences:{udid}:ConnectHardwareKeyboard false")
    };
    spec
}

pub fn parse_hardware_keyboard(output: &crate::exec::CmdOutput) -> Option<bool> {
    if !output.ok() {
        return None;
    }
    match output.stdout.trim() {
        "true" | "1" => Some(true),
        "false" | "0" => Some(false),
        _ => None,
    }
}

pub fn launch_spec(udid: &str, app_id: &str, metro_port: u16) -> CmdSpec {
    launch_spec_with_mock(udid, app_id, metro_port, None)
}

pub fn launch_spec_with_mock(
    udid: &str,
    app_id: &str,
    metro_port: u16,
    mock: Option<&crate::mock_scenario::MockLaunchSpec>,
) -> CmdSpec {
    // Expo stores its dev-menu tutorial finished, so it never covers a fresh install.
    let url = format!("http://127.0.0.1:{metro_port}/?disableOnboarding=1");
    let mut args = vec![
        "simctl",
        "launch",
        "--terminate-running-process",
        udid,
        app_id,
        "--initialUrl",
        url.as_str(),
    ];
    if let Some(mock) = mock {
        args.extend(["--qaren-mock-scenario", mock.name.as_str()]);
        args.extend(["--qaren-mock-nonce", mock.nonce.as_str()]);
    }
    CmdSpec::new("simctl-launch", "xcrun", &args, 60)
}

// check --continue-from: without --terminate-running-process simctl brings the running process to the
// front and prints its pid; launch arguments would be ignored by a running process, so none are passed.
pub fn foreground_spec(udid: &str, app_id: &str) -> CmdSpec {
    CmdSpec::new(
        "simctl-launch",
        "xcrun",
        &["simctl", "launch", udid, app_id],
        60,
    )
}

// simctl launch prints "<bundle id>: <pid>".
pub fn launched_pid(stdout: &str) -> Option<i32> {
    stdout
        .lines()
        .rev()
        .find_map(|line| line.rsplit_once(": ")?.1.trim().parse().ok())
}

// Installed-app mode: the installed build starts from its own first screen, with no Metro URL.
pub fn launch_installed_spec(udid: &str, app_id: &str) -> CmdSpec {
    CmdSpec::new(
        "simctl-launch",
        "xcrun",
        &[
            "simctl",
            "launch",
            "--terminate-running-process",
            udid,
            app_id,
        ],
        60,
    )
}

pub fn shutdown_spec(udid: &str) -> CmdSpec {
    CmdSpec::new(
        "simctl-shutdown",
        "xcrun",
        &["simctl", "shutdown", udid],
        120,
    )
}

#[derive(Debug)]
pub enum SelectedSimShutdown {
    AlreadyShutdown,
    ShutDown,
    InventoryInvalid,
    InventoryUnavailable(InventoryUnavailable),
    ShutdownFailed,
    ReadbackInvalid,
}

pub fn shutdown_selected_sim(
    runner: &mut dyn Runner,
    udid: &str,
    device_type: &str,
    runtime: &str,
) -> SelectedSimShutdown {
    let deadline = runner.monotonic_ms().saturating_add(120_000);
    shutdown_selected_sim_until(
        runner,
        udid,
        device_type,
        runtime,
        deadline,
        &mut |_| Ok(()),
    )
}

pub fn shutdown_selected_sim_until(
    runner: &mut dyn Runner,
    udid: &str,
    device_type: &str,
    runtime: &str,
    deadline_ms: u64,
    between: &mut dyn FnMut(&dyn Runner) -> Result<(), Failure>,
) -> SelectedSimShutdown {
    if canonical_udid(udid).as_deref() != Some(udid)
        || device_type.trim().is_empty()
        || runtime
            .strip_prefix("com.apple.CoreSimulator.SimRuntime.iOS-")
            .is_none_or(str::is_empty)
    {
        return SelectedSimShutdown::InventoryInvalid;
    }
    let before = match read_inventory(runner, InventoryRead::device(deadline_ms, between)) {
        Ok(inventory) => inventory,
        Err(unavailable) => return SelectedSimShutdown::InventoryUnavailable(unavailable),
    };
    let Some(sim) = parse_selected_sim_value(&before.value, udid)
        .filter(|sim| sim.device_type == device_type && sim.runtime == runtime)
    else {
        return SelectedSimShutdown::InventoryInvalid;
    };
    if sim.state == SimState::Shutdown {
        return SelectedSimShutdown::AlreadyShutdown;
    }
    if !runner.run(&shutdown_spec(udid)).ok() {
        return SelectedSimShutdown::ShutdownFailed;
    }
    let after = match read_inventory(runner, InventoryRead::after_effect(between)) {
        Ok(inventory) => inventory,
        Err(_) => return SelectedSimShutdown::ReadbackInvalid,
    };
    match parse_selected_sim_value(&after.value, udid) {
        Some(sim)
            if sim.state == SimState::Shutdown
                && sim.device_type == device_type
                && sim.runtime == runtime =>
        {
            SelectedSimShutdown::ShutDown
        }
        _ => SelectedSimShutdown::ReadbackInvalid,
    }
}

pub fn delete_spec(udid: &str) -> CmdSpec {
    CmdSpec::new("simctl-delete", "xcrun", &["simctl", "delete", udid], 120)
}

fn workspace_derived_data(output: &Path) -> PathBuf {
    output
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .join("ios-derived-data")
}

// Xcode's own products dir: a global CONFIGURATION_BUILD_DIR breaks use_frameworks! header paths.
pub fn workspace_products(output: &Path) -> PathBuf {
    workspace_derived_data(output).join("Build/Products/Debug-iphonesimulator")
}

pub fn build_spec(
    project_root: &Path,
    output: &Path,
    deadline_seconds: u64,
    workspace: Option<&IosWorkspaceBuild>,
    jobs: Option<std::num::NonZeroU32>,
    arm64_only: bool,
) -> CmdSpec {
    let spec = route_spec(project_root, output, deadline_seconds, workspace, jobs);
    // An environment value, so a project's own architecture settings still win.
    if arm64_only {
        spec.env("EXCLUDED_ARCHS", "x86_64")
    } else {
        spec
    }
}

fn route_spec(
    project_root: &Path,
    output: &Path,
    deadline_seconds: u64,
    workspace: Option<&IosWorkspaceBuild>,
    jobs: Option<std::num::NonZeroU32>,
) -> CmdSpec {
    if let Some(workspace) = workspace {
        let derived_data = workspace_derived_data(output);
        let mut spec = CmdSpec::new(
            "xcodebuild-ios",
            "xcrun",
            &[
                "xcodebuild",
                "-workspace",
                &project_root.join(&workspace.workspace).to_string_lossy(),
                "-scheme",
                &workspace.scheme,
                "-configuration",
                "Debug",
                "-sdk",
                "iphonesimulator",
                "-destination",
                "generic/platform=iOS Simulator",
                "-derivedDataPath",
                &derived_data.to_string_lossy(),
                // Certificate-free ad-hoc signing keeps entitlements such as keychain access on the simulator.
                "CODE_SIGNING_ALLOWED=YES",
                "CODE_SIGNING_REQUIRED=YES",
                "CODE_SIGN_IDENTITY=-",
                "CODE_SIGN_STYLE=Manual",
                "DEVELOPMENT_TEAM=",
                "PROVISIONING_PROFILE_SPECIFIER=",
                "build",
            ],
            deadline_seconds,
        )
        .without_pnpm_install()
        .cwd(project_root)
        .env_remove("CI")
        .env("EXPO_NO_TELEMETRY", "1")
        .env("RCT_NO_LAUNCH_PACKAGER", "1");
        if let Some(jobs) = jobs {
            spec.args
                .splice(1..1, ["-jobs".to_string(), jobs.to_string()]);
        }
        return spec;
    }
    CmdSpec::new(
        "expo-run-ios",
        "pnpm",
        &[
            "exec",
            "expo",
            "run:ios",
            "--device",
            "generic",
            "--no-bundler",
            "--output",
            &output.to_string_lossy(),
        ],
        deadline_seconds,
    )
    .without_pnpm_install()
    .cwd(project_root)
    .env_remove("CI")
    .env("EXPO_NO_TELEMETRY", "1")
}

// Ok: a simulator build compiles arm64 only (EXCLUDED_ARCHS=x86_64); Err: why it keeps every architecture.
pub fn arm64_only(
    arch_all: bool,
    user_env_has: impl Fn(&str) -> bool,
    apple_silicon_answer: impl FnOnce() -> Option<String>,
) -> Result<(), &'static str> {
    if arch_all {
        return Err("build.arch: all");
    }
    if ["EXCLUDED_ARCHS", "ARCHS", "ONLY_ACTIVE_ARCH"]
        .into_iter()
        .any(user_env_has)
    {
        return Err("set in the user's environment");
    }
    match apple_silicon_answer().as_deref().map(str::trim) {
        Some("1") => Ok(()),
        _ => Err("not Apple silicon"),
    }
}

// Inside the run's build directory; removed as soon as the build command ends.
pub const JOBS_WRAPPER_DIR: &str = ".qaren-xcodebuild";
const JOBS_MARKER: &str = "capped";

// PATH order as a lookup from `cwd` sees it: an empty or relative entry is relative to the command's directory.
fn on_path(path: &str, cwd: &Path, name: &str) -> Option<PathBuf> {
    use std::os::unix::fs::PermissionsExt;
    path.split(':')
        .map(|dir| cwd.join(dir).join(name))
        .find(|candidate| {
            std::fs::metadata(candidate)
                .is_ok_and(|meta| meta.is_file() && meta.permissions().mode() & 0o111 != 0)
        })
}

fn sh_quote(text: &str) -> String {
    format!("'{}'", text.replace('\'', "'\\''"))
}

// Expo starts xcodebuild by name with a fixed argument list, so the job cap
// reaches it as an xcodebuild found first on the expo command's PATH. It caps
// build invocations only and records each one in a marker the receipt reads.
// False, spec unchanged: no cap, or xcodebuild does not resolve on PATH.
pub fn cap_expo_jobs(
    spec: &mut CmdSpec,
    build_dir: &Path,
    path: Option<&str>,
    jobs: Option<std::num::NonZeroU32>,
) -> std::io::Result<bool> {
    use std::io::Write;
    use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
    let (Some(jobs), Some(path), Some(cwd)) = (jobs, path, spec.cwd.clone()) else {
        return Ok(false);
    };
    let dir = build_dir.join(JOBS_WRAPPER_DIR);
    let (Some(real), Some(dir_text)) = (on_path(path, &cwd, "xcodebuild"), dir.to_str()) else {
        return Ok(false);
    };
    let Some(real) = real.to_str().map(sh_quote) else {
        return Ok(false);
    };
    let marker = sh_quote(&format!("{dir_text}/{JOBS_MARKER}"));
    let script = format!(
        r#"#!/bin/sh
# Written by QaReN for one expo run:ios build: caps xcodebuild's concurrent build operations.
build=0
for arg in "$@"; do
  case "$arg" in
    -show*|-list*|-version*|-json*|-jobs*) build=0; break ;;
    -destination) build=1 ;;
  esac
done
if [ "$build" = 1 ]; then
  printf 'jobs {jobs}\n' >> {marker}
  exec {real} -jobs {jobs} "$@"
fi
exec {real} "$@"
"#
    );
    std::fs::DirBuilder::new().mode(0o700).create(&dir)?;
    std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o700)
        .open(dir.join("xcodebuild"))?
        .write_all(script.as_bytes())?;
    *spec = spec.clone().env("PATH", &format!("{dir_text}:{path}"));
    Ok(true)
}

// What the receipt may claim for a wrapped build: the cap only when the wrapper ran a build invocation.
pub fn expo_jobs_applied(build_dir: &Path, applied: &str) -> String {
    let marker = build_dir.join(JOBS_WRAPPER_DIR).join(JOBS_MARKER);
    if std::fs::read_to_string(marker).is_ok_and(|text| !text.trim().is_empty()) {
        applied.to_string()
    } else {
        "uncapped (the xcodebuild wrapper did not run)".to_string()
    }
}

fn app_bundles(output: &Path) -> Result<Vec<PathBuf>, String> {
    if !std::fs::symlink_metadata(output)
        .map_err(|e| format!("the build left no readable products directory: {e}"))?
        .is_dir()
    {
        return Err("build output is not a real directory".into());
    }
    let mut apps = Vec::new();
    for entry in std::fs::read_dir(output).map_err(|e| e.to_string())? {
        let path = entry.map_err(|e| e.to_string())?.path();
        if path.extension().is_some_and(|ext| ext == "app") {
            apps.push(path);
        }
    }
    apps.sort();
    Ok(apps)
}

pub fn built_app(output: &Path) -> Result<PathBuf, String> {
    match app_bundles(output)?.as_slice() {
        [app] => Ok(app.clone()),
        apps => Err(format!(
            "expected exactly one simulator .app, found {}",
            apps.len()
        )),
    }
}

// Xcode leaves every app of a scheme in one products directory: an App Clip lies beside its parent app.
pub fn built_workspace_app(
    runner: &mut dyn Runner,
    products: &Path,
    app_id: &str,
) -> Result<PathBuf, String> {
    let mut matching = Vec::new();
    let mut found = Vec::new();
    for app in app_bundles(products)? {
        let info = runner.run_private(&app_info_spec("ios-built-app-info", &app), &[]);
        let id = Some(&info)
            .filter(|info| info.clean())
            .and_then(|info| serde_json::from_str::<serde_json::Value>(info.stdout()).ok())
            .and_then(|info| info["CFBundleIdentifier"].as_str().map(str::to_string));
        let name = app.file_name().unwrap_or_default().to_string_lossy();
        found.push(format!(
            "{name} ({})",
            id.as_deref().unwrap_or("bundle identifier not readable")
        ));
        if id.as_deref() == Some(app_id) {
            matching.push(app);
        }
    }
    let found = if found.is_empty() {
        "none".to_string()
    } else {
        found.join(", ")
    };
    match matching.as_slice() {
        [app] => Ok(app.clone()),
        [] => Err(format!(
            "no built simulator .app has the bundle identifier {app_id}; found {found}"
        )),
        many => Err(format!(
            "{} built simulator .apps have the bundle identifier {app_id}; found {found}",
            many.len()
        )),
    }
}

fn app_info_spec(label: &str, app: &Path) -> CmdSpec {
    CmdSpec::new(
        label,
        "plutil",
        &[
            "-convert",
            "json",
            "-o",
            "-",
            &app.join("Info.plist").to_string_lossy(),
        ],
        10,
    )
}

pub fn verify_app(
    runner: &mut dyn Runner,
    path: &Path,
    app_id: &str,
    scheme: &str,
) -> Result<crate::buildplan::CachedArtifact, String> {
    use std::os::unix::fs::PermissionsExt;
    fn regular_tree(path: &Path) -> Result<(), String> {
        let meta = std::fs::symlink_metadata(path).map_err(|e| e.to_string())?;
        if meta.is_dir() {
            for entry in std::fs::read_dir(path).map_err(|e| e.to_string())? {
                regular_tree(&entry.map_err(|e| e.to_string())?.path())?;
            }
        } else if !meta.is_file() {
            return Err("app bundle contains a symlink or special file".into());
        }
        Ok(())
    }
    if !path.is_dir() || path.extension().is_none_or(|ext| ext != "app") {
        return Err("artifact is not an app bundle directory".into());
    }
    regular_tree(path)?;
    let info = runner.run_private(&app_info_spec("ios-app-info", path), &[]);
    if !info.clean() {
        return Err("app Info.plist could not be read".into());
    }
    let info: serde_json::Value =
        serde_json::from_str(info.stdout()).map_err(|_| "app Info.plist is not an object")?;
    if info["CFBundleIdentifier"].as_str() != Some(app_id)
        || info["CFBundlePackageType"].as_str() != Some("APPL")
        || info["CFBundleSupportedPlatforms"] != serde_json::json!(["iPhoneSimulator"])
        || !info["CFBundleURLTypes"].as_array().is_some_and(|types| {
            types.iter().any(|t| {
                t["CFBundleURLSchemes"]
                    .as_array()
                    .is_some_and(|s| s.iter().any(|s| s.as_str() == Some(scheme)))
            })
        })
    {
        return Err(
            "app bundle identity, simulator platform or launch scheme does not match".into(),
        );
    }
    let executable = info["CFBundleExecutable"]
        .as_str()
        .ok_or("app executable is missing")?;
    if executable.is_empty() || executable == "." || executable == ".." || executable.contains('/')
    {
        return Err("app executable is not a bundle-local filename".into());
    }
    let executable = path.join(executable);
    let meta = std::fs::metadata(&executable).map_err(|_| "app executable is missing")?;
    if !meta.is_file() || meta.len() < 4 || meta.permissions().mode() & 0o111 == 0 {
        return Err("app executable is not usable".into());
    }
    let binary = runner.run_private(
        &CmdSpec::new(
            "ios-app-platform",
            "xcrun",
            &["vtool", "-show-build", &executable.to_string_lossy()],
            10,
        ),
        &[],
    );
    let platforms: Vec<_> = binary
        .stdout()
        .lines()
        .filter_map(|line| line.trim().strip_prefix("platform "))
        .collect();
    if !binary.clean()
        || platforms.is_empty()
        || platforms.iter().any(|p| p.trim() != "IOSSIMULATOR")
    {
        return Err("app executable does not prove an iOS simulator build".into());
    }
    verify_initial_url_launcher(runner, path, &executable)?;
    Ok(crate::buildplan::CachedArtifact {
        path: path.to_path_buf(),
        sha256: crate::buildplan::hash_artifact(path)?,
        kind: crate::buildplan::ArtifactKind::AppBundle,
    })
}

// Large debug images print tens of MB of symbols; filter in the child so the capture stays bounded.
fn filtered_probe(label: &str, pipeline: &str, image: &Path) -> CmdSpec {
    CmdSpec::new(
        label,
        "/bin/bash",
        &[
            "-o",
            "pipefail",
            "-c",
            pipeline,
            "qaren-probe",
            &image.to_string_lossy(),
        ],
        20,
    )
}

// grep exits 1 when nothing matches; only then is the empty answer a success, so a failed reader still fails.
fn launcher_symbols_probe(image: &Path) -> CmdSpec {
    filtered_probe(
        "ios-app-launcher-symbols",
        "xcrun nm -j -U \"$1\" | { grep -F EXDevLauncherController || [ $? -eq 1 ]; }",
        image,
    )
}

fn launcher_argument_probe(image: &Path) -> CmdSpec {
    filtered_probe(
        "ios-app-launcher-arguments",
        "xcrun otool -v -s __TEXT __cstring \"$1\" | { grep -E '[[:space:]]--initialUrl$' || [ $? -eq 1 ]; }",
        image,
    )
}

const DEV_LAUNCHER_IMAGE: &str = "EXDevLauncher.framework/EXDevLauncher";

fn verify_initial_url_launcher(
    runner: &mut dyn Runner,
    app: &Path,
    executable: &Path,
) -> Result<(), String> {
    launcher_evidence(runner, app, executable).map_err(|cause| {
        format!("app does not prove support for direct Metro launch via --initialUrl: {cause}")
    })
}

fn launcher_evidence(runner: &mut dyn Runner, app: &Path, executable: &Path) -> Result<(), String> {
    if app.join("main.jsbundle").exists() {
        return Err(
            "the bundle contains main.jsbundle, so the app can run without Metro; use a Debug build"
                .into(),
        );
    }
    let mut image = executable
        .file_name()
        .unwrap()
        .to_string_lossy()
        .into_owned();
    let mut links = linked_images(runner, app, &image)?;
    // Xcode's debug executable may delegate to a bundle-local dylib.
    let debug_image = format!("{image}.debug.dylib");
    if links_to(&links, &debug_image) {
        image = debug_image;
        links.push_str(&linked_images(runner, app, &image)?);
    }
    // Expo SDK 59 links its launcher as a prebuilt framework, so the app's own images hold none of it.
    if links_to(&links, DEV_LAUNCHER_IMAGE) {
        image = format!("Frameworks/{DEV_LAUNCHER_IMAGE}");
        require_linked_file(app, &image)?;
    }
    let symbols = read_image(
        runner,
        launcher_symbols_probe(&app.join(&image)),
        "nm",
        &image,
    )?;
    if !symbols.stdout().contains("EXDevLauncherController") {
        return Err(format!(
            "{image} has no Expo dev launcher code; install expo-dev-client and use a Debug build"
        ));
    }
    let unsupported = |missing: &str| {
        format!("the Expo dev launcher in {image} has no {missing}; QaReN does not support this expo-dev-launcher version")
    };
    if let Some(missing) = [
        "+[EXDevLauncherController initialUrlFromProcessInfo]",
        "-[EXDevLauncherController start:launchOptions:]",
        "-[EXDevLauncherController loadApp:withProjectUrl:onSuccess:onError:]",
    ]
    .iter()
    .find(|required| !symbols.stdout().lines().any(|line| line == **required))
    {
        return Err(unsupported(missing));
    }
    let strings = read_image(
        runner,
        launcher_argument_probe(&app.join(&image)),
        "otool",
        &image,
    )?;
    if !strings.stdout().lines().any(|line| {
        let mut fields = line.split_whitespace();
        fields
            .next()
            .is_some_and(|address| address.bytes().all(|b| b.is_ascii_hexdigit()))
            && fields.next() == Some("--initialUrl")
            && fields.next().is_none()
    }) {
        return Err(unsupported("--initialUrl argument"));
    }
    if !symbols.clean() || !strings.clean() {
        return Err(format!("reading {image} printed an error"));
    }
    Ok(())
}

fn linked_images(runner: &mut dyn Runner, app: &Path, image: &str) -> Result<String, String> {
    require_linked_file(app, image)?;
    let path = app.join(image);
    let links = read_image(
        runner,
        CmdSpec::new(
            "ios-app-linked-images",
            "xcrun",
            &["otool", "-L", &path.to_string_lossy()],
            10,
        ),
        "otool",
        image,
    )?;
    if !links.clean() {
        return Err(format!("xcrun otool failed to read {image}"));
    }
    Ok(links.stdout().to_string())
}

fn links_to(links: &str, image: &str) -> bool {
    let install_name = format!("@rpath/{image}");
    links.lines().any(|line| {
        line.rsplit_once(" (compatibility version ")
            .is_some_and(|(name, _)| name.trim() == install_name)
    })
}

fn require_linked_file(app: &Path, image: &str) -> Result<(), String> {
    if app.join(image).is_file() {
        return Ok(());
    }
    Err(format!(
        "the app links {image}, but the bundle has no such file"
    ))
}

// Success does not mean stderr is empty: nm says "no symbols" there for Expo's Release stub.
fn read_image(
    runner: &mut dyn Runner,
    spec: CmdSpec,
    tool: &str,
    image: &str,
) -> Result<PrivateOutput, String> {
    let output = runner.run_private(&spec, &[]);
    if output.timed_out() {
        return Err(format!("xcrun {tool} timed out reading {image}"));
    }
    if output.exit_code() != Some(0) {
        return Err(format!("xcrun {tool} failed to read {image}"));
    }
    Ok(output)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SimPresence {
    Present { name: String, state: String },
    Absent,
    Unparseable,
}

pub fn parse_sim_presence(list_json: &str, udid: &str) -> SimPresence {
    let parsed: serde_json::Value = match serde_json::from_str(list_json) {
        Ok(v) => v,
        Err(_) => return SimPresence::Unparseable,
    };
    let Some(devices) = parsed.get("devices").and_then(|d| d.as_object()) else {
        return SimPresence::Unparseable;
    };
    for runtime_devices in devices.values() {
        let Some(list) = runtime_devices.as_array() else {
            return SimPresence::Unparseable;
        };
        for device in list {
            if device.get("udid").and_then(|u| u.as_str()) == Some(udid) {
                let name = device.get("name").and_then(|n| n.as_str()).unwrap_or("");
                let state = device.get("state").and_then(|s| s.as_str()).unwrap_or("");
                if name.is_empty() || state.is_empty() {
                    return SimPresence::Unparseable;
                }
                return SimPresence::Present {
                    name: name.to_string(),
                    state: state.to_string(),
                };
            }
        }
    }
    SimPresence::Absent
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SimNamed {
    Found { udid: String, state: String },
    Ambiguous(usize),
    Absent,
    Unparseable,
}

// Recovery path for a pending allocation whose create crashed before the udid
// was learned: the run-scoped name is the only ownership key.
pub fn parse_sim_named(list_json: &str, name: &str) -> SimNamed {
    let parsed: serde_json::Value = match serde_json::from_str(list_json) {
        Ok(v) => v,
        Err(_) => return SimNamed::Unparseable,
    };
    let Some(devices) = parsed.get("devices").and_then(|d| d.as_object()) else {
        return SimNamed::Unparseable;
    };
    let mut matches = Vec::new();
    for runtime_devices in devices.values() {
        let Some(list) = runtime_devices.as_array() else {
            return SimNamed::Unparseable;
        };
        for device in list {
            if device.get("name").and_then(|n| n.as_str()) == Some(name) {
                let udid = device.get("udid").and_then(|u| u.as_str()).unwrap_or("");
                let state = device.get("state").and_then(|s| s.as_str()).unwrap_or("");
                if udid.is_empty() || state.is_empty() {
                    return SimNamed::Unparseable;
                }
                matches.push((udid.to_string(), state.to_string()));
            }
        }
    }
    match matches.len() {
        0 => SimNamed::Absent,
        1 => {
            let (udid, state) = matches.remove(0);
            SimNamed::Found { udid, state }
        }
        n => SimNamed::Ambiguous(n),
    }
}

// launchctl list rows are "PID Status Label"; a loaded-but-dead job shows "-" as PID.
pub fn app_running_in_launchctl(launchctl_output: &str, app_id: &str) -> bool {
    app_pid_in_launchctl(launchctl_output, app_id).is_some()
}

pub fn app_pid_in_launchctl(launchctl_output: &str, app_id: &str) -> Option<u32> {
    let label_prefix = format!("UIKitApplication:{app_id}[");
    launchctl_output.lines().find_map(|line| {
        let mut cols = line.split_whitespace();
        let pid = cols.next()?.parse::<u32>().ok()?;
        cols.nth(1)
            .is_some_and(|label| label.starts_with(&label_prefix))
            .then_some(pid)
    })
}

// Only short single-field tokens leave a crash report; paths and free-text reasons never do.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CrashFacts {
    pub occurred_at_ms: Option<u64>,
    pub pid: Option<u32>,
    pub exception: Option<String>,
    pub termination: Option<String>,
    pub missing_library: Option<String>,
    pub missing_library_embedded: bool,
}

const CRASH_REPORT_MAX_BYTES: u64 = 8 * 1024 * 1024;

pub const SPRINGBOARD_BUNDLE_ID: &str = "com.apple.springboard";

// A simulator .ips report: a JSON header line, then a JSON body whose procPath or, for system processes, coalition names the device.
pub fn parse_crash_report(text: &str, app_id: &str, udid: &str) -> Option<CrashFacts> {
    let (header, body) = text.split_once('\n')?;
    let header: serde_json::Value = serde_json::from_str(header).ok()?;
    let body: serde_json::Value = serde_json::from_str(body).ok()?;
    let bundle = header
        .get("bundleID")
        .or_else(|| body.pointer("/bundleInfo/CFBundleIdentifier"))
        .and_then(|b| b.as_str());
    let on_device = body
        .get("procPath")
        .and_then(|p| p.as_str())
        .is_some_and(|p| p.contains(&format!("/Devices/{udid}/")))
        || app_id == SPRINGBOARD_BUNDLE_ID
            && body
                .get("coalitionName")
                .and_then(|c| c.as_str())
                .is_some_and(|c| c.ends_with(&format!(".{udid}")));
    if bundle != Some(app_id) || !on_device {
        return None;
    }
    let text_at = |pointer: &str| body.pointer(pointer).and_then(|v| v.as_str());
    let termination = body.get("termination");
    let termination_text = [
        text_at("/termination/namespace"),
        text_at("/termination/indicator"),
    ]
    .into_iter()
    .flatten()
    .filter_map(crash_token)
    .collect::<Vec<_>>()
    .join(" ");
    let missing_library = termination
        .into_iter()
        .flat_map(|t| ["reasons", "details"].map(|k| t.get(k)))
        .flatten()
        .filter_map(|v| v.as_array())
        .flatten()
        .chain(termination.and_then(|t| t.get("description")))
        .filter_map(|v| v.as_str())
        .find_map(missing_library_name);
    Some(CrashFacts {
        occurred_at_ms: text_at("/captureTime").and_then(crash_time_epoch_ms),
        pid: body
            .get("pid")
            .and_then(|pid| pid.as_u64())
            .and_then(|pid| u32::try_from(pid).ok()),
        exception: text_at("/exception/type").and_then(crash_token),
        termination: (!termination_text.is_empty()).then_some(termination_text),
        missing_library_embedded: missing_library.as_ref().is_some_and(|(_, e)| *e),
        missing_library: missing_library.map(|(name, _)| name),
    })
}

fn crash_time_epoch_ms(value: &str) -> Option<u64> {
    let (local, offset) = value.rsplit_once(' ')?;
    let (date, fraction) = local.split_once('.').unwrap_or((local, "0"));
    if date.len() != 19
        || date.as_bytes()[10] != b' '
        || fraction.is_empty()
        || fraction.len() > 9
        || !fraction.bytes().all(|b| b.is_ascii_digit())
        || offset.len() != 5
        || !matches!(offset.as_bytes()[0], b'+' | b'-')
        || !offset.as_bytes()[1..].iter().all(u8::is_ascii_digit)
    {
        return None;
    }
    let utc = format!("{}T{}Z", date.get(..10)?, date.get(11..)?);
    let whole = crate::timefmt::parse_iso8601_utc(&utc)?;
    let millis = format!("{fraction:0<3}").get(..3)?.parse::<u64>().ok()?;
    let hours = offset.get(1..3)?.parse::<u64>().ok()?;
    let minutes = offset.get(3..5)?.parse::<u64>().ok()?;
    if hours > 23 || minutes > 59 {
        return None;
    }
    let zone_ms = (hours * 60 + minutes) * 60_000;
    let local_ms = whole.checked_add(millis)?;
    if offset.starts_with('+') {
        local_ms.checked_sub(zone_ms)
    } else {
        local_ms.checked_add(zone_ms)
    }
}

fn crash_token(raw: &str) -> Option<String> {
    let ok = !raw.is_empty()
        && raw.len() <= 64
        && raw
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || " ._+-".contains(c));
    ok.then(|| raw.to_string())
}

fn missing_library_name(reason: &str) -> Option<(String, bool)> {
    let (_, rest) = reason.split_once("Library not loaded: ")?;
    let path = rest.lines().next()?.trim();
    let name = path
        .split('/')
        .find(|c| c.ends_with(".framework"))
        .or_else(|| path.rsplit('/').next())?;
    let embedded = ["@rpath/", "@executable_path/", "@loader_path/"]
        .iter()
        .any(|prefix| path.starts_with(prefix));
    crash_token(name).map(|name| (name, embedded))
}

impl CrashFacts {
    // Tokens only: the report's own text is never quoted.
    pub fn words(&self) -> String {
        [
            ("exception", &self.exception),
            ("termination", &self.termination),
            ("missing library", &self.missing_library),
        ]
        .into_iter()
        .filter_map(|(name, token)| token.as_ref().map(|token| format!("{name} {token}")))
        .collect::<Vec<_>>()
        .join(", ")
    }
}

pub fn recent_crash_facts(
    reports_dir: &Path,
    app_id: &str,
    udid: &str,
    since: std::time::SystemTime,
) -> Option<CrashFacts> {
    newest_crash_facts(reports_dir, app_id, udid, |at_ms, _| {
        std::time::UNIX_EPOCH + std::time::Duration::from_millis(at_ms) >= since
    })
}

// The newest crash that `holds` accepts by its epoch milliseconds and its process id. Report delivery can lag the
// crash; only captureTime establishes when it happened.
pub fn newest_crash_facts(
    reports_dir: &Path,
    app_id: &str,
    udid: &str,
    holds: impl Fn(u64, Option<u32>) -> bool,
) -> Option<CrashFacts> {
    let mut newest: Option<(u64, CrashFacts)> = None;
    for entry in std::fs::read_dir(reports_dir).ok()?.flatten() {
        let path = entry.path();
        if path.extension().is_none_or(|ext| ext != "ips") {
            continue;
        }
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if !meta.is_file() || meta.len() > CRASH_REPORT_MAX_BYTES {
            continue;
        }
        let Some(facts) = std::fs::read_to_string(&path)
            .ok()
            .and_then(|text| parse_crash_report(&text, app_id, udid))
        else {
            continue;
        };
        let Some(at_ms) = facts.occurred_at_ms else {
            continue;
        };
        if holds(at_ms, facts.pid) && newest.as_ref().is_none_or(|(at, _)| at_ms > *at) {
            newest = Some((at_ms, facts));
        }
    }
    newest.map(|(_, facts)| facts)
}

#[derive(serde::Deserialize)]
struct AppKernelIdentity {
    v: u8,
    pid: i32,
    birth: AppKernelBirth,
    executable: String,
}

#[derive(serde::Deserialize)]
struct AppKernelBirth {
    seconds: u64,
    micros: u64,
}

// The app's process on this simulator: its launchd job's pid, then that pid's kernel start time and executable,
// read by this binary's own observation helper. The executable must lie inside this simulator, so a pid the host
// reused for another process reads as unknown, never as the app.
pub fn observe_app_process(
    runner: &mut dyn Runner,
    udid: &str,
    app_id: &str,
) -> crate::continuation::AppIdentity {
    use crate::continuation::{AppIdentity, ProcessIdentity};
    let listing = runner.run_private(&launchctl_list_spec(udid), b"");
    if !listing.clean() {
        return AppIdentity::Unknown;
    }
    let Some(pid) = app_pid_in_launchctl(listing.stdout(), app_id) else {
        return AppIdentity::NotRunning;
    };
    let Some(observer) = std::env::current_exe()
        .ok()
        .filter(|path| path.is_absolute())
    else {
        return AppIdentity::Unknown;
    };
    let pid_arg = pid.to_string();
    let observed = runner.run_private(
        &CmdSpec::new(
            "app-identity",
            &observer.to_string_lossy(),
            &[crate::process_observation::HELPER_ARG, &pid_arg],
            5,
        ),
        b"",
    );
    if !observed.clean() || observed.stdout().len() > 32_768 {
        return AppIdentity::Unknown;
    }
    match serde_json::from_str::<AppKernelIdentity>(observed.stdout()) {
        Ok(seen)
            if seen.v == 1
                && i64::from(seen.pid) == i64::from(pid)
                && seen.birth.seconds > 0
                && seen.birth.micros < 1_000_000
                && seen
                    .executable
                    .contains(&format!("/CoreSimulator/Devices/{udid}/")) =>
        {
            AppIdentity::Known(ProcessIdentity {
                pid: seen.pid,
                birth_seconds: seen.birth.seconds,
                birth_micros: seen.birth.micros,
                executable: seen.executable,
            })
        }
        _ => AppIdentity::Unknown,
    }
}

#[cfg(test)]
mod tests {
    use super::{launcher_argument_probe, launcher_symbols_probe};
    use crate::exec::{CmdSpec, RealRunner, Runner};
    use crate::test_tmp::TestDir;
    use std::os::unix::fs::PermissionsExt;
    use std::path::Path;

    const FAKE_XCRUN: &str = r#"#!/bin/bash
filler() { head -c 20971520 /dev/zero | tr '\0' 'x' | fold -w 63; }
filler
case "$1:$QAREN_FAKE_MODE" in
  *:filler) exit 0 ;;
  *:fail-empty) exit 1 ;;
  nm:*)
    printf '%s\n' '+[EXDevLauncherController initialUrlFromProcessInfo]' \
      '-[EXDevLauncherController start:launchOptions:]' \
      '-[EXDevLauncherController loadApp:withProjectUrl:onSuccess:onError:]' ;;
  otool:*)
    printf '0000000100012345  --initialUrl\n' ;;
esac
[ "$QAREN_FAKE_MODE" != "fail" ]
"#;

    fn fake_tools() -> (TestDir, String) {
        let dir = TestDir::new("qaren-fake-xcrun");
        let xcrun = dir.join("xcrun");
        std::fs::write(&xcrun, FAKE_XCRUN).unwrap();
        std::fs::set_permissions(&xcrun, std::fs::Permissions::from_mode(0o755)).unwrap();
        let path = format!("{}:/usr/bin:/bin", dir.display());
        (dir, path)
    }

    fn probes(image: &Path, path: &str, mode: &str) -> [CmdSpec; 2] {
        [
            launcher_symbols_probe(image),
            launcher_argument_probe(image),
        ]
        .map(|spec| spec.env("PATH", path).env("QAREN_FAKE_MODE", mode))
    }

    #[test]
    fn filtered_launcher_probes_stay_under_the_capture_cap_for_a_20_mib_table() {
        let (dir, path) = fake_tools();
        let image = dir.join("App.debug.dylib");
        let mut runner = RealRunner::new();
        let [symbols, strings] = probes(&image, &path, "ok");
        let symbols = runner.run_private(&symbols, &[]);
        let strings = runner.run_private(&strings, &[]);
        assert!(symbols.clean() && strings.clean());
        assert!(symbols.stdout().len() < 64 * 1024 && strings.stdout().len() < 64 * 1024);
        assert!(symbols
            .stdout()
            .lines()
            .any(|l| l == "-[EXDevLauncherController start:launchOptions:]"));
        assert!(strings.stdout().contains("--initialUrl"));
        let unfiltered = CmdSpec::new(
            "unfiltered-symbols",
            "xcrun",
            &["nm", "-j", "-U", &image.to_string_lossy()],
            20,
        )
        .env("PATH", &path)
        .env("QAREN_FAKE_MODE", "ok");
        assert!(!runner.run_private(&unfiltered, &[]).clean());
    }

    // Source: AI-884. A refusal names a missing launcher and a failed tool as different causes.
    #[test]
    fn a_launcher_probe_fails_when_its_tool_fails_and_is_empty_when_nothing_matches() {
        for (mode, exit_code) in [("filler", 0), ("fail", 1), ("fail-empty", 1)] {
            let (dir, path) = fake_tools();
            let image = dir.join("App.debug.dylib");
            let mut runner = RealRunner::new();
            for probe in probes(&image, &path, mode) {
                let output = runner.run_private(&probe, &[]);
                assert_eq!(output.exit_code(), Some(exit_code), "{mode} {}", probe.label);
                assert_eq!(output.stdout().is_empty(), mode != "fail", "{mode} {}", probe.label);
            }
        }
    }
}

#[cfg(test)]
mod log_store_tests {
    use super::*;

    const UDID: &str = "1DC408C4-51DA-4C4F-ACA1-39881C916FDD";

    fn temp_root(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "qaren-log-store-{name}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::canonicalize(&dir).unwrap()
    }

    fn data_dir(root: &Path, udid: &str) -> PathBuf {
        let data = root.join("CoreSimulator/Devices").join(udid).join("data");
        std::fs::create_dir_all(&data).unwrap();
        data
    }

    fn inventory(device: serde_json::Value) -> String {
        serde_json::json!({"devices": {"com.apple.CoreSimulator.SimRuntime.iOS-26-5": [
            {"udid": "76709EFC-0104-4A66-8908-F4F85A76F025", "dataPath": "/other/data"},
            device
        ]}})
        .to_string()
    }

    #[test]
    fn parse_sim_data_path_reads_the_named_simulator_only() {
        let list = inventory(serde_json::json!({"udid": UDID, "dataPath": "/sims/data"}));
        assert_eq!(
            parse_sim_data_path(&list, UDID),
            Some(PathBuf::from("/sims/data"))
        );
        for device in [
            serde_json::json!({"udid": UDID}),
            serde_json::json!({"udid": UDID, "dataPath": ""}),
            serde_json::json!({"udid": UDID, "dataPath": 7}),
        ] {
            assert_eq!(parse_sim_data_path(&inventory(device.clone()), UDID), None, "{device}");
        }
        assert_eq!(parse_sim_data_path("not json", UDID), None);
    }

    #[test]
    fn log_store_path_accepts_only_this_simulators_canonical_data_directory() {
        let root = temp_root("path");
        let data = data_dir(&root, UDID);
        assert_eq!(
            log_store_path(&data, UDID),
            Ok(data.join("var/db/diagnostics"))
        );
        assert_eq!(
            log_store_path(&data, &UDID.to_ascii_lowercase()),
            Ok(data.join("var/db/diagnostics"))
        );
        let other = data_dir(&root, "76709EFC-0104-4A66-8908-F4F85A76F025");
        assert!(log_store_path(&other, UDID).is_err());
        assert!(log_store_path(Path::new("/x/data"), UDID).is_err());
        assert!(log_store_path(Path::new("CoreSimulator/Devices/x/data"), UDID).is_err());
        let elsewhere = root.join("elsewhere/data");
        std::fs::create_dir_all(&elsewhere).unwrap();
        let link_parent = root.join("links/CoreSimulator/Devices").join(UDID);
        std::fs::create_dir_all(&link_parent).unwrap();
        std::os::unix::fs::symlink(&elsewhere, link_parent.join("data")).unwrap();
        assert!(log_store_path(&link_parent.join("data"), UDID).is_err());
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn log_store_path_refuses_a_symlinked_store_component() {
        for component in ["var", "var/db", "var/db/diagnostics"] {
            let root = temp_root("link");
            let data = data_dir(&root, UDID);
            let outside = root.join("outside");
            std::fs::create_dir_all(&outside).unwrap();
            let link = data.join(component);
            std::fs::create_dir_all(link.parent().unwrap()).unwrap();
            std::os::unix::fs::symlink(&outside, &link).unwrap();
            assert!(log_store_path(&data, UDID).is_err(), "{component}");
            std::fs::remove_dir_all(&root).unwrap();
        }
    }
}

#[cfg(test)]
mod lane_tests {
    use super::*;

    const HEAD: &str =
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<plist version=\"1.0\">\n<dict>\n";
    const TAIL: &str = "</dict>\n</plist>\n";

    fn plist(body: &str) -> Option<String> {
        Some(format!("{HEAD}{body}{TAIL}"))
    }

    fn keyboard_off() -> String {
        LANE_KEYBOARD_OFF
            .iter()
            .map(|key| format!("\t<key>{key}</key>\n\t<false/>\n"))
            .collect()
    }

    fn pinned_global() -> String {
        format!(
            "\t<key>AppleKeyboards</key>\n\t<array>\n\t\t<string>{LANE_LAYOUT}</string>\n\t</array>\n\
             \t<key>AppleLanguages</key>\n\t<array>\n\t\t<string>en</string>\n\t</array>\n\
             \t<key>AppleLocale</key>\n\t<string>en_US</string>\n{}",
            keyboard_off()
        )
    }

    fn keys(entries: &[usize]) -> Vec<&'static str> {
        let pinned = lane_defaults();
        entries.iter().map(|&entry| pinned[entry].1).collect()
    }

    #[test]
    fn a_pinned_lane_has_nothing_to_write() {
        let exports = [plist(&pinned_global()), plist(&keyboard_off())];
        assert!(lane_unpinned(&exports).is_empty());
    }

    #[test]
    fn a_fresh_simulator_inherits_the_host_region_and_has_no_keyboard_keys() {
        let fresh = "\t<key>AppleLanguages</key>\n\t<array>\n\t\t<string>en-US</string>\n\t\t<string>de-US</string>\n\t</array>\n\
                     \t<key>AppleLocale</key>\n\t<string>en_US@rg=dezzzz</string>\n";
        let unpinned = lane_unpinned(&[plist(fresh), None]);
        assert_eq!(unpinned.len(), lane_defaults().len());
        assert_eq!(
            &keys(&unpinned)[..3],
            ["AppleLanguages", "AppleLocale", "AppleKeyboards"]
        );
    }

    #[test]
    fn only_the_top_level_value_counts() {
        let nested = format!(
            "\t<key>Other</key>\n\t<dict>\n\t\t<key>AppleLocale</key>\n\t\t<string>en_US</string>\n\t</dict>\n{}",
            pinned_global().replace("<string>en_US</string>", "<string>de_DE</string>")
        );
        assert_eq!(
            keys(&lane_unpinned(&[plist(&nested), plist(&keyboard_off())])),
            ["AppleLocale"]
        );
        let extra = pinned_global().replace(
            "<string>en</string>\n",
            "<string>en</string>\n\t\t<string>de</string>\n",
        );
        assert_eq!(
            keys(&lane_unpinned(&[plist(&extra), plist(&keyboard_off())])),
            ["AppleLanguages"]
        );
    }

    #[test]
    fn an_empty_export_is_unpinned_not_trusted() {
        let unpinned = lane_unpinned(&[plist(""), plist(&keyboard_off())]);
        assert_eq!(unpinned.len(), 3 + LANE_KEYBOARD_OFF.len());
    }

    #[test]
    fn the_writes_are_exactly_the_approved_lane_settings() {
        let writes: Vec<String> = (0..lane_defaults().len())
            .map(|entry| lane_write_spec("U", entry).args[5..].join(" "))
            .collect();
        let mut expected = vec![
            "-g AppleLanguages -array en".to_string(),
            "-g AppleLocale -string en_US".to_string(),
            "-g AppleKeyboards -array en_US@sw=QWERTY;hw=Automatic".to_string(),
        ];
        for domain in ["-g", "com.apple.Preferences"] {
            for key in [
                "KeyboardAutocorrection",
                "KeyboardPrediction",
                "KeyboardShowPredictionBar",
                "KeyboardAutocapitalization",
            ] {
                expected.push(format!("{domain} {key} -bool false"));
            }
        }
        assert_eq!(writes, expected);
    }

    #[test]
    fn writes_target_only_the_named_simulator() {
        for entry in 0..lane_defaults().len() {
            let spec = lane_write_spec("UDID-1", entry);
            assert_eq!(
                &spec.args[..5],
                ["simctl", "spawn", "UDID-1", "defaults", "write"]
            );
        }
        let read = lane_read_specs("UDID-1");
        assert!(read
            .iter()
            .all(|spec| spec.args[2] == "UDID-1" && spec.args[4] == "export"));
    }

    #[test]
    fn hardware_keyboard_requires_one_successful_per_device_value() {
        use crate::exec::CmdOutput;
        for (value, expected) in [
            ("true\n", Some(true)),
            ("0\n", Some(false)),
            ("false\n", Some(false)),
            ("", None),
            ("false\n1\n", None),
        ] {
            assert_eq!(
                parse_hardware_keyboard(&CmdOutput::success(value)),
                expected
            );
        }
        let mut failed = CmdOutput::failed(1, "unreadable");
        failed.stdout = "false\n".into();
        assert_eq!(parse_hardware_keyboard(&failed), None);
        for create in [false, true] {
            let spec = hardware_keyboard_write_spec(Path::new("/h"), "UDID-1", create);
            let command = if create { "Add" } else { "Set" };
            let value = if create { "bool false" } else { "false" };
            assert_eq!(
                spec.args,
                [
                    "-c",
                    &format!("{command} :DevicePreferences:UDID-1:ConnectHardwareKeyboard {value}"),
                    "/h/Library/Preferences/com.apple.iphonesimulator.plist"
                ]
            );
        }
        let read = hardware_keyboard_spec(Path::new("/h"), "UDID-1");
        assert_eq!(
            read.args,
            [
                "-c",
                "Print :DevicePreferences:UDID-1:ConnectHardwareKeyboard",
                "/h/Library/Preferences/com.apple.iphonesimulator.plist"
            ]
        );
    }
}

#[cfg(test)]
mod app_process_tests {
    use super::observe_app_process;
    use crate::continuation::{AppIdentity, ProcessIdentity};
    use crate::exec::{CmdOutput, MockRunner};

    const UDID: &str = "AAAA-1111";
    const LISTING: &str =
        "PID\tStatus\tLabel\n4242\t0\tUIKitApplication:com.example.app[a1b2][rb-legacy]\n";

    fn observed(pid: i32, executable: &str) -> CmdOutput {
        CmdOutput::success(&format!(
            r#"{{"v":1,"pid":{pid},"birth":{{"seconds":1700000000,"micros":12}},"executable":"{executable}"}}"#
        ))
    }

    fn read(listing: CmdOutput, observation: Option<CmdOutput>) -> AppIdentity {
        let mut runner = MockRunner::new();
        runner.expect_run("launchctl", listing);
        if let Some(observation) = observation {
            runner.expect_run(crate::process_observation::HELPER_ARG, observation);
        }
        let identity = observe_app_process(&mut runner, UDID, "com.example.app");
        assert_eq!(runner.remaining(), 0);
        identity
    }

    #[test]
    fn the_app_job_pid_is_bound_to_its_kernel_start_time_inside_this_simulator() {
        let inside = format!("/Users/x/Library/Developer/CoreSimulator/Devices/{UDID}/data/Containers/Bundle/Application/B/App.app/App");
        assert_eq!(
            read(CmdOutput::success(LISTING), Some(observed(4242, &inside))),
            AppIdentity::Known(ProcessIdentity {
                pid: 4242,
                birth_seconds: 1_700_000_000,
                birth_micros: 12,
                executable: inside,
            })
        );
    }

    #[test]
    fn a_missing_job_reads_as_not_running_and_anything_unproven_as_unknown() {
        assert_eq!(
            read(
                CmdOutput::success(
                    "PID\tStatus\tLabel\n-\t0\tUIKitApplication:com.example.app[a1]\n"
                ),
                None
            ),
            AppIdentity::NotRunning
        );
        assert_eq!(read(CmdOutput::failed(1, ""), None), AppIdentity::Unknown);
        let elsewhere = "/usr/libexec/other/App";
        assert_eq!(
            read(CmdOutput::success(LISTING), Some(observed(4242, elsewhere))),
            AppIdentity::Unknown
        );
        let inside = format!("/x/CoreSimulator/Devices/{UDID}/data/App.app/App");
        assert_eq!(
            read(CmdOutput::success(LISTING), Some(observed(4243, &inside))),
            AppIdentity::Unknown
        );
        assert_eq!(
            read(CmdOutput::success(LISTING), Some(CmdOutput::failed(4, ""))),
            AppIdentity::Unknown
        );
    }
}
