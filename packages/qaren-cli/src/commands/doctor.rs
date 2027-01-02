use crate::adapters::{android, ios, pnpm};
use crate::buildplan::FolderRule;
use crate::commands::prepare::missing_android_sdk;
use crate::commands::update::process::CLONE_SELECTING_ENV;
use crate::commands::update::release::ONE_COMMAND_INSTALL;
use crate::commands::update::{
    dev_version, source_mark, SourceMark, DEV_COMMIT, INSTALLER, PLUGIN_MANIFEST,
    SOURCE_MARK_QUESTION,
};
use crate::config::{AndroidConfig, CheckConfig, DEFAULT_CONFIG_PATH};
use crate::exec::{CmdSpec, Runner};
use crate::scenario::Platform;
use serde::Serialize;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};

mod host;
mod metro_bind;
mod watchman;

use crate::VERSION;
const INSTALL: &str = "bash <plugin>/scripts/ensure-qaren.sh --install";
const MCP_MARKERS: [&str; 2] = ["rn-dev-agent-core", "cdp-supervisor"];
const PROJECT_SENTINELS: [&str; 2] = [
    "<!-- rn-dev-agent:template-start -->",
    "<!-- rn-dev-agent:codex-template-start -->",
];
const ENV_PREFIXES: [&str; 2] = ["RN_DEV_AGENT_", "RN_AGENT_"];
const ENV_NAMES: [&str; 13] = [
    "RN_CDP_AUTOCONNECT",
    "RN_METRO_PORT",
    "RN_PROJECT_ROOT",
    "RN_DEVICE_KILL_LEGACY",
    "RN_GITIGNORE",
    "RN_BRIDGE_WORKER_PATH",
    "RN_ANDROID_RUNNER",
    "RN_AUTO_RELAUNCH_ON_DETACH",
    "RN_CDP_DISCOVERY_PORTS",
    "RN_FAST_RUNNER_TEST_FAULT",
    "RN_IOS_FOREIGN_GUARD",
    "RN_QUIESCENCE_BYPASS",
    "RN_SELF_HEAL",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    Pass,
    Warn,
    Fail,
    Skip,
}

#[derive(Debug, Clone, Serialize)]
pub struct Check {
    pub id: &'static str,
    pub status: Status,
    pub detail: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fix: Option<String>,
}

impl Check {
    fn pass(id: &'static str, detail: impl Into<String>) -> Self {
        Check {
            id,
            status: Status::Pass,
            detail: detail.into(),
            fix: None,
        }
    }

    fn skip(id: &'static str, detail: impl Into<String>) -> Self {
        Check {
            status: Status::Skip,
            ..Check::pass(id, detail)
        }
    }

    fn problem(
        id: &'static str,
        status: Status,
        detail: impl Into<String>,
        fix: impl Into<String>,
    ) -> Self {
        Check {
            id,
            status,
            detail: detail.into(),
            fix: Some(fix.into()),
        }
    }

    fn warn(id: &'static str, detail: impl Into<String>, fix: impl Into<String>) -> Self {
        Check::problem(id, Status::Warn, detail, fix)
    }

    fn fail(id: &'static str, detail: impl Into<String>, fix: impl Into<String>) -> Self {
        Check::problem(id, Status::Fail, detail, fix)
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct Identity {
    pub exe: Option<PathBuf>,
    pub version: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub build: Option<String>,
    pub runtime: PathBuf,
    pub qaren_home: PathBuf,
}

#[derive(Debug, Clone)]
pub struct Report {
    pub identity: Identity,
    pub checks: Vec<Check>,
}

impl Report {
    fn failed(&self) -> bool {
        self.checks.iter().any(|check| check.status == Status::Fail)
    }

    pub fn exit_code(&self) -> u8 {
        u8::from(self.failed())
    }

    pub fn render(&self) -> String {
        let identity = &self.identity;
        let exe = identity
            .exe
            .as_ref()
            .map_or("an unknown path".to_string(), |exe| {
                exe.display().to_string()
            });
        let build = identity
            .build
            .as_ref()
            .map_or(String::new(), |build| format!(" (build {build})"));
        let mut out = printable(&format!(
            "qaren {} at {exe}{build}, runtime {}, QAREN_HOME {}",
            identity.version,
            identity.runtime.display(),
            identity.qaren_home.display()
        )) + "\n";
        for check in &self.checks {
            let label = match check.status {
                Status::Pass => "PASS",
                Status::Warn => "WARN",
                Status::Fail => "FAIL",
                Status::Skip => "SKIP",
            };
            out.push_str(&format!(
                "{label} {}: {}\n",
                check.id,
                printable(&check.detail)
            ));
            if let Some(fix) = &check.fix {
                out.push_str(&format!(
                    "     fix: {}\n",
                    fix.lines()
                        .map(printable)
                        .collect::<Vec<_>>()
                        .join("\n     ")
                ));
            }
        }
        let count = |status| self.checks.iter().filter(|c| c.status == status).count();
        out.push_str(&format!(
            "doctor: {} fail, {} warn, {} pass, {} skip\n",
            count(Status::Fail),
            count(Status::Warn),
            count(Status::Pass),
            count(Status::Skip)
        ));
        crate::redact::redact_inputs(&out)
    }

    pub fn to_json(&self) -> String {
        let verdict = if self.failed() { "fail" } else { "pass" };
        crate::redact::durable_json(&serde_json::json!({
            "identity": self.identity,
            "checks": self.checks,
            "verdict": verdict,
        }))
        .unwrap_or_else(|_| "{}".to_string())
    }
}

// Doctor's Git probes inspect layout and corpus state without refreshing the index.
// Host probes never change a device or start a service; Watchman may establish a watch and write a cookie.
pub fn doctor(
    runner: &mut dyn Runner,
    home: &Path,
    qaren_home: &Path,
    cwd: &Path,
    exe: Option<PathBuf>,
    runtime: PathBuf,
    config_path: Option<&Path>,
) -> Report {
    let exe = exe.map(|exe| canonical(&exe));
    let runtime_root = canonical(&qaren_home.join("runtime"));
    let config_file = cwd.join(config_path.unwrap_or(Path::new(DEFAULT_CONFIG_PATH)));
    let (config_row, config) = config_check(&config_file);
    let app_root =
        crate::run::app_root_for(&config_file, cwd).unwrap_or_else(|_| cwd.to_path_buf());
    // Only the selected package manager's rows; an app without npm evidence keeps pnpm's. Selection
    // looks for parent lockfiles up to the app's Git checkout root, as a check does.
    let repo_root = crate::candidate::checkout_root(&app_root).unwrap_or_else(|| app_root.clone());
    let declared = config
        .as_ref()
        .and_then(|c| c.package_manager.as_deref())
        .and_then(crate::package_manager::Manager::parse);
    let registry_auth_env = config
        .as_ref()
        .map(|c| c.registry_auth_env.clone())
        .unwrap_or_default();
    let manager = crate::package_manager::select(&app_root, &repo_root, declared);
    // Before the first tool, as in a run.
    if let Ok(manager) = manager {
        let policy = crate::package_manager::child_policy(runner, &app_root, manager, &registry_auth_env, false);
        runner.restrict_children(&policy);
    }
    // A list that a run refuses leaves no manager here either, so none of the app's tools starts.
    let manager = manager.and_then(|manager| {
        crate::package_manager::check_listed_names(manager, &registry_auth_env).map(|()| manager)
    });
    let set = |name: &str| runner.env_var(name).filter(|value| !value.is_empty());
    let path_dirs: Vec<PathBuf> = set("PATH")
        .map(|path| std::env::split_paths(&path).collect())
        .unwrap_or_default();
    let codex_home = set("CODEX_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".codex"));
    let claude_config_dir = set("CLAUDE_CONFIG_DIR").map(PathBuf::from);
    let xdg_state = set("XDG_STATE_HOME").map(PathBuf::from);
    let android_home = set("ANDROID_HOME");
    let configured_node = config.as_ref().is_some_and(|c| c.node_path.is_some());
    let ios_runtime = config
        .as_ref()
        .and_then(|c| c.ios.as_ref()?.runtime.clone());
    let qaren_hits = find_on_path(&path_dirs, "qaren");
    let compiler = if cfg!(target_os = "macos") {
        crate::ios_toolchain::CompilerIdentity::collect(runner)
    } else {
        crate::ios_toolchain::CompilerIdentity::collect_xcode(runner)
    };
    let mut checks = vec![
        xcode(Some(&compiler)),
        ios_toolchain_match(runner, &app_root, cfg!(target_os = "macos").then_some(compiler)),
        ios_runtimes(runner, ios_runtime.as_deref()),
        ios_simulator_log(),
        raw_logs(),
        node_check(runner, configured_node),
        manager_check(runner, &manager, &app_root, &registry_auth_env),
        tool(
            runner,
            "corepack",
            "corepack",
            Status::Warn,
            "ships with Node 24; `corepack enable`",
        ),
        tool(
            runner,
            "cocoapods",
            "pod",
            Status::Warn,
            "`brew install cocoapods`; expo run:ios installs pods on the first iOS build",
        ),
        disk(runner, cwd, home),
        match crate::deps_cache::inventory(&qaren_home.join("runs")) {
            Ok(detail) => Check::pass("deps-cache", detail),
            Err(_) => Check::warn("deps-cache", "dependency cache inventory unreadable", "inspect QAREN_HOME/runs/deps-cache permissions"),
        },
    ];
    if matches!(manager, Ok(crate::package_manager::Manager::Pnpm)) {
        checks.push(pnpm_source(runner, &app_root, qaren_home));
    }
    checks.extend(android_checks(
        runner,
        config.as_ref().and_then(|c| c.android.as_ref()),
        android_home.as_deref(),
    ));
    checks.push(evaluate_path(&qaren_hits, exe.as_deref(), &runtime_root));
    checks.push(effective_runtime(
        installed_build(
            exe.as_deref(),
            &runtime_root,
            qaren_hits.first().map(PathBuf::as_path),
        ),
        &runtime,
    ));
    checks.push(runtime_dirs(&runtime_root));
    checks.push(source_checkout(runner, cwd));
    checks.push(config_row);
    if let Some(config) = &config {
        checks.push(video_policy_check(config.video, &config_file));
    }
    checks.extend(login_checks(runner, &app_root, config.as_ref()));
    checks.push(saved_blocks_check(runner, &app_root, config.is_some()));
    let names = runner.env_names();
    if names.iter().any(|name| crate::redact::fixture_env(name.as_bytes())) {
        checks.push(Check::warn(
            "recovery-fixture",
            "Recovery test settings are present in the environment.",
            "unset QAREN_RECOVERY_FIXTURE, QAREN_RECOVERY_LEDGER and any RN_QAREN_FIXTURE or TEST_RUNNER_RN_QAREN_FIXTURE settings before a normal check",
        ));
    }
    checks.extend(leftover_rows(
        home,
        &codex_home,
        claude_config_dir.as_deref(),
        xdg_state.as_deref(),
        cwd,
        &path_dirs,
        &names,
    ));
    checks.extend(host::checks(runner, std::env::consts::OS));
    checks.extend(host::linux_rows(
        runner,
        std::env::consts::OS,
        Path::new("/dev/kvm"),
    ));
    checks.push(expo_mode(runner));
    checks.extend(watchman::checks(
        runner,
        config.as_ref().map(|_| app_root.as_path()),
    ));
    checks.push(if config.is_some() {
        let deadline = runner.monotonic_ms().saturating_add(5_000);
        let volume = crate::volume::assess(runner, &app_root, deadline);
        if volume.slow {
            Check::warn(
                "candidate-volume-speed",
                volume.summary,
                crate::volume::SLOW_VOLUME_FIX,
            )
        } else {
            Check::skip(
                "candidate-volume-speed",
                format!(
                    "{}; a short sample cannot establish sustained volume speed",
                    volume.summary
                ),
            )
        }
    } else {
        Check::skip(
            "candidate-volume-speed",
            "no configured candidate; no files sampled",
        )
    });
    checks.push(metro_bind::check(
        runner,
        config.as_ref().map(|c| c.metro_port),
    ));

    let build = exe
        .as_deref()
        .and_then(|exe| installed_version_dir(exe, &runtime_root))
        .and_then(|dir| sha256_record(&dir))
        .map(|sha| sha[..8].to_string());
    Report {
        identity: Identity {
            exe,
            version: VERSION,
            build,
            runtime,
            qaren_home: qaren_home.to_path_buf(),
        },
        checks,
    }
}

fn expo_mode(runner: &dyn Runner) -> Check {
    if crate::adapters::metro::expo_online(runner) {
        Check::warn(
            "expo-offline",
            "Expo online override is active; manifest requests may wait for an account lookup",
            "unset EXPO_OFFLINE to restore QaReN's offline default, or set EXPO_OFFLINE=1",
        )
    } else {
        Check::pass("expo-offline", "QaReN starts Metro-only Expo commands offline to avoid account lookups; use EXPO_OFFLINE=0 when account features are needed")
    }
}

// Names read from files an app repository controls must not forge rows or drive the terminal.
fn printable(text: &str) -> String {
    text.chars()
        .map(|c| {
            if c.is_control() {
                c.escape_default().to_string()
            } else {
                c.to_string()
            }
        })
        .collect()
}

// One shell word for a name or path pasted into a fix command.
pub(super) fn sh(word: impl std::fmt::Display) -> String {
    let word = word.to_string();
    if word.chars().any(char::is_control) {
        // Bash/zsh ANSI-C quoting preserves bytes without emitting terminal controls.
        let escaped: String = word.bytes().map(|byte| format!("\\{byte:03o}")).collect();
        return format!("$'{escaped}'");
    }
    let plain = !word.is_empty()
        && word
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "/._-+@=:,".contains(c));
    if plain {
        word
    } else {
        format!("'{}'", word.replace('\'', "'\\''"))
    }
}

fn canonical(path: &Path) -> PathBuf {
    path.canonicalize().unwrap_or_else(|_| path.to_path_buf())
}

fn read(path: &Path) -> String {
    std::fs::read_to_string(path).unwrap_or_default()
}

fn executable(path: &Path) -> bool {
    std::fs::metadata(path)
        .is_ok_and(|meta| meta.is_file() && meta.permissions().mode() & 0o111 != 0)
}

pub(crate) fn find_on_path(dirs: &[PathBuf], name: &str) -> Vec<PathBuf> {
    dirs.iter()
        .map(|dir| dir.join(name))
        .filter(|candidate| executable(candidate))
        .collect()
}

fn joined(paths: &[PathBuf]) -> String {
    paths
        .iter()
        .map(|p| p.display().to_string())
        .collect::<Vec<_>>()
        .join(", ")
}

fn sha256_record(version_dir: &Path) -> Option<String> {
    let sha = read(&version_dir.join(".tarball-sha256"))
        .trim()
        .to_string();
    (sha.len() == 64 && sha.bytes().all(|b| b.is_ascii_hexdigit())).then_some(sha)
}

fn xcode(compiler: Option<&crate::ios_toolchain::CompilerIdentity>) -> Check {
    if let Some(xcode) = compiler.and_then(|c| c.xcode.as_deref()) {
        return Check::pass("xcode", format!("Xcode {xcode}"));
    }
    Check::fail(
        "xcode",
        "selected Xcode version could not be read",
        "select a compatible installed Xcode for this shell with DEVELOPER_DIR, or ask the user to install Xcode, then re-run qaren doctor --json",
    )
}

fn ios_toolchain_match(
    runner: &mut dyn Runner,
    app: &Path,
    compiler: Option<crate::ios_toolchain::CompilerIdentity>,
) -> Check {
    use crate::ios_toolchain::{self, Mode};
    const ID: &str = "ios-toolchain-match";
    let Some(compiler) = compiler else {
        return Check::skip(ID, "iOS compiler inspection requires macOS");
    };
    let modes = ios_toolchain::requested_modes(runner, app);
    let linkage = ios_toolchain::Linkage::inspect(app);
    let source_requested = ios_toolchain::has_expo_dependency(app)
        && (modes.expo == Mode::Off
            || runner.env_var("EXPO_USE_PRECOMPILED_MODULES").as_deref() == Some("0"));
    let unknown_fix = if source_requested && linkage.expo != Mode::Off {
        ios_toolchain::SOURCE_FIX
    } else {
        ios_toolchain::UNKNOWN_FIX
    };
    let observation = ios_toolchain::inspect_for_doctor(runner, app, compiler, &linkage);
    if observation.compiler.swift.is_none() {
        return Check::warn(ID, "iOS compiler compatibility unknown", unknown_fix);
    }
    let host = observation.compiler.swift.as_ref().expect("checked Swift");
    for interface in &observation.interfaces {
        if host > &interface.swift {
            let fix = if linkage.expo == Mode::Off && interface.package == "expo-modules-jsi" {
                ios_toolchain::JSI_SOURCE_FIX
            } else {
                ios_toolchain::SOURCE_FIX
            };
            return Check::warn(ID, format!("host Swift {host} is newer than the compiler for {} ({}); precompiled interface compatibility needs checking", interface.package, interface.swift), fix);
        }
    }
    if observation
        .interfaces
        .iter()
        .any(|interface| host < &interface.swift)
    {
        return Check::warn(
            ID,
            "host Swift is older than an inspected Expo interface compiler",
            unknown_fix,
        );
    }
    if source_requested && linkage.expo != Mode::Off {
        return Check::warn(
            ID,
            "Expo module source builds requested, but installed Pods source linkage is unproven; regenerate pods before building",
            ios_toolchain::SOURCE_FIX,
        );
    }
    if observation.incomplete || modes.expo == Mode::Unknown {
        return Check::warn(ID, "iOS compiler compatibility unknown", unknown_fix);
    }
    if linkage.expo == Mode::Off {
        return Check::pass(
            ID,
            "Installed Pods use Expo module source builds; source linkage is proven",
        );
    }
    if observation.interfaces.is_empty() {
        return Check::skip(
            ID,
            "no installed precompiled Expo XCFramework found; compiler compatibility not assessed",
        );
    }
    Check::pass(ID, "host Swift and inspected Expo interface compiler versions match; build compatibility is not guaranteed")
}

fn ios_runtimes(runner: &mut dyn Runner, configured: Option<&str>) -> Check {
    let output = runner.run(&ios::list_runtimes_spec());
    if output.timed_out {
        return Check::warn(
            "ios-runtime",
            "simctl did not read the runtime inventory in time; availability is unknown",
            "check the simulator-service row, then re-run doctor after the inventory responds",
        );
    }
    if !output.ok() {
        return Check::fail(
            "ios-runtime",
            format!("simctl could not list runtimes: {}", output.summary()),
            host::SIMCTL_FIX,
        );
    }
    let available = ios::parse_available_runtimes(&output.stdout);
    if available.is_empty() {
        return Check::fail(
            "ios-runtime",
            "no iOS simulator runtime is available",
            "install an iOS platform in Xcode > Settings > Components",
        );
    }
    let names = available
        .iter()
        .map(|(name, _)| name.as_str())
        .collect::<Vec<_>>()
        .join(", ");
    match configured {
        Some(wanted)
            if !available
                .iter()
                .any(|(name, identifier)| name == wanted || identifier == wanted) =>
        {
            Check::fail(
                "ios-runtime",
                format!("ios.runtime {wanted:?} is not available; available: {names}"),
                "check ios.device_type and ios.runtime against `xcrun simctl list`",
            )
        }
        _ => Check::pass("ios-runtime", format!("{names} available")),
    }
}

// Read only: names a failed run that keeps this simulator's lease for inspection.
pub fn held_note(lock_root: &Path, runs_root: &Path, udid: &str) -> Option<String> {
    let name = crate::lease::lock_name(crate::scenario::Platform::Ios, udid);
    let holder = crate::buildplan::read_holder(&crate::buildplan::lock_dir(lock_root, &name))?;
    // The lock root can be shared across QaReN homes; the record lives in the holder's.
    let holder_runs = holder
        .qaren_home
        .clone()
        .or_else(|| holder.home.as_ref().map(|home| home.join(".qaren")))
        .map(|qaren_home| qaren_home.join("runs"));
    let runs_root = holder_runs.as_deref().unwrap_or(runs_root);
    let record = crate::runrecord::RunRecord::load(runs_root, &holder.run_id).ok()?;
    let crate::runrecord::RunState::Ended {
        cleanup: crate::runrecord::Cleanup::Held(held),
        ..
    } = record.state()
    else {
        return None;
    };
    Some(format!(
        " ({} since {}, run {}; {} can retry the release once the resources that gate the lease are accounted for)",
        held.reason,
        held.since,
        holder.run_id,
        crate::lease::cleanup_command(&holder.run_id, &holder)
    ))
}

fn writable(folder: &Path) -> bool {
    use std::os::unix::ffi::OsStrExt;
    std::ffi::CString::new(folder.as_os_str().as_bytes())
        .is_ok_and(|path| unsafe { libc::access(path.as_ptr(), libc::W_OK | libc::X_OK) == 0 })
}

// The folder rules a check applies to the iOS build store, read without creating the folder.
pub fn native_cache_row(root: Result<PathBuf, String>) -> Check {
    const ID: &str = "native-cache";
    let root = match root {
        Ok(root) => root,
        Err(error) => {
            return Check::fail(
                ID,
                format!("{error}; every check and prepare stops on it"),
                "set QAREN_NATIVE_CACHE_ROOT to an absolute path with no `.` or `..` part, or unset it to use the default folder",
            )
        }
    };
    if !cfg!(target_os = "macos") {
        return Check::skip(ID, "used by iOS builds only, which need a Mac");
    }
    let shown = printable(&root.display().to_string());
    let fix = crate::buildplan::NATIVE_ROOT_FIX;
    let fault = match crate::buildplan::inspect_native_root(&root) {
        Ok(exists) => {
            let deepest = root.ancestors().find(|folder| folder.is_dir());
            let deepest = deepest.unwrap_or(Path::new("/"));
            return if !writable(deepest) {
                Check::warn(
                    ID,
                    format!(
                        "no iOS build can be stored in {shown}: you cannot write to {}; iOS checks still run, but keep no build for reuse",
                        printable(&deepest.display().to_string())
                    ),
                    format!("connect the drive it is on, or {fix} that you can write to"),
                )
            } else if exists {
                Check::pass(ID, format!("{shown} is private, mode 0700"))
            } else {
                Check::pass(
                    ID,
                    format!("{shown} does not exist yet; the first stored iOS build creates it"),
                )
            };
        }
        Err(fault) => fault,
    };
    let repair = match fault.rule {
        FolderRule::Mode { needed, .. } if fault.yours => {
            Some(format!("chmod {needed:04o} {}", sh(fault.folder.display())))
        }
        FolderRule::Acl if fault.yours => Some(format!("chmod -N {}", sh(fault.folder.display()))),
        FolderRule::Link => fault.folder.canonicalize().ok().map(|real| {
            let rest = root.strip_prefix(&fault.folder).unwrap_or(Path::new(""));
            // Collecting the parts drops the trailing slash an empty rest leaves.
            let direct: PathBuf = real.join(rest).components().collect();
            format!("export QAREN_NATIVE_CACHE_ROOT={}", sh(direct.display()))
        }),
        _ => None,
    };
    Check::fail(
        ID,
        format!(
            "{fault} ({}); iOS checks and prepares stop on it",
            printable(&fault.folder.display().to_string())
        ),
        match repair {
            Some(command) => format!("run `{command}`, or {fix}"),
            None => fix.to_string(),
        },
    )
}

const BUILD_LOCK_FIX: &str = "a check or prepare waits for it within its build budget; if the holder is dead, run its qaren cleanup from its home (its resources only)";

// Read-only samples of the iOS build lock and shared slot; never claims, reclaims or refuses.
pub fn build_lock_row(runner: &mut dyn Runner, lock_root: Result<PathBuf, String>) -> Check {
    const ID: &str = "native-build-lock";
    let root = match lock_root {
        Ok(root) => root,
        Err(error) => {
            return Check::warn(
                ID,
                format!("the native-build lock state is unknown: {error}"),
                BUILD_LOCK_FIX,
            )
        }
    };
    let namespace = if crate::buildplan::machine_lock_parent().is_ok_and(|parent| parent == root) {
        "machine"
    } else {
        "private"
    };
    let rows: Vec<_> = ["native-build-ios", "native-build-slot"]
        .into_iter()
        .map(|name| build_lock_named_row(runner, &root, namespace, name))
        .collect();
    if rows.iter().all(|row| row.status == Status::Pass) {
        Check::pass(
            ID,
            rows.iter()
                .map(|row| row.detail.as_str())
                .collect::<Vec<_>>()
                .join("; "),
        )
    } else {
        Check::warn(
            ID,
            rows.iter()
                .map(|row| row.detail.as_str())
                .collect::<Vec<_>>()
                .join("; "),
            BUILD_LOCK_FIX,
        )
    }
}

fn build_lock_named_row(
    runner: &mut dyn Runner,
    root: &Path,
    namespace: &str,
    name: &str,
) -> Check {
    const ID: &str = "native-build-lock";
    let dir = crate::buildplan::lock_dir(root, name);
    match std::fs::symlink_metadata(&dir) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Check::pass(ID, format!("{name} is free ({namespace} namespace)"));
        }
        Err(e) => {
            return Check::warn(
                ID,
                format!("{name} state is unknown: {e} ({namespace} namespace)"),
                BUILD_LOCK_FIX,
            );
        }
        Ok(_) => {}
    }
    let Some(held) = crate::buildplan::read_holder(&dir) else {
        return Check::warn(
            ID,
            format!("{name} is held; its holder is unreadable ({namespace} namespace)"),
            BUILD_LOCK_FIX,
        );
    };
    let liveness = held
        .identity
        .as_ref()
        .map(|identity| crate::runrecord::probe_pid_identity(runner, identity));
    let facts = crate::lease::holder_facts(runner, &held, liveness);
    let run_id = if crate::runrecord::validate_run_id(&held.run_id).is_ok() {
        held.run_id.as_str()
    } else {
        "unknown"
    };
    // A single sample shows whether a build runs now, never for how long none has.
    Check::warn(
        ID,
        format!(
            "{name} is held by run {run_id} (alive: {}; build process now: {}; held {}) ({namespace} namespace)",
            crate::lease::yes_no(facts.alive),
            crate::lease::yes_no(facts.build_process),
            facts
                .hold_s
                .map_or("unknown".to_string(), crate::lease::rough_duration),
        ),
        BUILD_LOCK_FIX,
    )
}

fn ios_simulator_log() -> Check {
    Check::pass(
        "ios-simulator-log",
        "policy: a pooled simulator's system log store (var/db/diagnostics under its data directory) is removed after each run's shutdown and again before reuse; the receipt's simulator_log leg says what happened; a --new simulator is deleted; a simulator QaReN did not create keeps its log unless the run was started with --shutdown-device-on-exit, which removes it after the shutdown",
    )
}

fn raw_logs() -> Check {
    Check::pass(
        "raw-logs",
        "policy: process logs in a run's logs folder may contain private app or tool output, such as the app's own console lines in the Metro log; keep run folders on this machine",
    )
}

// Read only: where a simulator QaReN did not create keeps its system log; doctor removes nothing.
pub fn lane_log_row(runner: &mut dyn Runner, udid: &str) -> Check {
    let list = runner.run(&ios::list_devices_spec());
    // Only a checked path without a quote goes into the printed shell command.
    let store = list
        .ok()
        .then(|| ios::parse_sim_data_path(&list.stdout, udid))
        .flatten()
        .and_then(|data| ios::log_store_path(&data, udid).ok())
        .filter(|store| !store.to_string_lossy().contains(['\'', '"']));
    let fix = match store {
        Some(store) => format!(
            "when nothing uses it: run xcrun simctl shutdown {udid}, confirm Shutdown in xcrun simctl list devices, then rm -rf '{}' (it is recreated at the next boot)",
            store.display()
        ),
        None => "find its data directory with xcrun simctl list -j devices (dataPath); with the simulator shut down, remove var/db/diagnostics under it".to_string(),
    };
    Check::warn(
        "ios-lane-log",
        format!("simulator {udid} keeps typed and displayed field text in its system log; QaReN removes the log of a simulator it did not create only after a run started with --shutdown-device-on-exit shuts it down"),
        fix,
    )
}

// Read only: the named simulator's locale and keyboard against the pinned lane; nothing is written.
pub fn lane_row(runner: &mut dyn Runner, home: &Path, udid: &str) -> Check {
    let exports: Vec<Option<String>> = ios::lane_read_specs(udid)
        .iter()
        .map(|spec| {
            let output = runner.run(spec);
            output.ok().then_some(output.stdout)
        })
        .collect();
    if exports.iter().all(Option::is_none) {
        return Check::warn(
            "ios-lane",
            format!("cannot read the defaults of simulator {udid}; it must exist and be booted"),
            format!("boot it with `xcrun simctl boot {udid}`, then re-run doctor"),
        );
    }
    let pinned = ios::lane_defaults();
    let unpinned: Vec<&str> = ios::lane_unpinned(&exports)
        .into_iter()
        .map(|entry| pinned[entry].1)
        .collect();
    let hardware_keyboard =
        ios::parse_hardware_keyboard(&runner.run(&ios::hardware_keyboard_spec(home, udid)));
    let pin = format!(
        "pin it with `qaren prepare <scenario> --device {udid}` or `qaren check --device {udid} --boot-device`"
    );
    if !unpinned.is_empty() {
        return Check::fail(
            "ios-lane",
            format!(
                "simulator {udid} differs from the pinned lane in {}",
                unpinned.join(", ")
            ),
            pin,
        );
    }
    if hardware_keyboard != Some(false) {
        return Check::fail(
            "ios-lane",
            format!("cannot prove the hardware keyboard disconnected for {udid}"),
            "turn off I/O > Keyboard > Connect Hardware Keyboard in Simulator.app for this simulator",
        );
    }
    Check::pass(
        "ios-lane",
        format!(
            "{udid}: {} keyboard, {} locale, autocorrection, prediction and autocapitalization off; hardware keyboard disconnected",
            ios::LANE_LAYOUT,
            ios::LANE_LOCALE
        ),
    )
}

// Tests the Node a check will use; a nodePath in the config is only mentioned, never run or printed.
fn node_check(runner: &mut dyn Runner, configured: bool) -> Check {
    // The node is named by its source only: a QAREN_NODE value is never printed.
    let env = runner.env_var("QAREN_NODE").filter(|v| !v.is_empty());
    let source = if env.is_some() {
        "QAREN_NODE"
    } else {
        "node on PATH"
    };
    let node = PathBuf::from(env.as_deref().unwrap_or("node"));
    match crate::run::preflight_node(runner, &node) {
        Ok(version) => {
            let unused = if configured {
                "; nodePath in the config is not used"
            } else {
                ""
            };
            Check::pass("node", format!("{source} reports {version}{unused}"))
        }
        Err(failure) => {
            let detail = if failure.code == crate::failure::FailureCode::NodeUnsupported {
                format!("{source} is older than 24; qaren needs node >= 24")
            } else {
                format!("{source} did not run")
            };
            Check::fail("node", detail, failure.next_action.to_string())
        }
    }
}

fn manager_check(
    runner: &mut dyn Runner,
    manager: &Result<crate::package_manager::Manager, crate::failure::Failure>,
    app_root: &std::path::Path,
    registry_auth_env: &[String],
) -> Check {
    // The same app-local registry and install admission checks a run makes before any install, so doctor never
    // passes an app a check refuses.
    if let Ok(manager @ crate::package_manager::Manager::Npm) = manager {
        if let Err(failure) = crate::package_manager::check_registry_auth(runner, app_root, *manager, registry_auth_env)
            .and_then(|()| crate::package_manager::admit_install(runner, app_root, *manager))
        {
            return Check::problem("npm", Status::Fail, failure.detail.to_string(), failure.next_action.to_string());
        }
    }
    match manager {
        Ok(crate::package_manager::Manager::Pnpm) => tool(
            runner,
            "pnpm",
            "pnpm",
            Status::Fail,
            "enable it: `corepack enable && corepack prepare pnpm@latest --activate && (cd / && pnpm --version)`",
        ),
        Ok(manager @ crate::package_manager::Manager::Npm) => {
            let check = tool(
                runner,
                "npm",
                "npm",
                Status::Fail,
                "npm ships with Node; install Node 24 or newer and put its bin folder on PATH",
            );
            match runner.private_terminal() {
                Err(reason) if check.status == Status::Pass => {
                    let refusal = pnpm::no_terminal("prereqs", *manager, &reason);
                    Check::warn(
                        "npm",
                        format!("{}; PRIVATE_TERMINAL_UNAVAILABLE: {}", check.detail, refusal.detail),
                        refusal.next_action.to_string(),
                    )
                }
                _ => check,
            }
        }
        Err(failure) => Check::problem(
            "package-manager",
            Status::Fail,
            failure.detail.to_string(),
            failure.next_action.to_string(),
        ),
    }
}

fn tool(
    runner: &mut dyn Runner,
    id: &'static str,
    program: &str,
    missing: Status,
    fix: &str,
) -> Check {
    // Outside any project, so corepack neither refuses nor downloads a repository-pinned version.
    let mut spec = CmdSpec::new(&format!("{program}-version"), program, &["--version"], 10)
        .cwd(Path::new("/"))
        .env("COREPACK_ENABLE_NETWORK", "0");
    // So a host with no free terminal is reported by pnpm-source alone, not as a missing pnpm.
    spec.private_terminal = false;
    let output = runner.run(&spec);
    if output.ok() {
        let version = output.stdout.trim().lines().next().unwrap_or_default();
        return Check::pass(id, format!("{program} {version}"));
    }
    // Corepack's launcher downloads the binary on first use, which this offline probe forbids.
    let output_text = format!("{}{}", output.stderr, output.stdout);
    if output_text.contains("Network access") && output_text.contains("disabled by the environment")
    {
        return Check::problem(
            id,
            missing,
            format!("{program} is enabled but has not downloaded its binary yet"),
            format!("finish the first-run download with network access: `(cd / && {program} --version)`"),
        );
    }
    Check::problem(
        id,
        missing,
        format!("{program} --version did not run: {}", output.summary()),
        fix,
    )
}

fn pnpm_source(runner: &mut dyn Runner, project_root: &Path, qaren_home: &Path) -> Check {
    let detail = pnpm::source_detail(runner);
    if pnpm::source(runner).is_none() {
        return Check::warn(
            "pnpm-source",
            detail,
            "put an installed pnpm executable on PATH",
        );
    }
    // pnpm is tried outside the app, in a folder that holds only what QaReN writes. The empty workspace file ends
    // pnpm's search upward.
    use std::os::unix::fs::DirBuilderExt;
    let nanos = std::time::UNIX_EPOCH.elapsed().unwrap_or_default().as_nanos();
    let folder = qaren_home.join(format!("pnpm-probe-{}-{nanos}", std::process::id()));
    let warn = |detail: &str, problem: String, fix: &str| Check::warn("pnpm-source", format!("{detail}; {problem}"), fix);
    let home_fix = "make sure the QaReN home exists and is writable, then re-run qaren doctor";
    let version = match crate::package_manager::pnpm_named(project_root) {
        Ok(version) => version,
        Err(reason) => {
            return warn(&detail, format!("pnpm was not tested: {reason}"), "fix that package.json, then re-run qaren doctor")
        }
    };
    let mut package = serde_json::json!({ "private": true });
    if let Some(version) = &version {
        package["packageManager"] = format!("pnpm@{version}").into();
    }
    let cannot = |e: std::io::Error| format!("pnpm was not tested: cannot prepare {}: {e}", folder.display());
    if let Err(e) = std::fs::DirBuilder::new().mode(0o700).create(&folder) {
        return warn(&detail, cannot(e), home_fix);
    }
    let probed = std::fs::write(folder.join("package.json"), package.to_string())
        .and_then(|()| std::fs::write(folder.join("pnpm-workspace.yaml"), ""))
        .map(|()| pnpm_probe(runner, &folder, version.is_some()));
    // The folder goes before the answer is judged, and a removal that failed only adds to what the answer says.
    let removed = std::fs::remove_dir_all(&folder);
    let mut check = match probed {
        Ok(probe) => pnpm_row(probe, version.is_some(), detail),
        Err(e) => warn(&detail, cannot(e), home_fix),
    };
    if let Some(e) = removed.err().filter(|e| e.kind() != std::io::ErrorKind::NotFound) {
        let remove = "remove that folder, then re-run qaren doctor";
        check.status = Status::Warn;
        check.detail += &format!("; the test folder {} was not removed: {e}", folder.display());
        check.fix = Some(check.fix.map_or(remove.into(), |fix| format!("{fix}; also {remove}")));
    }
    check
}

fn pnpm_probe(runner: &mut dyn Runner, folder: &Path, named: bool) -> pnpm::GroupProof {
    let mut spec = pnpm::group_probe_spec(folder)
        .env("COREPACK_ENABLE_NETWORK", "0")
        .env("COREPACK_ENABLE_AUTO_PIN", "0");
    // Without the setting Corepack takes a version from the folders above. A named version needs it unset, also when
    // the caller's environment has it, or Corepack ignores that version too.
    if !named {
        spec = spec.env("COREPACK_ENABLE_PROJECT_SPEC", "0");
    } else {
        spec = spec.env_remove("COREPACK_ENABLE_PROJECT_SPEC");
    }
    pnpm::prove_group(runner, &spec, 1, spec.timeout_seconds)
}

fn pnpm_row(probe: pnpm::GroupProof, named: bool, mut detail: String) -> Check {
    if !named {
        detail.push_str("; the app names no pnpm version, so this computer's default pnpm was tested");
    }
    let output = &probe.attempts[0].output;
    match probe.outcome {
        pnpm::GroupOutcome::Proved => Check::pass("pnpm-source", detail),
        pnpm::GroupOutcome::Unproven => Check::warn(
            "pnpm-source",
            format!("{detail}; PNPM_PROCESS_GROUP_UNSUPPORTED: exec did not prove process-group preservation ({})", output.summary()),
            format!("qaren check tests the app's own pnpm before it builds; if that refuses, {}", pnpm::GROUP_FIX),
        ),
        pnpm::GroupOutcome::NoTerminal(ref reason) => Check::warn(
            "pnpm-source",
            format!("{detail}; PRIVATE_TERMINAL_UNAVAILABLE: {reason}"),
            pnpm::TERMINAL_FIX,
        ),
        pnpm::GroupOutcome::TimedOut => Check::warn(
            "pnpm-source",
            format!("{detail}; PNPM_PROBE_TIMED_OUT: the exec probe timed out after {} ms and proved nothing about process groups; the host is likely busy", output.duration_ms),
            "re-run qaren doctor when the machine is less loaded; qaren check retries this probe with longer bounds before refusing",
        ),
    }
}

fn disk(runner: &mut dyn Runner, cwd: &Path, home: &Path) -> Check {
    match crate::run::tightest_volume(runner, &[cwd, home]) {
        Ok((kb, path)) => match crate::run::clean_ios_build_shortfall(kb, path) {
            Some(detail) => Check::warn("disk", detail, crate::run::FREE_DISK_FIX),
            None => Check::pass(
                "disk",
                format!("{:.1} GiB free", kb as f64 / (1024.0 * 1024.0)),
            ),
        },
        Err(failure) => Check::skip("disk", failure.detail.to_string()),
    }
}

fn adb_listing(
    runner: &dyn Runner,
) -> Result<(u16, Vec<(String, String)>), (Option<u16>, bool, String, String)> {
    let port = android::borrowed_server_port(
        runner.env_var("ADB_SERVER_SOCKET").as_deref(),
        runner.env_var("ANDROID_ADB_SERVER_PORT").as_deref(),
    )
    .map_err(|detail| {
        (
            None,
            false,
            detail,
            "point ADB_SERVER_SOCKET at a local adb server (tcp:127.0.0.1:<port>) or unset it, then re-run".to_string(),
        )
    })?;
    if let Err(e) = runner.adb_server_version(port) {
        return Err((
            Some(port),
            true,
            format!("no adb server answers on port {port} ({e})"),
            "start this account's adb server (`adb start-server`), then re-run".to_string(),
        ));
    }
    let listed = runner.adb_server_devices(port).map_err(|e| {
        (
            Some(port),
            false,
            format!("cannot read the device list of the adb server on port {port}: {e}"),
            "check the adb server, then re-run".to_string(),
        )
    })?;
    Ok((port, android::parse_devices(&listed)))
}

fn device_check(id: &'static str, status: Status, problems: &[android::DeviceProblem]) -> Check {
    let detail = problems
        .iter()
        .map(|(_, detail, _)| detail.as_str())
        .collect::<Vec<_>>()
        .join("; ");
    let mut fixes: Vec<&str> = Vec::new();
    for (_, _, fix) in problems {
        if !fixes.contains(&fix.as_str()) {
            fixes.push(fix);
        }
    }
    Check::problem(id, status, detail, fixes.join("\n"))
}

fn android_devices_row(runner: &dyn Runner) -> Check {
    const ID: &str = "android-devices";
    let (port, rows) = match adb_listing(runner) {
        Ok(listing) => listing,
        Err((port, no_server, detail, fix)) => {
            let mut problems = vec![("", detail, fix)];
            if let Some(port) = port {
                problems.extend(
                    android::held_on_default_server(runner, port, &[])
                        .iter()
                        .map(|serial| {
                            android::held_by_other_server(serial, port, android::DEFAULT_ADB_PORT)
                        }),
                );
            }
            return if no_server && problems.len() == 1 {
                Check::skip(
                    ID,
                    format!(
                        "{}; device states are unknown until one runs",
                        problems[0].1
                    ),
                )
            } else {
                device_check(ID, Status::Warn, &problems)
            };
        }
    };
    let physical: Vec<_> = rows
        .iter()
        .filter(|(serial, _)| android::is_physical_serial(serial))
        .collect();
    let held = android::held_on_default_server(runner, port, &rows);
    let linux = cfg!(target_os = "linux");
    let mut problems: Vec<_> = physical
        .iter()
        .filter_map(|(serial, state)| {
            android::device_cause(serial, Some(state.as_str()), port, &held, linux)
        })
        .collect();
    // A phone only the server on 5037 lists is still reported.
    problems.extend(
        held.iter()
            .filter(|serial| !physical.iter().any(|(s, _)| s == *serial))
            .filter_map(|serial| android::device_cause(serial, None, port, &held, linux)),
    );
    let note = android::wireless_note(&rows);
    match (problems.is_empty(), physical.len()) {
        // A phone left charging must not fail doctor for an emulator user; --device fails instead.
        (false, _) => device_check(ID, Status::Warn, &problems),
        (true, 0) => Check::pass(ID, format!("no physical device attached{note}")),
        (true, n) => Check::pass(
            ID,
            format!("{n} physical device(s) ready on the adb server at port {port}{note}"),
        ),
    }
}

// `doctor --device <android serial>`: that one phone, read like android-devices, or that one emulator, read as
// check admits it; anything but ready fails.
pub fn android_target_row(runner: &dyn Runner, serial: &str) -> Check {
    const ID: &str = "android-target";
    if crate::scenario::is_emulator_serial(serial) {
        return emulator_target_row(runner, serial);
    }
    if crate::scenario::is_wireless_serial(serial) {
        return device_check(ID, Status::Fail, &[android::wireless_not_supported(serial)]);
    }
    let (port, rows) = match adb_listing(runner) {
        Ok(listing) => listing,
        Err((port, _, detail, fix)) => {
            let mut problems = vec![("", detail, fix)];
            if let Some(port) = port {
                if android::held_on_default_server(runner, port, &[])
                    .iter()
                    .any(|s| s == serial)
                {
                    problems.push(android::held_by_other_server(
                        serial,
                        port,
                        android::DEFAULT_ADB_PORT,
                    ));
                }
            }
            return device_check(ID, Status::Fail, &problems);
        }
    };
    let state = rows
        .iter()
        .find(|(s, _)| s == serial)
        .map(|(_, state)| state.as_str());
    // A ready phone needs no read of the server on 5037.
    let held = if state == Some("device") {
        Vec::new()
    } else {
        android::held_on_default_server(runner, port, &rows)
    };
    match android::device_cause(serial, state, port, &held, cfg!(target_os = "linux")) {
        None => Check::pass(
            ID,
            format!("Android device {serial} is ready on the adb server at port {port}"),
        ),
        Some(problem) => device_check(ID, Status::Fail, &[problem]),
    }
}

// `doctor --device emulator-NNNN`: ready only as `check --device` admits it, listed as `device` on the
// run's adb server and finished booting. The boot property is read through the server's own protocol.
fn emulator_target_row(runner: &dyn Runner, serial: &str) -> Check {
    const ID: &str = "android-target";
    let (port, rows) = match adb_listing(runner) {
        Ok(listing) => listing,
        Err((_, _, detail, fix)) => return Check::fail(ID, detail, fix),
    };
    match rows.iter().find(|(s, _)| s == serial).map(|(_, state)| state.as_str()) {
        None => Check::fail(
            ID,
            format!("Android emulator {serial} is not listed on the adb server at port {port}"),
            "boot the emulator named by --device, then re-run",
        ),
        Some("device") => match runner.adb_server_getprop(port, serial, "sys.boot_completed") {
            Ok(value) if value.trim() == "1" => Check::pass(
                ID,
                format!("Android emulator {serial} is booted on the adb server at port {port}"),
            ),
            Ok(_) => Check::fail(
                ID,
                format!("Android emulator {serial} has not finished booting (sys.boot_completed is not 1)"),
                "wait for the emulator to finish booting, then re-run",
            ),
            Err(e) => Check::fail(
                ID,
                format!("cannot read sys.boot_completed of Android emulator {serial}: {e}"),
                "check that the emulator is responsive, then re-run",
            ),
        },
        Some(state) => Check::fail(
            ID,
            format!(
                "Android emulator {serial}: not ready (adb: {})",
                android::shown_state(state)
            ),
            "wait for the emulator to finish starting, or restart it, then re-run",
        ),
    }
}

// `doctor --device <physical iPhone UDID>`: the same read-only admission `check --installed-app` runs on
// that iPhone (paired, connected, Developer Mode, unlocked, tunnel); anything but ready fails.
pub fn ios_device_target_row(runner: &mut dyn Runner, hardware_udid: &str) -> Check {
    const ID: &str = "ios-device-target";
    match crate::adapters::ios_device::admit(runner, hardware_udid) {
        Ok(iphone) => Check::pass(
            ID,
            format!(
                "the iPhone ({}, iOS {}) is paired, connected, unlocked and in Developer Mode",
                iphone.product_type, iphone.os_version
            ),
        ),
        Err(failure) => {
            let code = serde_json::to_value(&failure.code)
                .ok()
                .and_then(|v| v.as_str().map(str::to_owned))
                .unwrap_or_default();
            Check::fail(
                ID,
                format!("{code}: {}", failure.detail),
                failure.next_action.to_string(),
            )
        }
    }
}

fn android_checks(
    runner: &mut dyn Runner,
    android: Option<&AndroidConfig>,
    android_home: Option<&str>,
) -> [Check; 3] {
    let Some(android) = android else {
        return [
            Check::skip("android-sdk", "android is not configured"),
            Check::skip("android-avd", "android is not configured"),
            Check::skip("android-devices", "android is not configured"),
        ];
    };
    let sdk = match (android_home, missing_android_sdk(android_home)) {
        (Some(sdk), None) => sdk,
        (_, missing) => {
            return [
                Check::fail(
                    "android-sdk",
                    format!("missing prerequisites: {}", missing.unwrap_or_default()),
                    "install the Android SDK platform-tools and export ANDROID_HOME",
                ),
                Check::skip("android-avd", "needs the Android SDK"),
                Check::skip("android-devices", "needs the Android SDK"),
            ]
        }
    };
    let adb = android::adb_path(sdk);
    // Even `adb version` creates ~/.android on a fresh HOME.
    if !executable(&adb) {
        return [
            Check::fail(
                "android-sdk",
                format!("adb at {} is not executable", adb.display()),
                "reinstall the Android SDK platform-tools",
            ),
            Check::skip("android-avd", "needs an executable adb"),
            Check::skip("android-devices", "needs an executable adb"),
        ];
    }
    let emulator = android::emulator_path(sdk);
    let sdk_row = if emulator.is_file() {
        Check::pass("android-sdk", format!("adb at {}", adb.display()))
    } else {
        Check::warn(
            "android-sdk",
            format!("no emulator at {}", emulator.display()),
            "install the Android Emulator in Android Studio > SDK Manager",
        )
    };
    let avd_row = match (&android.avd, emulator.is_file()) {
        (None, _) => Check::skip("android-avd", "no android.avd configured"),
        (Some(_), false) => Check::skip("android-avd", "needs the Android Emulator"),
        (Some(avd), true) => {
            let listed = runner.run(&android::list_avds_spec(&emulator));
            if listed.ok() && listed.stdout.lines().any(|line| line.trim() == avd) {
                Check::pass("android-avd", format!("AVD {avd} exists"))
            } else {
                Check::fail(
                    "android-avd",
                    format!(
                        "AVD {avd:?} is not listed by {} -list-avds",
                        emulator.display()
                    ),
                    "create the AVD in Android Studio > Device Manager, or fix android.avd",
                )
            }
        }
    };
    [sdk_row, avd_row, android_devices_row(runner)]
}

fn installed_version_dir(exe: &Path, runtime_root: &Path) -> Option<PathBuf> {
    let bin = exe.parent()?;
    let version_dir = bin.parent()?;
    (exe.file_name()? == "qaren"
        && bin.file_name()? == "bin"
        && version_dir.parent()? == runtime_root)
        .then(|| version_dir.to_path_buf())
}

fn installed_builds(runtime_root: &Path) -> Vec<PathBuf> {
    let mut builds: Vec<PathBuf> = std::fs::read_dir(runtime_root)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|entry| !entry.file_name().to_string_lossy().starts_with('.'))
        .map(|entry| entry.path().join("bin").join("qaren"))
        .filter(|exe| executable(exe))
        .collect();
    builds.sort();
    builds
}

// The installer keeps another QAREN_HOME's link and the other line's link (release or -dev build).
fn separate_install(first: &Path, exe: &Path, runtime_root: &Path) -> Option<String> {
    let line = |dir: &Path| dir.file_name()?.to_str().map(|v| v.contains("-dev."));
    let mine = installed_version_dir(exe, runtime_root)?;
    let theirs = first.parent()?.parent()?;
    let their_root = theirs.parent()?;
    let installed = first.file_name()? == "qaren"
        && first.parent()?.file_name()? == "bin"
        && their_root.file_name()? == "runtime";
    let separate = their_root != runtime_root || line(theirs)? != line(&mine)?;
    (installed && separate).then(|| {
        let version = theirs.file_name().unwrap_or_default().to_string_lossy();
        if their_root == runtime_root {
            format!("qaren {version}")
        } else {
            format!("qaren {version} from {}", their_root.display())
        }
    })
}

fn evaluate_path(hits: &[PathBuf], exe: Option<&Path>, runtime_root: &Path) -> Check {
    let Some(first) = hits.first() else {
        return Check::warn(
            "qaren-path",
            "no qaren executable on PATH",
            format!("`{INSTALL}` links it into ~/.local/bin"),
        );
    };
    let first_target = canonical(first);
    let first_installed = first_target.starts_with(runtime_root);
    if let Some(exe) = exe {
        // A development binary started by path while PATH runs the installed build is fine.
        let dev_beside_install = !exe.starts_with(runtime_root) && first_installed;
        if first_target != exe && !dev_beside_install {
            if let Some(other) = separate_install(&first_target, exe, runtime_root) {
                return Check::warn(
                    "qaren-path",
                    format!(
                        "PATH runs {} ({other}), a separate install; this is {}",
                        first.display(),
                        exe.display()
                    ),
                    format!("run this build by its path, or install it with `{INSTALL} --link` to put it on PATH"),
                );
            }
            let wanted = hits
                .iter()
                .find(|hit| canonical(hit) == exe)
                .and_then(|hit| hit.parent())
                .or(exe.parent())
                .unwrap_or(exe);
            return Check::fail(
                "qaren-path",
                format!(
                    "PATH runs {} ({}), this is {}",
                    first.display(),
                    first_target.display(),
                    exe.display()
                ),
                format!(
                    "remove {} or put {} first in PATH",
                    sh(first.display()),
                    sh(wanted.display())
                ),
            );
        }
    }
    let mut seen = vec![first_target.clone()];
    let mut extras = Vec::new();
    for hit in &hits[1..] {
        let target = canonical(hit);
        if !seen.contains(&target) {
            seen.push(target);
            extras.push(hit.clone());
        }
    }
    let mut problems = Vec::new();
    let mut fixes = Vec::new();
    if !extras.is_empty() {
        problems.push(format!(
            "{} more qaren executables on PATH: {}",
            extras.len(),
            joined(&extras)
        ));
        fixes.push(format!(
            "remove them (rm <path>) or put {} first in PATH",
            sh(first.parent().unwrap_or(first).display())
        ));
    }
    if !first_installed {
        problems.push(format!(
            "{} is not the installed build under {}",
            first.display(),
            runtime_root.display()
        ));
        fixes.push(format!(
            "install it with `{INSTALL}`, or without the full plugin `{ONE_COMMAND_INSTALL}`"
        ));
    }
    if problems.is_empty() {
        Check::pass(
            "qaren-path",
            format!("{} runs {}", first.display(), first_target.display()),
        )
    } else {
        Check::warn("qaren-path", problems.join("; "), fixes.join("; "))
    }
}

fn installed_build(exe: Option<&Path>, runtime_root: &Path, path_first: Option<&Path>) -> Check {
    let reinstall = format!(
        "reinstall: `{INSTALL}`, without the full plugin `{ONE_COMMAND_INSTALL}`, or `qaren update` from the root of the clone you installed from"
    );
    let Some(exe) = exe else {
        return Check::fail(
            "installed-build",
            "cannot resolve this binary's path",
            reinstall,
        );
    };
    if let Some(dir) = installed_version_dir(exe, runtime_root) {
        let mut missing = Vec::new();
        let version = read(&dir.join("VERSION")).trim().to_string();
        if version != VERSION {
            missing.push(format!(
                "VERSION does not match this binary's version {VERSION}"
            ));
        }
        if sha256_record(&dir).is_none() {
            missing.push(".tarball-sha256 is not a sha256".to_string());
        }
        if !dir.join("runtime").join("qa").join("walk.js").is_file() {
            missing.push("runtime/qa/walk.js is missing".to_string());
        }
        return if missing.is_empty() {
            Check::pass("installed-build", format!("installed at {}", dir.display()))
        } else {
            Check::fail(
                "installed-build",
                format!("{}: {}", dir.display(), missing.join("; ")),
                reinstall,
            )
        };
    }
    let installs = installed_builds(runtime_root);
    let runs_from_path = path_first.is_some_and(|first| canonical(first) == exe);
    match installs.first() {
        Some(installed) if runs_from_path => Check::fail(
            "installed-build",
            format!(
                "{} shadows the installed build at {}",
                exe.display(),
                installed.display()
            ),
            format!(
                "remove {} or put its directory after ~/.local/bin in PATH",
                sh(path_first.unwrap_or(exe).display())
            ),
        ),
        Some(installed) => Check::warn(
            "installed-build",
            format!(
                "development binary {}; the installed build is {}",
                exe.display(),
                installed.display()
            ),
            "run the installed build to check this host",
        ),
        None => Check::warn(
            "installed-build",
            format!("development binary {}; no installed build", exe.display()),
            format!("install with `{INSTALL}` or `qaren update` from the root of the clone you installed from"),
        ),
    }
}

// `check` runs the effective runtime (QAREN_RUNTIME or the installed one), so it must be complete too.
fn effective_runtime(installed: Check, runtime: &Path) -> Check {
    if installed.status == Status::Fail || runtime.join("qa").join("walk.js").is_file() {
        return installed;
    }
    Check::fail(
        "installed-build",
        "the runtime named in the identity line has no qa/walk.js",
        format!("unset QAREN_RUNTIME or point it at a complete runtime; otherwise reinstall: `{INSTALL}`"),
    )
}

fn runtime_dirs(runtime_root: &Path) -> Check {
    let Ok(entries) = std::fs::read_dir(runtime_root) else {
        return Check::skip(
            "runtime-dirs",
            format!("no runtime directory at {}", runtime_root.display()),
        );
    };
    let mut names: Vec<String> = entries
        .flatten()
        .map(|entry| entry.file_name().to_string_lossy().into_owned())
        .filter(|name| name != VERSION && name != "runners" && !name.starts_with(".lock-"))
        .collect();
    names.sort();
    if names.is_empty() {
        return Check::pass("runtime-dirs", "no other runtime versions");
    }
    let (staging, others): (Vec<String>, Vec<String>) = names
        .into_iter()
        .partition(|name| name.starts_with(".staging-"));
    let mut problems = Vec::new();
    let mut fixes = Vec::new();
    if !staging.is_empty() {
        problems.push(format!("interrupted install: {}", staging.join(", ")));
        fixes.push(format!("repair it with: {INSTALL}"));
    }
    if !others.is_empty() {
        problems.push(format!("other runtime versions: {}", others.join(", ")));
        fixes.extend(others.iter().map(|old| {
            format!(
                "`rm -r {}` once nothing links to it",
                sh(runtime_root.join(old).display())
            )
        }));
    }
    Check::warn("runtime-dirs", problems.join("; "), fixes.join("; "))
}

fn source_checkout(runner: &mut dyn Runner, cwd: &Path) -> Check {
    let manifest = cwd.join(PLUGIN_MANIFEST);
    if !cwd.join(INSTALLER).is_file() || !manifest.is_file() {
        return Check::skip("source-checkout", "not in a QaReN checkout");
    }
    let in_this_clone = |label: &str, args: &[&str]| {
        CLONE_SELECTING_ENV.iter().fold(
            CmdSpec::new(label, "git", args, 10).cwd(cwd),
            |spec, key| spec.env_remove(key),
        )
    };
    let mark = runner.run(&in_this_clone("git-source-mark", &SOURCE_MARK_QUESTION));
    if source_mark(mark.exit_code, &mark.stdout) != SourceMark::Set {
        return Check::skip(
            "source-checkout",
            "this folder is not marked as a QaReN source install",
        );
    }
    let version = serde_json::from_str::<serde_json::Value>(&read(&manifest))
        .ok()
        .and_then(|json| json.get("version")?.as_str().map(str::to_string))
        .unwrap_or_else(|| "unknown".to_string());
    let head = runner.run(&in_this_clone("git-head", &DEV_COMMIT));
    let (head, version) = if head.ok() {
        let head = head.stdout.trim().to_string();
        let version = dev_version(&version, &head);
        (head, version)
    } else {
        ("an unknown commit".to_string(), version)
    };
    if version == VERSION {
        Check::pass(
            "source-checkout",
            format!("checkout at {head}, version {version}"),
        )
    } else {
        Check::warn(
            "source-checkout",
            format!("checkout at {head} is version {version}; this binary is {VERSION}"),
            "run `qaren update` here",
        )
    }
}

fn video_policy_check(policy: crate::record::VideoPolicy, file: &Path) -> Check {
    use crate::record::VideoPolicy;
    let source = file.display();
    match policy {
        VideoPolicy::Unknown => Check::fail("video", "unknown video policy", "video must be strict or non-strict"),
        VideoPolicy::Undeclared => Check::warn("video", format!("not declared in {source} (strict rules apply)"),
            "add video: non-strict when this app shows test data only, or video: strict"),
        VideoPolicy::DefaultNonStrict => Check::warn("video", format!("not declared in {source} (dev mode: non-strict rules apply)"),
            "add video: strict when this app can show real private data, or video: non-strict to keep dev mode; strict does not check ordinary on-screen text, such as a greeting with a name, unless it is listed under privateOnScreen, so a person must watch the clip before sharing it"),
        VideoPolicy::Strict => Check::pass("video", format!("strict declared in {source} (today's privacy checks apply)")),
        VideoPolicy::NonStrict => Check::pass("video", format!("non-strict declared in {source} (videos may be published; secret inputs stay withheld)")),
    }
}

fn config_check(file: &Path) -> (Check, Option<CheckConfig>) {
    if !file.exists() {
        return (
            Check::skip("config", format!("no config at {}", file.display())),
            None,
        );
    }
    let loaded = CheckConfig::load_named(file).and_then(|(config, _)| {
        config.refuse_private_list_without_strict(file)?;
        Ok(config)
    });
    let config = match loaded {
        Ok(config) => config,
        Err(refusal) => {
            let category = format!("{}: {:?}", file.display(), refusal.failure.code);
            // Only the named part is printed: a refusal's own detail may quote the file.
            let raw_detail = match &refusal.named {
                Some(named) => format!("{category}: {}", named.seen),
                None => category,
            };
            let detail = crate::redact::OutputText::from_output(&raw_detail).to_string();
            let fix = refusal.failure.next_action.to_string();
            return (Check::fail("config", detail, fix), None);
        }
    };
    let mut validation = config.validate_for_platform(Platform::Ios);
    if validation.is_ok() && config.android.is_some() {
        validation = config.validate_for_platform(Platform::Android);
    }
    // Like check, nothing from a config that fails validation (such as nodePath) is ever run.
    match validation {
        Ok(()) => (
            Check::pass("config", format!("{} is valid", file.display())),
            Some(config),
        ),
        Err(failure) => (
            Check::fail(
                "config",
                format!("{}: {:?}", file.display(), failure.code),
                "fix the config using the documented .qaren/config.yaml schema",
            ),
            None,
        ),
    }
}

fn login_checks(runner: &mut dyn Runner, root: &Path, config: Option<&CheckConfig>) -> Vec<Check> {
    let Some(config) = config else {
        return vec![Check::skip("login", "no app config")];
    };
    let mut platforms = vec!["ios"];
    if config.android.is_some() {
        platforms.push("android");
    }
    let actions = crate::actions::actions_dir(runner, root);
    platforms
        .into_iter()
        .map(|platform| {
            if let Some(slug) = &config.login_block {
                let Ok(actions) = &actions else {
                    return Check::warn(
                        "login",
                        format!("loginBlock {slug}: this checkout's saved blocks are not used"),
                        "use a real .qaren/actions directory, or see the saved-blocks row",
                    );
                };
                let Some(text) = crate::actions::show_for(actions, slug, platform, &config.app_id)
                else {
                    return Check::warn(
                        "login",
                        format!("loginBlock {slug} is not saved for {platform}"),
                        "run the plan that holds its `### Sign in` block once",
                    );
                };
                let Some(block) = crate::actions::login_block(&text) else {
                    return Check::fail(
                        "login",
                        format!("loginBlock {slug} for {platform} is not a readable saved block"),
                        "run the plan that holds its `### Sign in` block once to save it again",
                    );
                };
                if let Some(hint) = block.config_hint(slug, config.login_marker.as_ref()) {
                    let detail = match hint.code.as_str() {
                        "LOGIN_MARKER_MISMATCH" => format!(
                            "loginBlock {slug} for {platform}: could not confirm loginMarker against the first selector"
                        ),
                        _ => format!("loginBlock {slug} for {platform} cannot replay as login"),
                    };
                    return Check::warn("login", detail, hint.text);
                }
                Check::pass(
                    "login",
                    format!(
                        "loginBlock {slug} is saved for {platform} (inputs {})",
                        block.inputs.join(", ")
                    ),
                )
            } else {
                let hints: Vec<_> = crate::actions::list(runner, root)
                    .unwrap_or_default()
                    .into_iter()
                    .filter_map(|entry| {
                        let actions = actions.as_ref().ok()?;
                        crate::actions::login_hint(actions, &entry.slug, platform, config, true)
                    })
                    .collect();
                if hints.is_empty() {
                    Check::skip(
                        "login",
                        format!("no saved sign-in candidate for {platform}"),
                    )
                } else {
                    Check::warn(
                        "login",
                        format!("likely login block saved for {platform}"),
                        hints
                            .into_iter()
                            .map(|hint| hint.text)
                            .collect::<Vec<_>>()
                            .join("\n"),
                    )
                }
            }
        })
        .collect()
}

fn saved_blocks_check(runner: &mut dyn Runner, root: &Path, configured: bool) -> Check {
    use crate::actions::{
        actions_dir, corpus_hint, corpus_location, CorpusLocation, CorpusRefusal,
    };
    let local = match corpus_location(runner, root) {
        CorpusLocation::NotGit => return Check::skip("saved-blocks", "not a Git checkout"),
        CorpusLocation::Primary => return Check::pass("saved-blocks", "primary checkout"),
        CorpusLocation::Linked { local } => local,
    };
    let unsupported = || {
        Check::warn(
            "saved-blocks",
            "unsupported saved-block corpus path in this linked worktree",
            "use a local .qaren/actions directory or the main-copy link described in the saved-block contract",
        )
    };
    // Validate links before checking absence or config so a rejected link cannot become a skip.
    let dir = match actions_dir(runner, root) {
        Ok(dir) => dir,
        Err(CorpusRefusal::TrackedLink(_)) => {
            return Check::warn(
                "saved-blocks",
                "Git tracks this worktree's saved-block link, so QaReN does not use it",
                "use a real .qaren/actions directory, or see Saved blocks in the QaReN CLI README",
            );
        }
        Err(CorpusRefusal::Link(_)) => return unsupported(),
    };
    match std::fs::symlink_metadata(dir) {
        Ok(meta) if meta.is_dir() => {}
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Check::skip("saved-blocks", "no saved-block corpus in this linked worktree");
        }
        _ => return unsupported(),
    }
    if !configured {
        return Check::skip("saved-blocks", "no valid app config");
    }
    if !local {
        return Check::pass("saved-blocks", "saved blocks are linked to the main copy");
    }
    let status = crate::worktree::git(
        runner,
        "git-corpus-status",
        root,
        &[
            "--no-optional-locks",
            "status",
            "--porcelain=v1",
            "-z",
            "--untracked-files=all",
            "--ignored=matching",
            "--",
            ".qaren/actions",
        ],
        10,
    );
    match status
        .ok()
        .then(|| crate::run::porcelain_entries(&status.stdout).len())
    {
        Some(0) => Check::pass(
            "saved-blocks",
            "saved blocks in this linked worktree are committed",
        ),
        changed => Check::warn(
            "saved-blocks",
            "uncommitted saved blocks stay in this linked worktree",
            corpus_hint(changed.unwrap_or_else(|| {
                crate::actions::list(runner, root)
                    .map(|blocks| blocks.len())
                    .unwrap_or(0)
            }))
            .text,
        ),
    }
}

fn leftover(id: &'static str, found: Vec<String>, fixes: Vec<String>) -> Check {
    if found.is_empty() {
        Check::pass(id, "none found")
    } else {
        Check::warn(id, found.join("; "), fixes.join("; then "))
    }
}

fn dirs_present(dirs: impl IntoIterator<Item = PathBuf>) -> Vec<PathBuf> {
    dirs.into_iter().filter(|dir| dir.is_dir()).collect()
}

fn leftover_rows(
    home: &Path,
    codex_home: &Path,
    claude_config_dir: Option<&Path>,
    xdg_state: Option<&Path>,
    cwd: &Path,
    path_dirs: &[PathBuf],
    env_names: &[String],
) -> Vec<Check> {
    let claude_dir = claude_config_dir.map_or_else(|| home.join(".claude"), Path::to_path_buf);
    let claude_config = claude_config_dir.unwrap_or(home).join(".claude.json");
    vec![
        claude_plugin(&claude_dir),
        codex_plugin(home, codex_home),
        mcp_servers(home, codex_home, cwd, &claude_config),
        binaries(path_dirs),
        home_dirs(home, xdg_state),
        project(cwd),
        environment(env_names),
    ]
}

fn claude_plugin(claude_dir: &Path) -> Check {
    let plugins = claude_dir.join("plugins");
    let mut found = Vec::new();
    for file in [
        plugins.join("installed_plugins.json"),
        claude_dir.join("settings.json"),
    ] {
        if read(&file).contains("rn-dev-agent@rn-dev-agent") {
            found.push(format!("rn-dev-agent@rn-dev-agent in {}", file.display()));
        }
    }
    let marketplaces = plugins.join("known_marketplaces.json");
    if read(&marketplaces).contains("\"rn-dev-agent\":") {
        found.push(format!(
            "marketplace rn-dev-agent in {}",
            marketplaces.display()
        ));
    }
    let mut fixes = Vec::new();
    if !found.is_empty() {
        fixes.push(
            "claude plugin uninstall rn-dev-agent@rn-dev-agent && claude plugin marketplace remove rn-dev-agent"
                .to_string(),
        );
    }
    for dir in dirs_present([
        plugins.join("cache").join("rn-dev-agent"),
        plugins.join("marketplaces").join("rn-dev-agent"),
    ]) {
        found.push(dir.display().to_string());
        fixes.push(format!("rm -r {}", sh(dir.display())));
    }
    leftover("1x-claude-plugin", found, fixes)
}

fn codex_plugin(home: &Path, codex_home: &Path) -> Check {
    let config = codex_home.join("config.toml");
    let text = read(&config);
    let mut found: Vec<String> = [
        "[plugins.\"rn-dev-agent@rn-dev-agent\"]",
        "[marketplaces.rn-dev-agent]",
    ]
    .into_iter()
    .filter(|header| text.contains(header))
    .map(|header| format!("{header} in {}", config.display()))
    .collect();
    found.extend(
        dirs_present([codex_home
            .join(".tmp")
            .join("marketplaces")
            .join("rn-dev-agent")])
        .iter()
        .map(|dir| dir.display().to_string()),
    );
    let mut fixes = Vec::new();
    if !found.is_empty() {
        fixes.push(
            "codex plugin remove rn-dev-agent@rn-dev-agent && codex plugin marketplace remove rn-dev-agent"
                .to_string(),
        );
    }
    for dir in dirs_present([codex_home
        .join("plugins")
        .join("cache")
        .join("rn-dev-agent")])
    {
        found.push(dir.display().to_string());
        fixes.push(format!(
            "rmdir {} (if it is not empty, inspect it rather than deleting it)",
            sh(dir.display())
        ));
    }
    let cursor = home.join(".cursor");
    let cursor_plugins = cursor.join("plugins");
    let mut cursor_found = dirs_present(
        std::fs::read_dir(cursor_plugins.join("cache"))
            .into_iter()
            .flatten()
            .flatten()
            .map(|marketplace| marketplace.path().join("rn-dev-agent"))
            .chain([cursor_plugins.join("local").join("rn-dev-agent")]),
    );
    let cursor_mcp = cursor.join("mcp.json");
    if read(&cursor_mcp).contains("rn-dev-agent") {
        cursor_found.push(cursor_mcp);
    }
    if !cursor_found.is_empty() {
        cursor_found.sort();
        found.push(format!("Cursor: {}", joined(&cursor_found)));
        fixes.push("In Cursor, remove the plugin from Customize > Plugins".to_string());
    }
    leftover("1x-codex-plugin", found, fixes)
}

fn json_mcp_servers(file: &Path) -> Vec<String> {
    let Ok(json) = serde_json::from_str::<serde_json::Value>(&read(file)) else {
        return Vec::new();
    };
    let mut tables = vec![json.get("mcpServers")];
    if let Some(projects) = json.get("projects").and_then(serde_json::Value::as_object) {
        tables.extend(projects.values().map(|project| project.get("mcpServers")));
    }
    let mut names: Vec<String> = tables
        .into_iter()
        .flatten()
        .filter_map(serde_json::Value::as_object)
        .flatten()
        .filter(|(_, server)| {
            let text = server.to_string();
            MCP_MARKERS.iter().any(|marker| text.contains(marker))
        })
        .map(|(name, _)| name.clone())
        .collect();
    names.dedup();
    names
}

// Only the section header is ever reported; the body can hold secrets.
fn table_header_end(line: &str) -> Option<usize> {
    let mut quote = None;
    let mut escaped = false;
    for (index, ch) in line.char_indices() {
        match quote {
            Some('"') if escaped => escaped = false,
            Some('"') if ch == '\\' => escaped = true,
            Some(open) if ch == open => quote = None,
            Some(_) => {}
            None if ch == '"' || ch == '\'' => quote = Some(ch),
            None if ch == ']' => return Some(index),
            None => {}
        }
    }
    None
}

#[derive(Debug, PartialEq)]
enum McpHeader {
    Named(String),
    Malformed(usize),
}

fn toml_mcp_headers(text: &str) -> Vec<McpHeader> {
    let mut current: Option<McpHeader> = None;
    let mut headers: Vec<McpHeader> = Vec::new();
    for (index, line) in text.lines().map(str::trim).enumerate() {
        if line.starts_with('[') {
            // An unclosed header is reported by line number only: its `# ...` tail can hold private notes.
            current = line.starts_with("[mcp_servers.").then(|| {
                table_header_end(line).map_or(McpHeader::Malformed(index + 1), |end| {
                    McpHeader::Named(line[..=end].to_string())
                })
            });
        }
        if MCP_MARKERS.iter().any(|marker| line.contains(marker)) {
            if let Some(header) = current.take().filter(|header| !headers.contains(header)) {
                headers.push(header);
            }
        }
    }
    headers
}

fn mcp_servers(home: &Path, codex_home: &Path, cwd: &Path, claude_config: &Path) -> Check {
    let mut found = Vec::new();
    let mut fixes = Vec::new();
    for (file, claude) in [
        (claude_config.to_path_buf(), true),
        (cwd.join(".mcp.json"), true),
        (home.join(".cursor").join("mcp.json"), false),
    ] {
        for name in json_mcp_servers(&file) {
            found.push(format!("server {name} in {}", file.display()));
            fixes.push(if claude {
                format!("claude mcp remove {}", sh(&name))
            } else {
                format!("delete {} from {}", sh(&name), sh(file.display()))
            });
        }
    }
    let codex_config = codex_home.join("config.toml");
    for header in toml_mcp_headers(&read(&codex_config)) {
        match header {
            McpHeader::Named(header) => {
                found.push(format!("{header} in {}", codex_config.display()));
                fixes.push(format!(
                    "delete {} from {}",
                    sh(&header),
                    sh(codex_config.display())
                ));
            }
            McpHeader::Malformed(line) => {
                found.push(format!(
                    "a malformed MCP entry referencing the 1.x server at line {line} of {}",
                    codex_config.display()
                ));
                fixes.push(format!(
                    "open {} and remove the malformed MCP entry at line {line}",
                    sh(codex_config.display())
                ));
            }
        }
    }
    leftover("1x-mcp", found, fixes)
}

fn binaries(path_dirs: &[PathBuf]) -> Check {
    let hits: Vec<PathBuf> = ["rn-dev-agent-core", "rn-experience-trends"]
        .into_iter()
        .flat_map(|name| find_on_path(path_dirs, name))
        .collect();
    let fixes = if hits.is_empty() {
        Vec::new()
    } else {
        vec!["npm rm -g rn-dev-agent-core".to_string()]
    };
    leftover(
        "1x-binaries",
        hits.iter().map(|hit| hit.display().to_string()).collect(),
        fixes,
    )
}

fn home_dirs(home: &Path, xdg_state: Option<&Path>) -> Check {
    let actions_home = home.join(".rn-dev-agent");
    let candidates = [
        actions_home.clone(),
        home.join(".cache").join("rn-dev-agent"),
        home.join("Library").join("Caches").join("rn-dev-agent"),
        home.join("Library")
            .join("Application Support")
            .join("rn-dev-agent"),
        home.join(".claude").join("rn-agent"),
    ]
    .into_iter()
    .chain(xdg_state.map(|state| state.join("rn-dev-agent")));
    let dirs = dirs_present(candidates);
    let fixes = dirs
        .iter()
        .map(|dir| {
            if *dir == actions_home {
                format!(
                    "archive {} if those flows matter, then rm -r {}",
                    sh(dir.join("actions.db").display()),
                    sh(dir.display())
                )
            } else {
                format!("rm -r {}", sh(dir.display()))
            }
        })
        .collect();
    leftover(
        "1x-home-dirs",
        dirs.iter().map(|dir| dir.display().to_string()).collect(),
        fixes,
    )
}

fn project(cwd: &Path) -> Check {
    let mut found = Vec::new();
    let mut fixes = Vec::new();
    let agent = cwd.join(".rn-agent");
    if agent.is_dir() {
        let parts: Vec<&str> = ["config.json", "actions/", "state/", "e2e/", "dev-bridge.ts"]
            .into_iter()
            .filter(|part| agent.join(part.trim_end_matches('/')).exists())
            .collect();
        found.push(if parts.is_empty() {
            agent.display().to_string()
        } else {
            format!("{} ({})", agent.display(), parts.join(", "))
        });
        fixes.push(
            "archive .rn-agent/actions/ if those flows matter, then retire .rn-agent/".to_string(),
        );
    }
    for name in ["CLAUDE.md", "AGENTS.md"] {
        let file = cwd.join(name);
        let text = read(&file);
        if PROJECT_SENTINELS
            .iter()
            .any(|sentinel| text.contains(sentinel))
        {
            found.push(format!("rn-dev-agent template block in {}", file.display()));
            fixes.push(format!("remove the rn-dev-agent block from {name}"));
        }
    }
    let tsconfig = cwd.join("tsconfig.json");
    if read(&tsconfig).contains(".rn-agent/dev-bridge.ts") {
        found.push(format!(".rn-agent/dev-bridge.ts in {}", tsconfig.display()));
        fixes.push("remove .rn-agent/dev-bridge.ts from tsconfig.json".to_string());
    }
    if !fixes.is_empty() {
        // The app repository may not be the user's to change, and QaReN never reads these files.
        fixes = vec![format!(
            "QaReN ignores these 1.x files, so leave them unless you maintain this repository; if you do, {}",
            fixes.join(", then ")
        )];
    }
    leftover("1x-project", found, fixes)
}

fn environment(names: &[String]) -> Check {
    let mut matched: Vec<String> = names
        .iter()
        .filter(|name| {
            ENV_PREFIXES.iter().any(|prefix| name.starts_with(prefix))
                || ENV_NAMES.contains(&name.as_str())
        })
        .cloned()
        .collect();
    matched.sort();
    let fixes = if matched.is_empty() {
        Vec::new()
    } else {
        let names: Vec<String> = matched.iter().map(sh).collect();
        vec![format!("unset {} in your shell profile", names.join(" "))]
    };
    leftover("1x-env", matched, fixes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::exec::{CmdOutput, MockRunner};

    struct Scratch(PathBuf);

    impl Scratch {
        fn new(name: &str) -> Self {
            let root =
                std::env::temp_dir().join(format!("qaren-doctor-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&root);
            std::fs::create_dir_all(&root).unwrap();
            Scratch(root.canonicalize().unwrap())
        }

        fn path(&self, rel: &str) -> PathBuf {
            self.0.join(rel)
        }

        fn file(&self, rel: &str, content: &str) -> PathBuf {
            let path = self.path(rel);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(&path, content).unwrap();
            path
        }

        fn exe(&self, rel: &str) -> PathBuf {
            let path = self.file(rel, "#!/bin/sh\n");
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
            path
        }

        fn dir(&self, rel: &str) -> PathBuf {
            let path = self.path(rel);
            std::fs::create_dir_all(&path).unwrap();
            path
        }

        fn link(&self, rel: &str, target: &Path) -> PathBuf {
            let path = self.path(rel);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::os::unix::fs::symlink(target, &path).unwrap();
            path
        }

        fn install(&self, version: &str) -> PathBuf {
            let dir = format!(".qaren/runtime/{version}");
            self.file(&format!("{dir}/VERSION"), &format!("{version}\n"));
            self.file(
                &format!("{dir}/.tarball-sha256"),
                &format!("{}\n", "ab".repeat(32)),
            );
            self.file(&format!("{dir}/runtime/qa/walk.js"), "");
            self.exe(&format!("{dir}/bin/qaren"))
        }

        fn runtime_root(&self) -> PathBuf {
            self.path(".qaren/runtime")
        }

        fn tree(&self) -> Vec<(PathBuf, u64, std::time::SystemTime)> {
            fn walk(dir: &Path, out: &mut Vec<(PathBuf, u64, std::time::SystemTime)>) {
                for entry in std::fs::read_dir(dir).unwrap().flatten() {
                    let meta = std::fs::symlink_metadata(entry.path()).unwrap();
                    out.push((entry.path(), meta.len(), meta.modified().unwrap()));
                    if meta.is_dir() {
                        walk(&entry.path(), out);
                    }
                }
            }
            let mut out = Vec::new();
            walk(&self.0, &mut out);
            out.sort();
            out
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn row<'a>(report: &'a Report, id: &str) -> &'a Check {
        report.checks.iter().find(|c| c.id == id).unwrap()
    }

    const RUNTIMES: &str = r#"{"runtimes":[{"name":"iOS 26.0","identifier":"com.apple.CoreSimulator.SimRuntime.iOS-26-0","platform":"iOS","isAvailable":true},{"name":"watchOS 26.0","identifier":"w","platform":"watchOS","isAvailable":true}]}"#;

    fn script_toolchain(runner: &mut MockRunner, node: Option<&str>, runtimes: &str) {
        runner.expect_run(
            "xcodebuild -version",
            CmdOutput::success("Xcode 26.0\nBuild version 17A324\n"),
        );
        if cfg!(target_os = "macos") {
            runner.expect_run(
                "xcrun swift --version",
                CmdOutput::success("Apple Swift version 6.4 (swiftlang-test clang-test)\n"),
            );
        }
        runner.expect_run("simctl list runtimes --json", CmdOutput::success(runtimes));
        if let Some(node) = node {
            runner.expect_run("node --version", CmdOutput::success(node));
        }
        runner.expect_run("pnpm --version", CmdOutput::success("10.0.0\n"));
        runner.expect_run("corepack --version", CmdOutput::success("0.34.0\n"));
        runner.expect_run("pod --version", CmdOutput::success("1.16.2\n"));
        runner.expect_run("df -Pk", df(500_000_000));
    }

    fn interface_fixture(s: &Scratch, package: &str, version: &str) {
        let module = if package == "expo-modules-core" {
            "ExpoModulesCore"
        } else {
            "ExpoModulesJSI"
        };
        s.file(
            &format!("app/node_modules/{package}/apple/Products/Public.xcframework/Info.plist"),
            "synthetic plist",
        );
        s.file(&format!("app/node_modules/{package}/apple/Products/Public.xcframework/simulator/{module}.framework/Modules/{module}.swiftmodule/arm64.swiftinterface"), &format!("// swift-compiler-version: Apple Swift version {version} (swiftlang-test clang-test)\n"));
    }

    fn plist_probe(runner: &mut MockRunner) {
        runner.expect_run("plutil -convert", CmdOutput::success(r#"{"AvailableLibraries":[{"LibraryIdentifier":"simulator","SupportedPlatform":"ios","SupportedPlatformVariant":"simulator"}]}"#));
    }

    #[test]
    fn successful_compiler_probes_accept_private_stderr_notices() {
        let mut runner = MockRunner::new();
        for (command, stdout) in [
            ("xcodebuild -version", "Xcode 27.0\nBuild version 27A1\n"),
            (
                "xcrun swift --version",
                "Apple Swift version 6.4 (swiftlang-test clang-test)\n",
            ),
        ] {
            runner.expect_run(
                command,
                CmdOutput {
                    stderr: "private DVT notice\n".into(),
                    ..CmdOutput::success(stdout)
                },
            );
        }
        let compiler = crate::ios_toolchain::CompilerIdentity::collect(&mut runner);
        let check = xcode(Some(&compiler));
        assert_eq!(check.status, Status::Pass);
        assert_eq!(
            compiler.swift,
            crate::ios_toolchain::SwiftVersion::parse("6.4")
        );
        assert!(compiler.xcode_hash.is_some());
        assert!(!check.detail.contains("private"));
        assert_eq!(runner.remaining(), 0);
    }

    #[test]
    fn resolved_packages_outside_the_app_keep_the_compiler_warning() {
        let s = Scratch::new("resolved-expo-compiler");
        let app = s.dir("app");
        s.file("app/package.json", r#"{"dependencies":{"expo":"56.0.0"}}"#);
        interface_fixture(&s, "expo-modules-core", "6.3.1");
        let installed = s.path("hoisted-core");
        std::fs::rename(app.join("node_modules/expo-modules-core"), &installed).unwrap();
        let before = s.tree();
        let mut runner = MockRunner::new();
        runner.expect_run(
            "node -e",
            CmdOutput::success(&serde_json::to_string(&installed).unwrap()),
        );
        plist_probe(&mut runner);
        runner.expect_run("node -e", CmdOutput::success("null"));
        let compiler = crate::ios_toolchain::CompilerIdentity {
            swift: crate::ios_toolchain::SwiftVersion::parse("6.4"),
            ..Default::default()
        };
        let check = ios_toolchain_match(&mut runner, &app, Some(compiler));
        assert_eq!(check.status, Status::Warn);
        assert!(check.detail.contains("is newer than"));
        assert!(check.detail.contains("expo-modules-core"));
        assert!(check.fix.unwrap().contains("regenerate pods"));
        assert_eq!(runner.remaining(), 0);
        assert_eq!(s.tree(), before);
    }

    #[test]
    fn newer_host_warning_wins_when_another_interface_needs_a_newer_compiler() {
        let s = Scratch::new("mixed-interface-compilers");
        let app = s.dir("app");
        s.file("app/package.json", r#"{"dependencies":{"expo":"56.0.0"}}"#);
        interface_fixture(&s, "expo-modules-core", "6.5");
        interface_fixture(&s, "expo-modules-jsi", "6.3.1");
        let mut runner = MockRunner::new();
        plist_probe(&mut runner);
        plist_probe(&mut runner);
        let compiler = crate::ios_toolchain::CompilerIdentity {
            swift: crate::ios_toolchain::SwiftVersion::parse("6.4"),
            ..Default::default()
        };
        let check = ios_toolchain_match(&mut runner, &app, Some(compiler));
        assert_eq!(check.status, Status::Warn);
        assert!(check.detail.contains("is newer than"));
        assert!(check.detail.contains("expo-modules-jsi"));
        assert_eq!(runner.remaining(), 0);
    }

    #[test]
    fn ios_toolchain_rows_compare_compilers_without_a_build_or_device_command() {
        for (version, source, expected, detail) in [
            ("6.3.1", false, Status::Warn, "is newer than"),
            (
                "6.4",
                false,
                Status::Pass,
                "compatibility is not guaranteed",
            ),
            ("6.5", false, Status::Warn, "is older than"),
            (
                "unknown-private-field",
                false,
                Status::Warn,
                "compatibility unknown",
            ),
            ("6.3.1", true, Status::Warn, "is newer than"),
        ] {
            let s = Scratch::new("compiler-row");
            let app = s.dir("app");
            s.file("app/package.json", r#"{"dependencies":{"expo":"56.0.0"}}"#);
            interface_fixture(&s, "expo-modules-core", version);
            let mut runner = MockRunner::new();
            if source {
                runner
                    .environment
                    .insert("EXPO_USE_PRECOMPILED_MODULES".into(), "0".into());
            }
            plist_probe(&mut runner);
            runner.expect_run("node -e", CmdOutput::success("null"));
            let compiler = crate::ios_toolchain::CompilerIdentity {
                swift: crate::ios_toolchain::SwiftVersion::parse("6.4"),
                ..Default::default()
            };
            let check = ios_toolchain_match(&mut runner, &app, Some(compiler));
            assert_eq!(check.status, expected, "{version}");
            assert!(check.detail.contains(detail), "{:?}", check);
            assert!(!check.detail.contains("private-field"));
            assert!(!app.join("ios").exists());
            assert!(runner.calls.iter().all(|spec| matches!(
                spec.label.as_str(),
                "expo-xcframework-plist" | "expo-module-resolve"
            )));
            assert_eq!(runner.remaining(), 0);
        }
    }

    #[test]
    fn ios_toolchain_reads_precompiled_interfaces_extracted_into_pods() {
        for extracted in [true, false] {
            let s = Scratch::new("pods-interface");
            let app = s.dir("app");
            s.file("app/package.json", r#"{"dependencies":{"expo":"56.0.0"}}"#);
            pods_linkage_fixture(&s, true);
            // The npm package ships only tarballs, behind more entries than the walk budget.
            s.file("app/node_modules/expo-modules-core/prebuilds/output/debug/xcframeworks/ExpoModulesCore.tar.gz", "tarball");
            for i in 0..300 {
                s.file(
                    &format!("app/node_modules/expo-modules-core/ios/Source{i}.swift"),
                    "",
                );
            }
            let mut runner = MockRunner::new();
            if extracted {
                let framework = "app/ios/Pods/ExpoModulesCore/ExpoModulesCore.xcframework";
                s.file(&format!("{framework}/Info.plist"), "synthetic plist");
                s.file(&format!("{framework}/simulator/ExpoModulesCore.framework/Modules/ExpoModulesCore.swiftmodule/arm64.swiftinterface"), "// swift-compiler-version: Apple Swift version 6.3.1 (swiftlang-test clang-test)\n");
                plist_probe(&mut runner);
                runner.expect_run("node -e", CmdOutput::success("null"));
            }
            let compiler = crate::ios_toolchain::CompilerIdentity {
                swift: crate::ios_toolchain::SwiftVersion::parse("6.4"),
                ..Default::default()
            };
            let check = ios_toolchain_match(&mut runner, &app, Some(compiler));
            assert_eq!(check.status, Status::Warn, "{check:?}");
            if extracted {
                assert!(
                    check.detail.contains("expo-modules-core (6.3.1)"),
                    "{check:?}"
                );
                assert!(check.detail.contains("is newer than"));
                assert_eq!(check.fix.as_deref(), Some(crate::ios_toolchain::SOURCE_FIX));
            } else {
                assert!(check.detail.contains("compatibility unknown"), "{check:?}");
            }
            assert_eq!(runner.remaining(), 0);
        }
    }

    fn pods_linkage_fixture(s: &Scratch, precompiled: bool) {
        s.file(
            "app/ios/Pods/Local Podspecs/ExpoModulesCore.podspec.json",
            if precompiled {
                r#"{"name":"ExpoModulesCore","vendored_frameworks":["ExpoModulesCore.xcframework"]}"#
            } else {
                r#"{"name":"ExpoModulesCore","source_files":["ios/**/*.swift"]}"#
            },
        );
        s.file(
            "app/ios/Pods/Target Support Files/ExpoModulesCore/ExpoModulesCore.debug.xcconfig",
            if precompiled {
                "FRAMEWORK_SEARCH_PATHS = XCFrameworkIntermediates/ExpoModulesCore\n"
            } else {
                "PODS_TARGET_SRCROOT = ${PODS_ROOT}/../../node_modules/expo-modules-core\n"
            },
        );
    }

    #[test]
    fn source_request_requires_installed_source_linkage_before_suppressing_core_diagnostics() {
        for linkage in ["precompiled", "missing", "ambiguous", "source"] {
            for version in [None, Some("6.3.1"), Some("6.4")] {
                for matching_jsi in [false, true] {
                    let s = Scratch::new("installed-pods-compiler");
                    let app = s.dir("app");
                    s.file("app/package.json", r#"{"dependencies":{"expo":"56.0.0"}}"#);
                    if let Some(version) = version {
                        interface_fixture(&s, "expo-modules-core", version);
                    }
                    if linkage != "missing" {
                        pods_linkage_fixture(&s, linkage == "precompiled");
                    }
                    if linkage == "ambiguous" {
                        s.file("app/ios/Pods/Target Support Files/ExpoModulesCore/ExpoModulesCore.debug.xcconfig", "custom linkage\n");
                    }
                    if matching_jsi {
                        interface_fixture(&s, "expo-modules-jsi", "6.4");
                    }
                    let before = s.tree();
                    let mut runner = MockRunner::new();
                    runner
                        .environment
                        .insert("EXPO_USE_PRECOMPILED_MODULES".into(), "0".into());
                    if linkage != "source" {
                        if version.is_some() {
                            plist_probe(&mut runner);
                        } else {
                            runner.expect_run("node -e", CmdOutput::success("null"));
                        }
                    }
                    if matching_jsi {
                        plist_probe(&mut runner);
                    } else {
                        runner.expect_run("node -e", CmdOutput::success("null"));
                    }
                    let compiler = crate::ios_toolchain::CompilerIdentity {
                        swift: crate::ios_toolchain::SwiftVersion::parse("6.4"),
                        ..Default::default()
                    };
                    let check = ios_toolchain_match(&mut runner, &app, Some(compiler));
                    assert_eq!(
                        check.status,
                        if linkage == "source" {
                            Status::Pass
                        } else {
                            Status::Warn
                        },
                        "{linkage} {version:?} {matching_jsi}: {check:?}"
                    );
                    if linkage == "source" {
                        assert!(check.detail.contains("source linkage is proven"));
                        assert!(check.fix.is_none());
                    } else {
                        assert!(check.fix.as_ref().unwrap().contains("regenerate pods"));
                        if version == Some("6.3.1") {
                            assert!(check.detail.contains("expo-modules-core"));
                            assert!(check.detail.contains("is newer than"));
                        }
                    }
                    assert_eq!(runner.remaining(), 0);
                    assert!(runner.calls.iter().all(|spec| matches!(
                        spec.label.as_str(),
                        "expo-xcframework-plist" | "expo-module-resolve"
                    )));
                    assert_eq!(s.tree(), before);
                }
            }
        }
    }

    #[test]
    fn source_export_keeps_regeneration_guidance_with_unknown_config() {
        for (path, contents) in [
            ("app/app.config.ts", "export default {};\n"),
            ("app/ios/Podfile", "custom pod installation\n"),
        ] {
            for interface in [false, true] {
                let s = Scratch::new("source-export-unknown-config");
                let app = s.dir("app");
                s.file("app/package.json", r#"{"dependencies":{"expo":"56.0.0"}}"#);
                s.file(path, contents);
                if interface {
                    interface_fixture(&s, "expo-modules-core", "6.4");
                }
                let before = s.tree();
                let mut runner = MockRunner::new();
                runner
                    .environment
                    .insert("EXPO_USE_PRECOMPILED_MODULES".into(), "0".into());
                if interface {
                    plist_probe(&mut runner);
                } else {
                    runner.expect_run("node -e", CmdOutput::success("null"));
                }
                runner.expect_run("node -e", CmdOutput::success("null"));
                let compiler = crate::ios_toolchain::CompilerIdentity {
                    swift: crate::ios_toolchain::SwiftVersion::parse("6.4"),
                    ..Default::default()
                };
                let check = ios_toolchain_match(&mut runner, &app, Some(compiler));
                assert_eq!(check.status, Status::Warn, "{path} {interface}: {check:?}");
                assert!(check.fix.as_ref().unwrap().contains("regenerate pods"));
                assert_eq!(runner.remaining(), 0);
                assert!(runner.calls.iter().all(|spec| matches!(
                    spec.label.as_str(),
                    "expo-xcframework-plist" | "expo-module-resolve"
                )));
                assert_eq!(s.tree(), before);
            }
        }
    }

    #[test]
    fn source_selection_does_not_suppress_an_independent_jsi_interface_warning() {
        for source_proven in [false, true] {
            let s = Scratch::new("jsi-compiler");
            let app = s.dir("app");
            s.file("app/package.json", r#"{"dependencies":{"expo":"56.0.0"}}"#);
            interface_fixture(&s, "expo-modules-jsi", "6.3.1");
            if source_proven {
                pods_linkage_fixture(&s, false);
            }
            let mut runner = MockRunner::new();
            if !source_proven {
                runner.expect_run("node -e", CmdOutput::success("null"));
            }
            runner
                .environment
                .insert("EXPO_USE_PRECOMPILED_MODULES".into(), "0".into());
            plist_probe(&mut runner);
            let compiler = crate::ios_toolchain::CompilerIdentity {
                swift: crate::ios_toolchain::SwiftVersion::parse("6.4"),
                ..Default::default()
            };
            let check = ios_toolchain_match(&mut runner, &app, Some(compiler));
            assert_eq!(check.status, Status::Warn);
            assert!(check.detail.contains("expo-modules-jsi"));
            let fix = check.fix.unwrap();
            assert!(fix.contains("DEVELOPER_DIR"));
            assert!(fix.contains("patch versions"));
            assert_eq!(fix.contains("regenerate pods"), !source_proven);
            assert!(!fix.contains("select source-built"));
        }
    }

    #[test]
    fn an_app_without_expo_does_not_get_a_pod_regeneration_warning() {
        let s = Scratch::new("no-expo-compiler");
        let app = s.dir("app");
        s.file(
            "app/package.json",
            r#"{"dependencies":{"react-native":"0.84.0"}}"#,
        );
        interface_fixture(&s, "expo-modules-core", "6.3.1");
        let hoisted = s.dir("node_modules").join("expo-modules-core");
        std::fs::rename(app.join("node_modules/expo-modules-core"), &hoisted).unwrap();
        let mut runner = MockRunner::new();
        runner.expect_run(
            "node -e",
            CmdOutput::success(&serde_json::to_string(&hoisted).unwrap()),
        );
        runner
            .environment
            .insert("EXPO_USE_PRECOMPILED_MODULES".into(), "0".into());
        let compiler = crate::ios_toolchain::CompilerIdentity {
            swift: crate::ios_toolchain::SwiftVersion::parse("6.4"),
            ..Default::default()
        };
        let before = s.tree();
        let check = ios_toolchain_match(&mut runner, &app, Some(compiler));
        assert_eq!(check.status, Status::Skip);
        assert!(check.fix.is_none());
        assert!(runner.calls.is_empty());
        assert_eq!(s.tree(), before);
    }

    #[test]
    fn absent_frameworks_skip_after_resolution_and_unsupported_hosts_need_no_commands() {
        let s = Scratch::new("no-compiler-frameworks");
        let app = s.dir("app");
        s.file("app/package.json", r#"{"dependencies":{"expo":"56.0.0"}}"#);
        let mut runner = MockRunner::new();
        runner.expect_run("node -e", CmdOutput::success("null"));
        runner.expect_run("node -e", CmdOutput::success("null"));
        let compiler = crate::ios_toolchain::CompilerIdentity {
            swift: crate::ios_toolchain::SwiftVersion::parse("6.4"),
            ..Default::default()
        };
        assert_eq!(
            ios_toolchain_match(&mut runner, &app, Some(compiler)).status,
            Status::Skip
        );
        assert_eq!(
            ios_toolchain_match(&mut runner, &app, None).status,
            Status::Skip
        );
        assert_eq!(runner.calls.len(), 2);
        assert!(runner
            .calls
            .iter()
            .all(|spec| spec.label == "expo-module-resolve"));
    }

    #[test]
    fn pnpm_source_names_corepack_shim_and_actionable_group_fix() {
        let scratch = Scratch::new("pnpm-source");
        let target = scratch.exe("corepack/dist/pnpm.js");
        let entry = scratch.link("bin/pnpm", &target);
        let mut runner = MockRunner::new();
        runner
            .environment
            .insert("PATH".into(), entry.parent().unwrap().display().to_string());
        runner.expect_run("QAREN_PNPM_LAUNCH_GROUP", CmdOutput::failed(1, ""));
        let check = pnpm_source(&mut runner, &scratch.0, &scratch.0);
        assert_eq!(check.status, Status::Warn);
        assert!(check.detail.contains("PNPM_PROCESS_GROUP_UNSUPPORTED"));
        assert!(check.detail.contains(entry.to_str().unwrap()));
        assert!(check.detail.contains(target.to_str().unwrap()));
        assert!(check
            .fix
            .unwrap()
            .contains("installed pnpm executable first"));
        assert_eq!(runner.calls.len(), 1);
        assert!(runner.calls[0]
            .env
            .contains(&("COREPACK_ENABLE_NETWORK".into(), "0".into())));
    }

    #[test]
    fn pnpm_source_timed_out_probe_warns_without_version_advice() {
        let scratch = Scratch::new("pnpm-source-timeout");
        let target = scratch.exe("corepack/dist/pnpm.js");
        let entry = scratch.link("bin/pnpm", &target);
        let mut runner = MockRunner::new();
        runner
            .environment
            .insert("PATH".into(), entry.parent().unwrap().display().to_string());
        runner.expect_run(
            "QAREN_PNPM_LAUNCH_GROUP",
            CmdOutput {
                timed_out: true,
                duration_ms: 30_056,
                ..Default::default()
            },
        );
        let check = pnpm_source(&mut runner, &scratch.0, &scratch.0);
        assert_eq!(check.status, Status::Warn);
        assert!(check.detail.contains("PNPM_PROBE_TIMED_OUT"));
        assert!(check.detail.contains("30056"));
        assert!(check.detail.contains(entry.to_str().unwrap()));
        assert!(check.detail.contains(target.to_str().unwrap()));
        assert!(!check.detail.contains("PNPM_PROCESS_GROUP_UNSUPPORTED"));
        let fix = check.fix.unwrap();
        assert!(fix.contains("less loaded"));
        assert!(!fix.contains("select a pnpm version"));
        assert_eq!(runner.calls.len(), 1);
        assert_eq!(runner.calls[0].timeout_seconds, 30);
        assert!(runner.calls[0]
            .env
            .contains(&("COREPACK_ENABLE_NETWORK".into(), "0".into())));
        assert!(runner.calls[0]
            .env
            .contains(&("COREPACK_ENABLE_AUTO_PIN".into(), "0".into())));
    }

    #[test]
    fn pnpm_source_says_which_pnpm_it_tested() {
        const DEFAULT: &str =
            "the app names no pnpm version, so this computer's default pnpm was tested";
        for (package, home, tested_default) in [
            (r#"{"name":"app"}"#, "home", true),
            (r#"{"packageManager":"pnpm@11.5.2"}"#, "home", false),
            (r#"{"packageManager":"pnpm@11.5.2"}"#, "missing", false),
        ] {
            let scratch = Scratch::new("pnpm-source-version");
            let entry = scratch.exe("bin/pnpm");
            scratch.file("app/package.json", package);
            scratch.dir("home");
            let mut runner = MockRunner::new();
            runner
                .environment
                .insert("PATH".into(), entry.parent().unwrap().display().to_string());
            runner.expect_run(
                "QAREN_PNPM_LAUNCH_GROUP",
                CmdOutput::success("qaren-pnpm-group-ok\n"),
            );
            let check = pnpm_source(&mut runner, &scratch.path("app"), &scratch.path(home));
            if home == "missing" {
                assert_eq!(check.status, Status::Warn);
                assert!(
                    check.detail.contains("pnpm was not tested"),
                    "{}",
                    check.detail
                );
                assert_eq!(
                    check.fix.as_deref(),
                    Some(
                        "make sure the QaReN home exists and is writable, then re-run qaren doctor"
                    )
                );
                assert!(runner.calls.is_empty());
                assert!(!scratch.path("missing").exists());
                continue;
            }
            assert_eq!(check.status, Status::Pass, "{}", check.detail);
            assert_eq!(
                check.detail.contains(DEFAULT),
                tested_default,
                "{}",
                check.detail
            );
            let project_spec = runner.calls[0]
                .env
                .iter()
                .find(|(key, _)| key == "COREPACK_ENABLE_PROJECT_SPEC")
                .map(|(_, value)| value.as_str());
            assert_eq!(project_spec, tested_default.then_some("0"));
        }
    }

    fn df(available_kb: u64) -> CmdOutput {
        CmdOutput::success(&format!(
            "Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/disk3 976490576 1 {available_kb} 45% /\n"
        ))
    }

    fn run_doctor(
        runner: &mut MockRunner,
        scratch: &Scratch,
        cwd: &Path,
        exe: Option<PathBuf>,
    ) -> Report {
        let runtime = exe
            .as_ref()
            .and_then(|exe| exe.parent()?.parent())
            .map_or(PathBuf::from("/runtime"), |dir| dir.join("runtime"));
        runner.expect_run(
            "--git-common-dir",
            CmdOutput::failed(128, "not a git checkout"),
        );
        script_host(
            runner,
            config_check(&cwd.join(DEFAULT_CONFIG_PATH)).1.is_some(),
        );
        doctor(
            runner,
            &scratch.0,
            &scratch.0.join(".qaren"),
            cwd,
            exe,
            runtime,
            None,
        )
    }

    fn script_host(runner: &mut MockRunner, candidate: bool) {
        runner.expect_run("ps -axww", CmdOutput::failed(1, "unavailable"));
        if cfg!(target_os = "macos") {
            runner.expect_run(
                "simctl list devices -j",
                CmdOutput::failed(1, "unavailable"),
            );
            for command in ["vm_stat", "sysctl", "top"] {
                runner.expect_run(command, CmdOutput::failed(1, "unavailable"));
            }
        } else {
            for command in [
                "/proc/meminfo",
                "/proc/loadavg /proc/stat",
                "/proc/stat",
                "java -version",
                "lsof -v",
            ] {
                runner.expect_run(command, CmdOutput::failed(1, "unavailable"));
            }
        }
        runner.expect_run("watch-list", CmdOutput::failed(1, "unavailable"));
        if !candidate {
            return;
        }
        runner.expect_run("watch-project", CmdOutput::failed(1, "unavailable"));
        runner.expect_run(
            crate::volume::HELPER_ARG,
            CmdOutput::failed(1, "unavailable"),
        );
        runner.expect_run("lsof -nP -iTCP:", CmdOutput::failed(1, ""));
        for url in ["http://127.0.0.1:", "http://[::1]:"] {
            runner.expect_run(
                url,
                CmdOutput {
                    stdout: "\n000".into(),
                    ..CmdOutput::failed(7, "")
                },
            );
        }
    }

    #[test]
    fn path_passes_when_the_first_hit_is_this_installed_binary() {
        let s = Scratch::new("path-pass");
        let exe = s.install(VERSION);
        let link = s.link("bin/qaren", &exe);
        let check = evaluate_path(&[link.clone(), link], Some(&exe), &s.runtime_root());
        assert_eq!(check.status, Status::Pass, "{check:?}");
    }

    #[test]
    fn path_warns_when_a_separate_install_runs_first_but_fails_a_stale_link() {
        let s = Scratch::new("path-side-by-side");
        let release = s.install("2.0.0");
        let dev = s.install("2.0.0-dev.abcdef123456");
        let link = s.link("bin/qaren", &release);
        let check = evaluate_path(&[link], Some(&dev), &s.runtime_root());
        assert_eq!(check.status, Status::Warn, "{check:?}");
        assert!(
            check.detail.contains("(qaren 2.0.0), a separate install"),
            "{}",
            check.detail
        );
        assert!(check.fix.as_deref().unwrap().contains("--link"));

        let other = s.exe("other/runtime/2.0.0/bin/qaren");
        let link = s.link("bin2/qaren", &other);
        let check = evaluate_path(&[link], Some(&dev), &s.runtime_root());
        assert_eq!(check.status, Status::Warn, "{check:?}");
        assert!(check
            .detail
            .contains(&format!("from {}", s.path("other/runtime").display())));

        let older = s.install("1.9.9");
        let link = s.link("bin3/qaren", &older);
        let check = evaluate_path(&[link], Some(&release), &s.runtime_root());
        assert_eq!(check.status, Status::Fail, "{check:?}");
    }

    #[test]
    fn path_fails_naming_both_when_another_qaren_runs_first() {
        let s = Scratch::new("path-fail");
        let exe = s.install(VERSION);
        let stray = s.exe("usr/local/bin/qaren");
        let link = s.link("bin/qaren", &exe);
        let check = evaluate_path(&[stray.clone(), link], Some(&exe), &s.runtime_root());
        assert_eq!(check.status, Status::Fail);
        assert!(
            check.detail.contains(&stray.display().to_string()),
            "{}",
            check.detail
        );
        assert!(
            check.detail.contains(&exe.display().to_string()),
            "{}",
            check.detail
        );
    }

    #[test]
    fn path_warns_listing_every_later_copy() {
        let s = Scratch::new("path-extras");
        let exe = s.install(VERSION);
        let link = s.link("bin/qaren", &exe);
        let one = s.exe("usr/local/bin/qaren");
        let two = s.exe("src/target/release/qaren");
        let check = evaluate_path(
            &[link, one.clone(), two.clone()],
            Some(&exe),
            &s.runtime_root(),
        );
        assert_eq!(check.status, Status::Warn);
        assert!(
            check.detail.starts_with("2 more qaren executables"),
            "{}",
            check.detail
        );
        assert!(check.detail.contains(&one.display().to_string()));
        assert!(check.detail.contains(&two.display().to_string()));
    }

    #[test]
    fn path_warns_when_the_first_hit_is_not_the_installed_build() {
        let s = Scratch::new("path-plain");
        let plain = s.exe("bin/qaren");
        let check = evaluate_path(
            std::slice::from_ref(&plain),
            Some(&plain),
            &s.runtime_root(),
        );
        assert_eq!(check.status, Status::Warn);
        assert!(
            check.detail.contains("not the installed build"),
            "{}",
            check.detail
        );
        // Intent: people without the full plugin have no <plugin>/scripts folder.
        let fix = check.fix.unwrap();
        assert!(fix.contains(ONE_COMMAND_INSTALL), "{fix}");
    }

    #[test]
    fn a_development_binary_started_by_path_beside_the_installed_build_is_not_a_failure() {
        let s = Scratch::new("path-dev");
        let installed = s.install(VERSION);
        let link = s.link("bin/qaren", &installed);
        let dev = s.exe("src/target/release/qaren");
        let root = s.runtime_root();
        assert_eq!(
            evaluate_path(std::slice::from_ref(&link), Some(&dev), &root).status,
            Status::Pass
        );
        assert_eq!(
            installed_build(Some(&dev), &root, Some(&link)).status,
            Status::Warn
        );
    }

    #[test]
    fn installed_build_checks_the_runtime_layout() {
        let s = Scratch::new("installed");
        let exe = s.install(VERSION);
        let root = s.runtime_root();
        assert_eq!(
            installed_build(Some(&exe), &root, Some(&exe)).status,
            Status::Pass
        );
        std::fs::remove_file(s.path(&format!(".qaren/runtime/{VERSION}/runtime/qa/walk.js")))
            .unwrap();
        let check = installed_build(Some(&exe), &root, Some(&exe));
        assert_eq!(check.status, Status::Fail);
        assert!(check.detail.contains("walk.js"), "{}", check.detail);
        // Intent: the reinstall hint works without the full plugin.
        let fix = check.fix.unwrap();
        assert!(fix.contains(ONE_COMMAND_INSTALL), "{fix}");
    }

    #[test]
    fn a_stray_first_on_path_shadows_the_installed_build() {
        let s = Scratch::new("shadow");
        let installed = s.install(VERSION);
        let stray = s.exe("usr/local/bin/qaren");
        let check = installed_build(Some(&stray), &s.runtime_root(), Some(&stray));
        assert_eq!(check.status, Status::Fail);
        assert!(
            check.detail.contains("shadows the installed build"),
            "{}",
            check.detail
        );
        assert!(check.detail.contains(&installed.display().to_string()));
    }

    #[test]
    fn a_development_binary_without_an_install_warns() {
        let s = Scratch::new("devonly");
        let dev = s.exe("src/target/release/qaren");
        let check = installed_build(Some(&dev), &s.runtime_root(), Some(&dev));
        assert_eq!(check.status, Status::Warn);
        assert!(check.detail.contains("development binary"));
    }

    #[test]
    fn runtime_dirs_warns_about_staging_and_other_versions() {
        let s = Scratch::new("runtime-dirs");
        s.install(VERSION);
        s.dir(".qaren/runtime/runners");
        s.file(&format!(".qaren/runtime/.lock-{VERSION}"), "");
        assert_eq!(runtime_dirs(&s.runtime_root()).status, Status::Pass);
        s.dir(&format!(".qaren/runtime/.staging-{VERSION}.abc123"));
        let staging = runtime_dirs(&s.runtime_root());
        assert_eq!(staging.status, Status::Warn);
        assert!(staging.detail.contains("interrupted install"));
        assert!(staging.fix.unwrap().contains("ensure-qaren.sh --install"));
        std::fs::remove_dir(s.path(&format!(".qaren/runtime/.staging-{VERSION}.abc123"))).unwrap();
        s.dir(".qaren/runtime/0.0.1");
        let old = runtime_dirs(&s.runtime_root());
        assert_eq!(old.status, Status::Warn);
        assert!(old.fix.unwrap().contains("rm -r"));
    }

    fn fabricate_leftovers(s: &Scratch) {
        s.file(
            ".claude/plugins/installed_plugins.json",
            r#"{"plugins":{"rn-dev-agent@rn-dev-agent":[]}}"#,
        );
        s.dir(".claude/plugins/cache/rn-dev-agent");
        s.file(
            ".codex/config.toml",
            "[plugins.\"rn-dev-agent@rn-dev-agent\"]\nenabled = true\n",
        );
        s.dir(".codex/plugins/cache/rn-dev-agent");
        s.file(".claude.json", r#"{"mcpServers":{"rn-agent":{"command":"node","args":["rn-dev-agent-core/dist/index.js"]}}}"#);
        s.exe("npm/bin/rn-dev-agent-core");
        s.dir(".rn-dev-agent");
        s.dir("app/.rn-agent/actions");
        s.file("app/.rn-agent/config.json", "{}");
    }

    #[test]
    fn doctor_uses_the_effective_claude_directory_for_every_user_config_read() {
        for mode in ["default", "empty", "custom", "missing", "explicit-default"] {
            let s = Scratch::new(mode);
            let app = s.dir("app");
            let mut runner = MockRunner::new();
            let custom = match mode {
                "custom" | "missing" => Some(s.path("custom config")),
                "explicit-default" => Some(s.path(".claude")),
                _ => None,
            };
            let config = custom.clone().unwrap_or_else(|| s.path(".claude"));
            if mode == "empty" {
                runner
                    .environment
                    .insert("CLAUDE_CONFIG_DIR".into(), String::new());
            } else if let Some(path) = &custom {
                runner
                    .environment
                    .insert("CLAUDE_CONFIG_DIR".into(), path.display().to_string());
            }
            for dir in [s.path(".claude"), config.clone()] {
                if mode == "missing" && dir == config {
                    continue;
                }
                std::fs::create_dir_all(dir.join("plugins/cache/rn-dev-agent")).unwrap();
                std::fs::create_dir_all(dir.join("plugins/marketplaces/rn-dev-agent")).unwrap();
                std::fs::create_dir_all(dir.join("rn-agent")).unwrap();
                std::fs::write(
                    dir.join("plugins/installed_plugins.json"),
                    r#"{"rn-dev-agent@rn-dev-agent":true}"#,
                )
                .unwrap();
                std::fs::write(
                    dir.join("plugins/known_marketplaces.json"),
                    r#"{"rn-dev-agent":{}}"#,
                )
                .unwrap();
                std::fs::write(
                    dir.join("settings.json"),
                    r#"{"rn-dev-agent@rn-dev-agent":true}"#,
                )
                .unwrap();
            }
            let mcp = r#"{"mcpServers":{"rn-agent":{"command":"cdp-supervisor"}}}"#;
            s.file(".claude.json", mcp);
            if custom.is_some() && mode != "missing" {
                std::fs::write(config.join(".claude.json"), mcp).unwrap();
            }
            let before = s.tree();
            script_toolchain(&mut runner, Some("v24.1.0\n"), RUNTIMES);
            let report = run_doctor(&mut runner, &s, &app, None);
            let legacy = row(&report, "1x-home-dirs");
            assert_eq!(legacy.status, Status::Warn, "{mode} {legacy:?}");
            assert!(
                legacy
                    .detail
                    .contains(&s.path(".claude/rn-agent").display().to_string()),
                "{mode} {legacy:?}"
            );
            if let Some(path) = custom.as_ref().filter(|path| **path != s.path(".claude")) {
                assert!(
                    !legacy.detail.contains(&path.display().to_string()),
                    "{mode} {legacy:?}"
                );
            }
            for id in ["1x-claude-plugin", "1x-mcp"] {
                let check = row(&report, id);
                assert_eq!(
                    check.status,
                    if mode == "missing" {
                        Status::Pass
                    } else {
                        Status::Warn
                    },
                    "{mode} {check:?}"
                );
                if mode != "missing" {
                    let expected = if id == "1x-mcp" {
                        custom.as_deref().unwrap_or(&s.0).join(".claude.json")
                    } else {
                        config.clone()
                    };
                    assert!(
                        check.detail.contains(&expected.display().to_string()),
                        "{mode} {check:?}"
                    );
                }
                if mode == "custom" {
                    assert!(
                        !check
                            .detail
                            .contains(&s.path(".claude").display().to_string()),
                        "{check:?}"
                    );
                    assert!(
                        !check
                            .fix
                            .as_deref()
                            .unwrap_or("")
                            .contains(&s.path(".claude").display().to_string()),
                        "{check:?}"
                    );
                }
            }
            let plugins = row(&report, "1x-claude-plugin");
            if mode != "missing" {
                for rel in [
                    "plugins/installed_plugins.json",
                    "plugins/known_marketplaces.json",
                    "plugins/cache/rn-dev-agent",
                    "plugins/marketplaces/rn-dev-agent",
                    "settings.json",
                ] {
                    assert!(
                        plugins
                            .detail
                            .contains(&config.join(rel).display().to_string()),
                        "{mode} {plugins:?}"
                    );
                }
            }
            assert_eq!(
                s.tree(),
                before,
                "doctor must not create even a missing config directory"
            );
            assert_eq!(runner.remaining(), 0);
        }
    }

    #[test]
    fn every_leftover_kind_warns_with_its_removal_command() {
        let s = Scratch::new("leftovers");
        fabricate_leftovers(&s);
        let env = vec!["RN_DEV_AGENT_SESSION_ID".to_string(), "HOME".to_string()];
        let rows = leftover_rows(
            &s.0,
            &s.path(".codex"),
            None,
            None,
            &s.path("app"),
            &[s.path("npm/bin")],
            &env,
        );
        let expected = [
            (
                "1x-claude-plugin",
                "claude plugin uninstall rn-dev-agent@rn-dev-agent",
            ),
            (
                "1x-codex-plugin",
                "codex plugin remove rn-dev-agent@rn-dev-agent",
            ),
            ("1x-mcp", "claude mcp remove rn-agent"),
            ("1x-binaries", "npm rm -g rn-dev-agent-core"),
            ("1x-home-dirs", "actions.db if those flows matter"),
            ("1x-project", "unless you maintain this repository"),
            ("1x-env", "unset RN_DEV_AGENT_SESSION_ID"),
        ];
        assert_eq!(rows.len(), expected.len());
        for (row, (id, command)) in rows.iter().zip(expected) {
            assert_eq!((row.id, row.status), (id, Status::Warn), "{row:?}");
            assert!(row.fix.as_deref().unwrap().contains(command), "{row:?}");
        }
    }

    #[test]
    fn a_core_switch_left_in_the_shell_warns_and_a_documented_setting_does_not() {
        for name in [
            "RN_ANDROID_RUNNER",
            "RN_AUTO_RELAUNCH_ON_DETACH",
            "RN_CDP_DISCOVERY_PORTS",
            "RN_FAST_RUNNER_TEST_FAULT",
            "RN_IOS_FOREIGN_GUARD",
            "RN_QUIESCENCE_BYPASS",
            "RN_SELF_HEAL",
        ] {
            let row = environment(&[name.to_string()]);
            assert_eq!(row.status, Status::Warn, "{row:?}");
            assert!(
                row.fix.as_deref().unwrap().contains(&format!("unset {name} ")),
                "{row:?}"
            );
        }
        for name in [
            "RN_RUNNER_BUILD",
            "RN_KEYBOARD_GUARD",
            "RN_SETTLE",
            "RN_FAST_RUNNER_READY_TIMEOUT_MS",
        ] {
            let row = environment(&[name.to_string()]);
            assert_eq!(row.status, Status::Pass, "{row:?}");
        }
    }

    #[test]
    fn an_empty_home_has_no_leftovers() {
        let s = Scratch::new("clean-home");
        let rows = leftover_rows(
            &s.0,
            &s.path(".codex"),
            None,
            None,
            &s.0,
            &[],
            &["HOME".to_string()],
        );
        assert!(
            rows.iter().all(|row| row.status == Status::Pass),
            "{rows:?}"
        );
    }

    #[test]
    fn project_leftover_advice_never_deletes_tracked_files() {
        let s = Scratch::new("project-advice");
        s.dir(".rn-agent/actions");
        s.file(".rn-agent/dev-bridge.ts", "");
        s.file("AGENTS.md", "<!-- rn-dev-agent:codex-template-start -->\n");
        let check = project(&s.0);
        assert_eq!(check.status, Status::Warn);
        let fix = check.fix.unwrap();
        assert!(!fix.contains("git rm") && !fix.contains("rm -r"), "{fix}");
        assert!(fix.starts_with("QaReN ignores these 1.x files"), "{fix}");
        assert!(fix.contains("archive .rn-agent/actions/"), "{fix}");
        assert!(fix.contains("block from AGENTS.md"), "{fix}");
    }

    #[test]
    fn expo_mode_names_overrides_without_printing_environment_values() {
        let mut runner = MockRunner::new();
        assert_eq!(expo_mode(&runner).status, Status::Pass);
        runner.environment.insert("EXPO_OFFLINE".into(), "0".into());
        let row = expo_mode(&runner);
        assert_eq!(row.status, Status::Warn);
        assert!(row.fix.unwrap().contains("unset EXPO_OFFLINE"));
    }

    #[test]
    fn pnpm_awaiting_its_first_run_download_says_how_to_finish_it() {
        for refusal in [
            "Network access is disabled by the environment, so the pnpm binary cannot be downloaded.",
            "Internal Error: Network access disabled by the environment; can't reach https://registry.npmjs.org/pnpm",
        ] {
            let mut runner = MockRunner::new();
            runner.expect_run("pnpm --version", CmdOutput::failed(1, refusal));
            let check = tool(&mut runner, "pnpm", "pnpm", Status::Fail, "unused");
            assert_eq!(check.status, Status::Fail);
            assert!(check.detail.contains("has not downloaded"), "{check:?}");
            assert!(
                check.fix.unwrap().contains("(cd / && pnpm --version)"),
                "the fix finishes the download doctor's offline probe needs"
            );
        }
    }

    // A missing terminal must never read as a missing pnpm.
    #[test]
    fn a_host_without_a_free_terminal_still_reads_the_pnpm_version() {
        let mut runner = MockRunner::new();
        runner.no_terminal = Some("No space left on device".into());
        runner.expect_run("pnpm --version", CmdOutput::success("11.27.1\n"));
        let check = tool(&mut runner, "pnpm", "pnpm", Status::Fail, "unused");
        assert_eq!(check.status, Status::Pass, "{check:?}");
        assert_eq!(check.detail, "pnpm 11.27.1");
    }

    // Intent: doctor never passes an app a check refuses, and a check refuses an npm app on such a computer.
    #[test]
    fn a_host_without_a_free_terminal_warns_in_the_npm_row_beside_its_version() {
        let s = Scratch::new("npm-terminal");
        let mut runner = MockRunner::new();
        runner.no_terminal = Some("cannot give the command a private terminal (No space left on device (os error 28)); pnpm is not the cause: end unused terminal sessions or other runs on this computer, then re-run".into());
        runner.expect_run(
            "npm config get dry-run package-lock-only",
            CmdOutput::success("dry-run=false\npackage-lock-only=false\n"),
        );
        runner.expect_run("npm --version", CmdOutput::success("11.6.0\n"));
        let check = manager_check(
            &mut runner,
            &Ok(crate::package_manager::Manager::Npm),
            &s.0,
            &[],
        );
        assert_eq!(check.status, Status::Warn, "{check:?}");
        assert!(check.detail.starts_with("npm 11.6.0; PRIVATE_TERMINAL_UNAVAILABLE: "), "{check:?}");
        assert!(check.detail.contains("No space left on device"), "{check:?}");
        assert!(check.fix.as_deref().unwrap().contains("end unused terminal sessions"), "{check:?}");
        assert!(!format!("{check:?}").contains("pnpm"), "{check:?}");
    }

    #[test]
    fn the_suggested_pnpm_fix_ends_by_running_the_probe_once_online() {
        let s = Scratch::new("pnpm-fix");
        let mut runner = MockRunner::new();
        runner.expect_run("xcodebuild -version", CmdOutput::success("Xcode 26.0\n"));
        if cfg!(target_os = "macos") {
            runner.expect_run(
                "xcrun swift --version",
                CmdOutput::success("Apple Swift version 6.4 (swiftlang-test clang-test)\n"),
            );
        }
        runner.expect_run("simctl list runtimes --json", CmdOutput::success(RUNTIMES));
        runner.expect_run("node --version", CmdOutput::success("v24.1.0\n"));
        runner.expect_run("pnpm --version", CmdOutput::failed(1, "boom"));
        runner.expect_run("corepack --version", CmdOutput::success("0.34.0\n"));
        runner.expect_run("pod --version", CmdOutput::success("1.16.2\n"));
        runner.expect_run("df -Pk", df(500_000_000));
        let report = run_doctor(&mut runner, &s, &s.0, None);
        assert!(row(&report, "pnpm")
            .fix
            .as_deref()
            .unwrap()
            .ends_with("&& (cd / && pnpm --version)`"));
    }

    #[test]
    fn the_simulator_log_policy_row_follows_the_runtimes_and_names_no_simulator() {
        let s = Scratch::new("simulator-log");
        let mut runner = MockRunner::new();
        script_toolchain(&mut runner, Some("v24.1.0\n"), RUNTIMES);
        let report = run_doctor(&mut runner, &s, &s.0, None);
        let policy = row(&report, "ios-simulator-log");
        assert_eq!(policy.status, Status::Pass);
        assert_eq!(
            policy.detail,
            "policy: a pooled simulator's system log store (var/db/diagnostics under its data directory) is removed after each run's shutdown and again before reuse; the receipt's simulator_log leg says what happened; a --new simulator is deleted; a simulator QaReN did not create keeps its log unless the run was started with --shutdown-device-on-exit, which removes it after the shutdown"
        );
        assert!(policy.fix.is_none());
        let ids: Vec<&str> = report.checks.iter().map(|c| c.id).collect();
        let at = ids.iter().position(|id| *id == "ios-simulator-log").unwrap();
        assert_eq!(ids[at - 1], "ios-runtime", "{ids:?}");
    }

    #[test]
    fn the_raw_logs_policy_row_follows_the_simulator_log_row() {
        let s = Scratch::new("raw-logs");
        let mut runner = MockRunner::new();
        script_toolchain(&mut runner, Some("v24.1.0\n"), RUNTIMES);
        let report = run_doctor(&mut runner, &s, &s.0, None);
        let policy = row(&report, "raw-logs");
        assert_eq!(policy.status, Status::Pass);
        assert_eq!(
            policy.detail,
            "policy: process logs in a run's logs folder may contain private app or tool output, such as the app's own console lines in the Metro log; keep run folders on this machine"
        );
        assert!(policy.fix.is_none());
        let ids: Vec<&str> = report.checks.iter().map(|c| c.id).collect();
        let at = ids.iter().position(|id| *id == "raw-logs").unwrap();
        assert_eq!(ids[at - 1], "ios-simulator-log", "{ids:?}");
    }

    #[test]
    fn disk_warns_below_a_clean_ios_build_and_names_the_tight_volume() {
        let s = Scratch::new("disk");
        let home = s.dir("home");
        let mut runner = MockRunner::new();
        runner.expect_run(
            "df -Pk",
            CmdOutput::success(
                "Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/a 1 1 50000000 1% /\n/dev/b 1 1 4194304 99% /home\n",
            ),
        );
        let check = disk(&mut runner, &s.0, &home);
        assert_eq!(check.status, Status::Warn, "{check:?}");
        assert!(check.detail.starts_with("4.0 GiB free"), "{check:?}");
        assert!(check.detail.contains(&home.display().to_string()));
        assert!(check.detail.contains("about 10 GiB"), "{check:?}");
        assert!(check.fix.unwrap().contains("DerivedData"));

        let mut runner = MockRunner::new();
        runner.expect_run("df -Pk", df(20 * 1024 * 1024));
        assert_eq!(disk(&mut runner, &s.0, &home).status, Status::Pass);

        let mut runner = MockRunner::new();
        runner.expect_run("df -Pk", CmdOutput::failed(1, "df: nope"));
        assert_eq!(disk(&mut runner, &s.0, &home).status, Status::Skip);
    }

    #[test]
    fn project_leftovers_need_the_template_sentinel_not_a_mention() {
        let s = Scratch::new("project");
        s.file("CLAUDE.md", "We used to use rn-dev-agent here.\n");
        assert_eq!(project(&s.0).status, Status::Pass);
        let claude = s.file(
            "CLAUDE.md",
            "x\n<!-- rn-dev-agent:template-start -->\nold\n",
        );
        s.file(".rn-agent/config.json", "{}");
        let check = project(&s.0);
        assert_eq!(check.status, Status::Warn);
        assert!(check.detail.contains("config.json"), "{}", check.detail);
        assert!(
            check.detail.contains(&claude.display().to_string()),
            "{}",
            check.detail
        );
    }

    #[test]
    fn names_from_an_app_repository_cannot_forge_rows() {
        let s = Scratch::new("forge");
        s.file(
            ".mcp.json",
            r#"{"mcpServers":{"x\nPASS 1x-mcp: none found\u001b[2K":{"command":"cdp-supervisor"}}}"#,
        );
        let mut runner = MockRunner::new();
        script_toolchain(&mut runner, Some("v24.1.0\n"), RUNTIMES);
        let text = run_doctor(&mut runner, &s, &s.0, None).render();
        assert!(!text.contains("\nPASS 1x-mcp"), "{text}");
        assert!(!text.contains('\u{1b}'));
        assert!(text.contains("x\\nPASS 1x-mcp"), "{text}");
    }

    #[test]
    fn node_rows_name_their_source_but_never_print_a_node_path() {
        let s = Scratch::new("node-source");
        let configured = s.exe("distinct-configured-node-7f3a/node");
        s.file(
            ".qaren/config.yaml",
            &format!(
                "appId: com.example\ndevClientScheme: exp+example\nnodePath: {}\n",
                configured.display()
            ),
        );
        let env_node = "/opt/distinct-qaren-node-env-9c1e/bin/node";
        for (env, version) in [
            (Some(env_node), "v22.0.0\n"),
            (Some(env_node), "v24.1.0\n"),
            (None, "v24.1.0\n"),
        ] {
            let mut runner = MockRunner::new();
            if let Some(env) = env {
                runner.environment.insert("QAREN_NODE".into(), env.into());
            }
            runner.expect_run("xcodebuild -version", CmdOutput::success("Xcode 26.0\n"));
            if cfg!(target_os = "macos") {
                runner.expect_run(
                    "xcrun swift --version",
                    CmdOutput::success("Apple Swift version 6.4 (swiftlang-test clang-test)\n"),
                );
            }
            runner.expect_run("simctl list runtimes --json", CmdOutput::success(RUNTIMES));
            let node = env.map_or("node --version", |_| "distinct-qaren-node-env-9c1e");
            runner.expect_run(node, CmdOutput::success(version));
            runner.expect_run("pnpm --version", CmdOutput::success("10.0.0\n"));
            runner.expect_run("corepack --version", CmdOutput::success("0.34.0\n"));
            runner.expect_run("pod --version", CmdOutput::success("1.16.2\n"));
            runner.expect_run("df -Pk", df(500_000_000));
            let report = run_doctor(&mut runner, &s, &s.0, None);
            let node = row(&report, "node");
            assert!(
                node.detail.contains(if env.is_some() {
                    "QAREN_NODE"
                } else {
                    "node on PATH"
                }),
                "{node:?}"
            );
            for out in [report.render(), report.to_json()] {
                assert!(!out.contains("distinct-qaren-node-env-9c1e"), "{out}");
                assert!(!out.contains("distinct-configured-node-7f3a"), "{out}");
            }
        }
    }

    #[test]
    fn rendered_mcp_fix_preserves_control_character_arguments() {
        let s = Scratch::new("control-quoting");
        for name in ["x\n\x1b[31m", "it's \\ $(exit 9); café\t\r\n\n"] {
            s.file(
                ".mcp.json",
                &serde_json::json!({"mcpServers": {name: {"command": "cdp-supervisor"}}})
                    .to_string(),
            );
            let report = Report {
                identity: Identity {
                    exe: None,
                    version: VERSION,
                    build: None,
                    runtime: s.0.clone(),
                    qaren_home: s.0.join(".qaren"),
                },
                checks: vec![mcp_servers(
                    &s.0,
                    &s.path(".codex"),
                    &s.0,
                    &s.path(".claude.json"),
                )],
            };
            let text = report.render();
            let fix = text
                .lines()
                .find_map(|line| line.strip_prefix("     fix: "))
                .unwrap();
            assert!(!fix.chars().any(char::is_control), "{fix:?}");
            let json: serde_json::Value = serde_json::from_str(&report.to_json()).unwrap();
            for command in [fix, json["checks"][0]["fix"].as_str().unwrap()] {
                let mut shells = vec!["bash"];
                if cfg!(target_os = "macos") {
                    shells.extend(["/bin/sh", "zsh"]);
                }
                for shell in shells {
                    let output = std::process::Command::new(shell)
                        .args([
                            "-c",
                            &format!("claude() {{ printf '%s\\0' \"$@\"; }}; {command}"),
                        ])
                        .output()
                        .unwrap();
                    assert!(output.status.success(), "{shell}: {output:?}");
                    assert_eq!(
                        output.stdout,
                        format!("mcp\0remove\0{name}\0").as_bytes(),
                        "{shell}: {command}"
                    );
                }
            }
        }
    }

    #[test]
    fn fix_commands_quote_names_and_paths_as_single_shell_words() {
        let s = Scratch::new("quoting");
        s.file(
            ".mcp.json",
            r#"{"mcpServers":{"x; rm -rf ~":{"command":"cdp-supervisor"}}}"#,
        );
        let support = s.dir("Library/Application Support/rn-dev-agent");
        let mcp = mcp_servers(&s.0, &s.path(".codex"), &s.0, &s.path(".claude.json"));
        assert!(
            mcp.fix
                .as_deref()
                .unwrap()
                .contains("claude mcp remove 'x; rm -rf ~'"),
            "{mcp:?}"
        );
        let dirs = home_dirs(&s.0, None);
        assert!(
            dirs.fix
                .as_deref()
                .unwrap()
                .contains(&format!("rm -r '{}'", support.display())),
            "{dirs:?}"
        );
        assert_eq!(sh("it's"), "'it'\\''s'");
        assert_eq!(sh("/plain/path-1.0"), "/plain/path-1.0");
    }

    #[test]
    fn toml_header_comments_are_never_reported() {
        let text = "[mcp_servers.rn] # TOKEN=private-value\ncommand = \"cdp-supervisor\"\n";
        assert_eq!(
            toml_mcp_headers(text),
            vec![McpHeader::Named("[mcp_servers.rn]".to_string())]
        );
    }

    #[test]
    fn toml_headers_keep_brackets_inside_quoted_keys() {
        let text = "[mcp_servers.\"rn]agent\"] # note\ncommand = \"cdp-supervisor\"\n\
            [mcp_servers.'lit]x'.env]\ncommand = \"cdp-supervisor\"\n\
            [mcp_servers.plain]\ncommand = \"cdp-supervisor\"\n";
        assert_eq!(
            toml_mcp_headers(text),
            [
                "[mcp_servers.\"rn]agent\"]",
                "[mcp_servers.'lit]x'.env]",
                "[mcp_servers.plain]"
            ]
            .map(|header| McpHeader::Named(header.to_string()))
        );
    }

    #[test]
    fn unclosed_toml_headers_warn_by_line_without_echoing_them() {
        let s = Scratch::new("unclosed-toml");
        let config = s.file(
            ".codex/config.toml",
            "[mcp_servers.plain]\ncommand = \"cdp-supervisor\"\n\
            [mcp_servers.\"rn] # TOKEN=private-value\ncommand = \"cdp-supervisor\"\n\
            [mcp_servers.other\ncommand = \"other\"\n\
            [mcp_servers.rn-dev-agent-core # TOKEN=private-value\n",
        );
        let mcp = mcp_servers(&s.0, &s.path(".codex"), &s.0, &s.path(".claude.json"));
        assert_eq!(mcp.status, Status::Warn, "{mcp:?}");
        let fix = mcp.fix.clone().unwrap();
        let shown = format!("{} {fix}", mcp.detail);
        assert!(
            !shown.contains("TOKEN") && !shown.contains("\"rn"),
            "{mcp:?}"
        );
        assert!(shown.contains("[mcp_servers.plain]"), "{mcp:?}");
        for line in [3, 7] {
            assert!(
                mcp.detail.contains(&format!(
                    "malformed MCP entry referencing the 1.x server at line {line} of {}",
                    config.display()
                )),
                "{mcp:?}"
            );
            assert!(fix.contains(&format!("entry at line {line}")), "{mcp:?}");
        }
        assert!(!mcp.detail.contains("line 5"), "{mcp:?}");
    }

    #[test]
    fn a_missing_effective_runtime_fails_even_beside_a_healthy_install() {
        let s = Scratch::new("effective-runtime");
        let exe = s.install(VERSION);
        let root = s.runtime_root();
        let healthy = installed_build(Some(&exe), &root, Some(&exe));
        assert_eq!(healthy.status, Status::Pass);
        let installed_runtime = exe.parent().unwrap().parent().unwrap().join("runtime");
        assert_eq!(
            effective_runtime(healthy.clone(), &installed_runtime).status,
            Status::Pass
        );
        let missing = effective_runtime(healthy, &s.path("elsewhere/runtime"));
        assert_eq!(missing.status, Status::Fail);
        assert!(missing.fix.unwrap().contains("QAREN_RUNTIME"));
    }

    #[test]
    fn mcp_reports_only_toml_section_headers() {
        let text = "[mcp_servers.rn]\ncommand = \"node\"\nargs = [\"/x/rn-dev-agent-core/dist/index.js\"]\nenv = { TOKEN = \"sk-fixture-secret\" }\n[mcp_servers.other]\ncommand = \"other\"\n";
        assert_eq!(
            toml_mcp_headers(text),
            vec![McpHeader::Named("[mcp_servers.rn]".to_string())]
        );
    }

    #[test]
    fn doctor_prints_key_names_and_paths_but_never_values_and_changes_nothing() {
        let s = Scratch::new("privacy");
        let exe = s.install(VERSION);
        let bin = s.dir("bin");
        s.link("bin/qaren", &exe);
        let settings = s.file(
            ".claude/settings.json",
            r#"{"env":{"ANTHROPIC_API_KEY":"sk-fixture-secret"},"enabledPlugins":{"rn-dev-agent@rn-dev-agent":true}}"#,
        );
        s.file(
            ".claude.json",
            r#"{"projects":{"/app":{"mcpServers":{"rn":{"command":"cdp-supervisor","env":{"KEY":"sk-fixture-secret"}}}}}}"#,
        );
        let before = s.tree();
        let mut runner = MockRunner::new();
        runner
            .environment
            .insert("PATH".into(), bin.display().to_string());
        runner
            .environment
            .insert("RN_DEV_AGENT_SESSION_ID".into(), "fixture-value".into());
        script_toolchain(&mut runner, Some("v24.1.0\n"), RUNTIMES);
        let report = run_doctor(&mut runner, &s, &s.0, Some(exe));
        let text = report.render();
        let json = report.to_json();
        for out in [&text, &json] {
            assert!(out.contains(&settings.display().to_string()), "{out}");
            assert!(out.contains("rn-dev-agent@rn-dev-agent"));
            assert!(out.contains("RN_DEV_AGENT_SESSION_ID"));
            assert!(out.contains("server rn in"));
            assert!(!out.contains("sk-fixture-secret"), "{out}");
            assert!(!out.contains("fixture-value"), "{out}");
        }
        assert_eq!(runner.remaining(), 0);
        assert!(runner.spawned_logs.is_empty());
        assert!(runner.calls.iter().all(|call| call.label == "doctor-host"
            || call.label == "host-sample"
            || call.label == "expo-module-resolve"
            || call.label == "candidate-volume-sample"
            || call.program == "df"
            || call.args.iter().any(|arg| arg == "--version"
                || arg == "-version"
                || arg == "list"
                || arg == "rev-parse"
                || arg == "watch-list"
                || arg == "watch-project")));
        assert_eq!(s.tree(), before);
        assert_eq!(
            report.exit_code(),
            u8::from(cfg!(target_os = "macos")),
            "{text}"
        );
        if cfg!(target_os = "macos") {
            let service = row(&report, "simulator-service");
            assert_eq!(service.status, Status::Fail);
            assert!(service.detail.contains("unavailable"));
            assert_eq!(service.fix.as_deref(), Some(host::SIMCTL_FIX));
        }
        assert!(text.starts_with(&format!("qaren {VERSION} at ")));
        assert!(text.contains("(build abababab)"));
        let parsed: serde_json::Value = serde_json::from_str(&json).unwrap();
        assert_eq!(
            parsed["verdict"],
            if cfg!(target_os = "macos") {
                "fail"
            } else {
                "pass"
            }
        );
        // Linux adds the kvm, java and lsof rows.
        let rows = if cfg!(target_os = "linux") { 42 } else { 39 };
        assert_eq!(parsed["checks"].as_array().unwrap().len(), rows);
    }

    #[test]
    fn a_qaren_home_holds_the_installed_build_and_is_named() {
        let s = Scratch::new("qaren-home");
        s.install(VERSION);
        let side = s.0.join("side-home");
        std::fs::rename(s.path(".qaren"), &side).unwrap();
        let exe = side.join("runtime").join(VERSION).join("bin/qaren");
        let mut runner = MockRunner::new();
        script_toolchain(&mut runner, Some("v24.1.0\n"), RUNTIMES);
        runner.expect_run(
            "--git-common-dir",
            CmdOutput::failed(128, "not a git checkout"),
        );
        script_host(&mut runner, false);
        let runtime = side.join("runtime").join(VERSION).join("runtime");
        let report = doctor(&mut runner, &s.0, &side, &s.0, Some(exe), runtime, None);
        let installed = row(&report, "installed-build");
        assert_eq!(installed.status, Status::Pass, "{installed:?}");
        assert!(report
            .render()
            .contains(&format!("QAREN_HOME {}", side.display())));
        let json: serde_json::Value = serde_json::from_str(&report.to_json()).unwrap();
        assert_eq!(
            json["identity"]["qaren_home"],
            side.display().to_string().as_str()
        );
    }

    #[test]
    fn a_checkout_is_current_only_for_its_own_dev_build() {
        let s = Scratch::new("checkout-dev");
        s.file(INSTALLER, "");
        s.file(PLUGIN_MANIFEST, r#"{"version":"2.0.0"}"#);
        let mut runner = MockRunner::new();
        runner.expect_run("qaren.sourceInstall", CmdOutput::success("true\n"));
        runner.expect_run(
            "rev-parse --short=12 HEAD",
            CmdOutput::success("abcdef123456\n"),
        );
        let check = source_checkout(&mut runner, &s.0);
        assert_eq!(check.status, Status::Warn, "{check:?}");
        // Both reads stay in this folder's clone, whatever the environment points Git at.
        assert_eq!(runner.calls.len(), 2, "{:?}", runner.calls);
        for call in &runner.calls {
            for key in ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR"] {
                assert!(
                    call.unset.iter().any(|unset| unset == key),
                    "{key}: {call:?}"
                );
            }
        }
        assert!(
            check.detail.contains(&format!(
                "is version 2.0.0-dev.abcdef123456; this binary is {VERSION}"
            )),
            "{}",
            check.detail
        );
    }

    // Intent: doctor uses update's rule, so its source-checkout row asks for the mark first.
    #[test]
    fn an_unmarked_folder_is_skipped_before_its_commit_is_read() {
        let folder = crate::test_tmp::TestDir::new("qaren-doctor-unmarked");
        for (path, content) in [(INSTALLER, ""), (PLUGIN_MANIFEST, r#"{"version":"2.0.0"}"#)] {
            let path = folder.join(path);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, content).unwrap();
        }
        let mut runner = MockRunner::new();
        runner.expect_run("qaren.sourceInstall", CmdOutput::failed(1, ""));
        let check = source_checkout(&mut runner, &folder);
        assert_eq!(check.status, Status::Skip, "{check:?}");
        assert_eq!(
            check.detail,
            "this folder is not marked as a QaReN source install"
        );
        assert!(
            !runner
                .calls
                .iter()
                .any(|call| call.args.iter().any(|arg| arg == "rev-parse")),
            "{:?}",
            runner.calls
        );
    }

    #[test]
    fn node_below_24_fails_with_the_preflight_wording() {
        let s = Scratch::new("node22");
        let mut runner = MockRunner::new();
        script_toolchain(&mut runner, Some("v22.4.0\n"), RUNTIMES);
        let report = run_doctor(&mut runner, &s, &s.0, None);
        let node = row(&report, "node");
        assert_eq!(node.status, Status::Fail);
        assert!(
            node.detail.contains("qaren needs node >= 24"),
            "{}",
            node.detail
        );
        assert_eq!(
            node.fix.as_deref(),
            Some("put Node 24 or newer on PATH; if PATH must keep an older Node, set QAREN_NODE to the path of Node 24; nodePath in the config is not used")
        );
        assert_eq!(report.exit_code(), 1);
        assert_eq!(row(&report, "config").status, Status::Skip);
        assert_eq!(row(&report, "android-sdk").status, Status::Skip);
        assert_eq!(row(&report, "source-checkout").status, Status::Skip);
    }

    #[test]
    fn unreadable_runtime_inventory_warns_without_claiming_no_runtime_is_installed() {
        let mut runner = MockRunner::new();
        runner.expect_run(
            "simctl list runtimes --json",
            CmdOutput {
                timed_out: true,
                ..Default::default()
            },
        );
        let row = ios_runtimes(&mut runner, None);
        assert_eq!(row.status, Status::Warn);
        assert!(row.detail.contains("availability is unknown"));
        assert!(row.fix.unwrap().contains("simulator-service"));
    }

    #[test]
    fn a_failing_runtime_inventory_fails_with_simctl_error_and_the_xcode_fix() {
        let mut runner = MockRunner::new();
        runner.expect_run(
            "simctl list runtimes --json",
            CmdOutput::failed(1, "CoreSimulator is out of date"),
        );
        let row = ios_runtimes(&mut runner, None);
        assert_eq!(row.status, Status::Fail);
        assert!(row.detail.contains("CoreSimulator is out of date"));
        assert!(row.fix.unwrap().contains("xcodebuild -runFirstLaunch"));
    }

    #[test]
    fn no_available_ios_runtime_fails() {
        let s = Scratch::new("noruntime");
        let mut runner = MockRunner::new();
        script_toolchain(
            &mut runner,
            Some("v24.1.0\n"),
            r#"{"runtimes":[{"name":"iOS 26.0","identifier":"i","platform":"iOS","isAvailable":false}]}"#,
        );
        let report = run_doctor(&mut runner, &s, &s.0, None);
        assert_eq!(row(&report, "ios-runtime").status, Status::Fail);
    }

    #[test]
    fn a_configured_runtime_matches_by_name_or_identifier() {
        let s = Scratch::new("runtime-config");
        s.file(
            ".qaren/config.yaml",
            "appId: com.example\ndevClientScheme: exp+example\nios:\n  runtime: iOS 18.0\n",
        );
        let mut runner = MockRunner::new();
        script_toolchain(&mut runner, Some("v24.1.0\n"), RUNTIMES);
        let report = run_doctor(&mut runner, &s, &s.0, None);
        let check = row(&report, "ios-runtime");
        assert_eq!(check.status, Status::Fail);
        assert!(check
            .fix
            .as_deref()
            .unwrap()
            .contains("against `xcrun simctl list`"));
        assert_eq!(row(&report, "config").status, Status::Pass);

        s.file(".qaren/config.yaml", "appId: com.example\ndevClientScheme: exp+example\nios:\n  runtime: com.apple.CoreSimulator.SimRuntime.iOS-26-0\n");
        let mut runner = MockRunner::new();
        script_toolchain(&mut runner, Some("v24.1.0\n"), RUNTIMES);
        assert_eq!(
            row(&run_doctor(&mut runner, &s, &s.0, None), "ios-runtime").status,
            Status::Pass
        );
    }

    #[test]
    fn android_sdk_check_does_not_run_adb() {
        let s = Scratch::new("android-read-only");
        s.file(
            ".qaren/config.yaml",
            "appId: com.example\ndevClientScheme: exp+example\nandroid:\n  avd: Pixel\n",
        );
        s.exe("sdk/platform-tools/adb");
        let emulator = s.exe("sdk/emulator/emulator");
        let before = s.tree();
        let mut runner = MockRunner::new();
        runner
            .environment
            .insert("ANDROID_HOME".into(), s.path("sdk").display().to_string());
        script_toolchain(&mut runner, Some("v24.1.0\n"), RUNTIMES);
        runner.expect_run(
            &android::list_avds_spec(&emulator).rendered(),
            CmdOutput::success("Pixel\n"),
        );
        let report = run_doctor(&mut runner, &s, &s.0, None);
        assert_eq!(row(&report, "android-sdk").status, Status::Pass);
        assert_eq!(row(&report, "android-avd").status, Status::Pass);
        assert_eq!(s.tree(), before);
        assert!(!runner.calls.iter().any(|call| call.label == "adb-version"));

        std::fs::set_permissions(
            s.path("sdk/platform-tools/adb"),
            std::fs::Permissions::from_mode(0o644),
        )
        .unwrap();
        let mut runner = MockRunner::new();
        let config = AndroidConfig {
            avd: Some("Pixel".into()),
            ..Default::default()
        };
        let checks = android_checks(&mut runner, Some(&config), s.path("sdk").to_str());
        assert_eq!(checks[0].status, Status::Fail);
        assert_eq!(checks[1].status, Status::Skip);
        assert_eq!(checks[2].status, Status::Skip);
        assert!(runner.calls.is_empty());
    }

    // (port, host:devices reply or None when only host:version answers) per scripted adb server.
    fn adb_host(env: &[(&str, &str)], servers: &[(u16, Option<&str>)]) -> MockRunner {
        let mut runner = MockRunner::new();
        for (name, value) in env {
            runner
                .environment
                .insert(name.to_string(), value.to_string());
        }
        for (port, listed) in servers {
            runner.adb_servers.push((*port, 41));
            if let Some(listed) = listed {
                runner.adb_devices.push((*port, listed.to_string()));
            }
        }
        runner
    }

    fn android_devices_with(env: &[(&str, &str)], servers: &[(u16, Option<&str>)]) -> Check {
        static NEXT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let s = Scratch::new(&format!(
            "android-devices-{}",
            NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        ));
        s.exe("sdk/platform-tools/adb");
        s.exe("sdk/emulator/emulator");
        let mut runner = adb_host(env, servers);
        let [sdk, _, devices] = android_checks(
            &mut runner,
            Some(&AndroidConfig::default()),
            s.path("sdk").to_str(),
        );
        assert_eq!(sdk.status, Status::Pass);
        // Device states come from the server's own protocol: no adb client, no server start.
        assert!(runner.calls.is_empty(), "{:?}", runner.calls);
        devices
    }

    const USB_PERMISSION_FIX: &str = if cfg!(target_os = "linux") {
        "give this account USB access: add it to the plugdev group (`sudo usermod -aG plugdev $LOGNAME`, then log out and in) and install the Android udev rules (Ubuntu: `apt-get install android-sdk-platform-tools-common`), replug the phone, restart this account's adb server, then re-run"
    } else {
        "replug the phone and check the cable, then re-run"
    };
    const USB_AUTHORIZATION_FIX: &str = "unlock the phone and accept 'Allow USB debugging' (tick 'Always allow from this computer'); if no prompt shows, replug the cable; then re-run";

    #[test]
    fn android_devices_reports_each_unusable_device_and_never_runs_adb() {
        let ready = android_devices_with(
            &[],
            &[(5037, Some("emulator-5554\tdevice\n0A1B2C3D\tdevice\n"))],
        );
        assert_eq!(ready.status, Status::Pass);
        assert!(
            ready.detail.contains("1 physical device(s) ready"),
            "{}",
            ready.detail
        );
        for listed in ["", "emulator-5554\tdevice\nemulator-5556\toffline\n"] {
            let none = android_devices_with(&[], &[(5037, Some(listed))]);
            assert_eq!(none.status, Status::Pass);
            assert_eq!(none.detail, "no physical device attached");
        }
        for (listed, cause, fix) in [
            ("0A1B2C3D\tunauthorized\n", "USB debugging from this computer is not accepted on the phone (adb: unauthorized)", USB_AUTHORIZATION_FIX),
            ("0A1B2C3D\tno permissions (user in plugdev group; are your udev rules wrong?); see [http://developer.android.com/tools/device.html]\n", "this account has no USB permission for it (adb: no permissions)", USB_PERMISSION_FIX),
            ("0A1B2C3D\toffline\n", "offline (adb: offline)", "replug the USB cable and wake the phone; re-run when it lists as `device`"),
        ] {
            let row = android_devices_with(&[], &[(5037, Some(listed))]);
            assert_eq!(row.status, Status::Warn, "{cause}");
            assert_eq!(row.detail, format!("Android device 0A1B2C3D: {cause}"));
            assert_eq!(row.fix.as_deref(), Some(fix));
        }
        // An unreadable serial stays in the inventory, reported but never named by its placeholder.
        let unreadable = android_devices_with(
            &[],
            &[(5037, Some("????????????\tno permissions (missing udev rules? user is in the plugdev group); see [http://developer.android.com/tools/device.html]\n0A1B2C3D\tunauthorized\n"))],
        );
        assert_eq!(unreadable.status, Status::Warn);
        assert!(
            unreadable
                .detail
                .contains("an attached device whose serial adb cannot read"),
            "{}",
            unreadable.detail
        );
        assert!(!unreadable.detail.contains('?'), "{}", unreadable.detail);
        // adb's empty-serial placeholder has spaces; it still reads as no permissions, not as a state.
        let empty_serial = android_devices_with(
            &[],
            &[(5037, Some("(no serial number)\tno permissions (missing udev rules? user is in the plugdev group); see [http://developer.android.com/tools/device.html]\n"))],
        );
        assert_eq!(empty_serial.status, Status::Warn);
        assert_eq!(
            empty_serial.detail,
            "an attached device whose serial adb cannot read: this account has no USB permission for it (adb: no permissions)"
        );
        assert!(
            !empty_serial.detail.contains("no serial number"),
            "{}",
            empty_serial.detail
        );
        assert_eq!(empty_serial.fix.as_deref(), Some(USB_PERMISSION_FIX));
        assert_eq!(
            unreadable.fix.as_deref(),
            Some(format!("{USB_PERMISSION_FIX}\n{USB_AUTHORIZATION_FIX}").as_str())
        );
        // Two devices with one fix list it once.
        let twice = android_devices_with(
            &[],
            &[(
                5037,
                Some("0A1B2C3D\tunauthorized\n0A1B2C3E\tunauthorized\n"),
            )],
        );
        assert_eq!(twice.fix.as_deref(), Some(USB_AUTHORIZATION_FIX));
        assert!(twice.detail.contains("0A1B2C3E"), "{}", twice.detail);
    }

    #[test]
    fn android_devices_names_the_server_it_could_not_read() {
        let none = android_devices_with(&[], &[]);
        assert_eq!(none.status, Status::Skip);
        assert_eq!(
            none.detail,
            "no adb server answers on port 5037 (connection refused); device states are unknown until one runs"
        );
        let unreadable = android_devices_with(&[], &[(5037, None)]);
        assert_eq!(unreadable.status, Status::Warn);
        assert!(
            unreadable.detail.contains("cannot read the device list"),
            "{}",
            unreadable.detail
        );
        let remote = android_devices_with(&[("ADB_SERVER_SOCKET", "tcp:10.0.0.2:5037")], &[]);
        assert_eq!(remote.status, Status::Warn);
        assert!(
            remote.detail.contains("ADB_SERVER_SOCKET"),
            "{}",
            remote.detail
        );
    }

    #[test]
    fn a_phone_held_by_the_default_server_is_named_from_another_port() {
        let env = [("ANDROID_ADB_SERVER_PORT", "5147")];
        let held = android_devices_with(
            &env,
            &[
                (5147, Some("")),
                (5037, Some("0A1B2C3D\tdevice\nemulator-5554\tdevice\n")),
            ],
        );
        assert_eq!(held.status, Status::Warn);
        assert!(
            held.detail.contains("port 5037") && held.detail.contains("port 5147"),
            "{}",
            held.detail
        );
        assert!(!held.detail.contains("emulator-5554"), "{}", held.detail);
        assert!(held.fix.unwrap().contains("ANDROID_ADB_SERVER_PORT=5037"));
        // Ready on the run's own port too: nothing to name.
        let both = android_devices_with(
            &env,
            &[
                (5147, Some("0A1B2C3D\tdevice\n")),
                (5037, Some("0A1B2C3D\tdevice\n")),
            ],
        );
        assert_eq!(both.status, Status::Pass);
    }

    const HELD_DETAIL: &str = "Android device 0A1B2C3D is attached to the adb server on port 5037, not to the one on port 5147";
    const HELD_FIX: &str = "set ANDROID_ADB_SERVER_PORT=5037 and unset ADB_SERVER_SOCKET to run through it, or have its owner stop it; QaReN does not stop a server it did not start";

    // Plan 7.5: whatever the phone lists as on the run's port, the held cause is its one cause.
    #[test]
    fn a_held_phone_shows_only_the_held_cause_whatever_it_lists_as_here() {
        let env = [("ANDROID_ADB_SERVER_PORT", "5147")];
        for here in [
            "0A1B2C3D\tno permissions (missing udev rules? user is in the plugdev group); see [http://developer.android.com/tools/device.html]\n",
            "0A1B2C3D\tunauthorized\n",
            "0A1B2C3D\toffline\n",
            "",
        ] {
            let servers = [(5147, Some(here)), (5037, Some("0A1B2C3D\tdevice\n"))];
            let devices = android_devices_with(&env, &servers);
            assert_eq!(devices.status, Status::Warn, "{here:?}");
            assert_eq!(devices.detail, HELD_DETAIL, "{here:?}");
            assert_eq!(devices.fix.as_deref(), Some(HELD_FIX), "{here:?}");
            let runner = adb_host(&env, &servers);
            let target = android_target_row(&runner, "0A1B2C3D");
            assert!(runner.calls.is_empty(), "{:?}", runner.calls);
            assert_eq!(target.status, Status::Fail, "{here:?}");
            assert_eq!(target.detail, HELD_DETAIL, "{here:?}");
            assert_eq!(target.fix.as_deref(), Some(HELD_FIX), "{here:?}");
        }
        // An unreadable serial here cannot be matched with one on 5037: its own cause, the held phone beside it.
        let beside = android_devices_with(
            &env,
            &[
                (5147, Some("????????????\tno permissions\n")),
                (5037, Some("0A1B2C3D\tdevice\n")),
            ],
        );
        assert_eq!(beside.status, Status::Warn);
        assert_eq!(
            beside.detail,
            format!("an attached device whose serial adb cannot read: this account has no USB permission for it (adb: no permissions); {HELD_DETAIL}")
        );
        assert_eq!(
            beside.fix.as_deref(),
            Some(format!("{USB_PERMISSION_FIX}\n{HELD_FIX}").as_str())
        );
    }

    const WIRELESS: &str = "adb-0A1B2C3D-AbCdEf._adb-tls-connect._tcp";

    #[test]
    fn android_devices_checks_default_server_when_selected_server_is_unavailable() {
        let env = [("ANDROID_ADB_SERVER_PORT", "5147")];
        for selected in [None, Some((5147, None))] {
            let mut servers: Vec<_> = selected.into_iter().collect();
            servers.push((5037, Some("0A1B2C3D\tdevice\n0A1B2C3E\tdevice\n")));
            let row = android_devices_with(&env, &servers);
            assert_eq!(row.status, Status::Warn);
            let diagnosis = if selected.is_none() {
                "no adb server answers on port 5147 (connection refused)"
            } else {
                "cannot read the device list of the adb server on port 5147"
            };
            assert!(row.detail.starts_with(diagnosis), "{}", row.detail);
            for serial in ["0A1B2C3D", "0A1B2C3E"] {
                assert!(row.detail.contains(&format!("Android device {serial} is attached to the adb server on port 5037, not to the one on port 5147")), "{}", row.detail);
            }
            let fix = row.fix.unwrap();
            assert!(fix.contains("set ANDROID_ADB_SERVER_PORT=5037"), "{fix}");
            assert!(
                fix.contains(if selected.is_none() {
                    "start this account's adb server"
                } else {
                    "check the adb server"
                }),
                "{fix}"
            );
        }
        let wireless = format!("{WIRELESS}\tdevice\n");
        for listed in [
            None,
            Some(""),
            Some("????????\tdevice\n0A1B2C3D\tunauthorized\n"),
            Some(wireless.as_str()),
        ] {
            let servers: Vec<_> = listed.map(|rows| (5037, Some(rows))).into_iter().collect();
            let row = android_devices_with(&env, &servers);
            assert_eq!(row.status, Status::Skip);
            assert_eq!(row.detail, "no adb server answers on port 5147 (connection refused); device states are unknown until one runs");
        }
    }

    #[test]
    fn android_target_checks_default_server_when_selected_server_is_unavailable() {
        let env = [("ANDROID_ADB_SERVER_PORT", "5147")];
        for selected in [None, Some((5147, None))] {
            for default_serial in [None, Some("0A1B2C3D"), Some("0A1B2C3E")] {
                let listed = default_serial.map(|serial| format!("{serial}\tdevice\n"));
                let mut servers: Vec<_> = selected.into_iter().collect();
                if let Some(listed) = listed.as_deref() {
                    servers.push((5037, Some(listed)));
                }
                let runner = adb_host(&env, &servers);
                let row = android_target_row(&runner, "0A1B2C3D");
                assert!(runner.calls.is_empty(), "{:?}", runner.calls);
                assert_eq!(row.status, Status::Fail);
                let diagnosis = if selected.is_none() {
                    "no adb server answers on port 5147 (connection refused)"
                } else {
                    "cannot read the device list of the adb server on port 5147"
                };
                assert!(row.detail.starts_with(diagnosis), "{}", row.detail);
                if default_serial == Some("0A1B2C3D") {
                    assert!(row.detail.contains("Android device 0A1B2C3D is attached to the adb server on port 5037, not to the one on port 5147"), "{}", row.detail);
                    assert!(row
                        .fix
                        .unwrap()
                        .contains("set ANDROID_ADB_SERVER_PORT=5037"));
                } else {
                    assert!(!row.detail.contains("is attached"), "{}", row.detail);
                    if selected.is_none() {
                        assert_eq!(row.detail, diagnosis);
                    }
                    assert_eq!(
                        row.fix.as_deref(),
                        Some(if selected.is_none() {
                            "start this account's adb server (`adb start-server`), then re-run"
                        } else {
                            "check the adb server, then re-run"
                        })
                    );
                }
            }
        }
    }

    #[test]
    fn a_wireless_adb_row_is_counted_apart_and_never_reported_as_a_device() {
        let both = android_devices_with(
            &[],
            &[(
                5037,
                Some(&format!("0A1B2C3D\tdevice\n{WIRELESS}\tdevice\n")),
            )],
        );
        assert_eq!(both.status, Status::Pass);
        assert_eq!(both.detail, "1 physical device(s) ready on the adb server at port 5037; 1 wireless adb connection(s) listed and not used (USB cable only)");
        for state in ["device", "offline"] {
            let only =
                android_devices_with(&[], &[(5037, Some(&format!("{WIRELESS}\t{state}\n")))]);
            assert_eq!(only.status, Status::Pass, "{state}");
            assert_eq!(only.detail, "no physical device attached; 1 wireless adb connection(s) listed and not used (USB cable only)");
            for text in ["cannot read", "replug", WIRELESS] {
                assert!(!only.detail.contains(text), "{state}: {}", only.detail);
            }
        }
        // Ready only on the default server: a wireless row is never "held by another server".
        let elsewhere = android_devices_with(
            &[("ANDROID_ADB_SERVER_PORT", "5147")],
            &[
                (5147, Some("")),
                (5037, Some(&format!("{WIRELESS}\tdevice\n"))),
            ],
        );
        assert_eq!(elsewhere.status, Status::Pass);
        assert_eq!(elsewhere.detail, "no physical device attached");
    }

    #[test]
    fn android_target_refuses_a_wireless_name_without_asking_the_server() {
        let runner = adb_host(&[], &[]);
        let row = android_target_row(&runner, WIRELESS);
        assert!(runner.calls.is_empty(), "{:?}", runner.calls);
        assert_eq!(row.id, "android-target");
        assert_eq!(row.status, Status::Fail);
        assert_eq!(
            row.detail,
            format!(
                "{WIRELESS} is a wireless adb connection; QaReN uses a phone over a USB cable only"
            )
        );
        assert_eq!(row.fix.as_deref(), Some("attach the phone with a USB cable and pass the serial adb lists for the cable connection, then re-run"));
        assert!(
            !row.detail.contains("no adb server answers"),
            "{}",
            row.detail
        );
    }

    #[test]
    fn android_target_reads_an_emulator_as_check_admits_it() {
        const SERIAL: &str = "emulator-5554";
        let target = |listed: Option<&str>, boot: Option<Result<&str, &str>>| {
            let env = [("ANDROID_ADB_SERVER_PORT", "5147")];
            let servers: Vec<_> = listed.map(|rows| (5147, Some(rows))).into_iter().collect();
            let mut runner = adb_host(&env, &servers);
            if let Some(answer) = boot {
                runner.adb_props.push((
                    5147,
                    SERIAL.to_string(),
                    "sys.boot_completed".to_string(),
                    answer.map(str::to_string).map_err(str::to_string),
                ));
            }
            let row = android_target_row(&runner, SERIAL);
            assert_eq!(row.id, "android-target");
            // Read through the server's own protocol: no adb client runs and no server starts.
            assert!(runner.calls.is_empty(), "{:?}", runner.calls);
            row
        };
        let listed = "emulator-5554\tdevice\n0A1B2C3D\tunauthorized\n";
        let booted = target(Some(listed), Some(Ok("1\r\n")));
        assert_eq!(booted.status, Status::Pass);
        assert_eq!(
            booted.detail,
            "Android emulator emulator-5554 is booted on the adb server at port 5147"
        );
        for still_booting in ["", "0\n"] {
            let row = target(Some(listed), Some(Ok(still_booting)));
            assert_eq!(row.status, Status::Fail, "{still_booting:?}");
            assert_eq!(row.detail, "Android emulator emulator-5554 has not finished booting (sys.boot_completed is not 1)");
            assert_eq!(
                row.fix.as_deref(),
                Some("wait for the emulator to finish booting, then re-run")
            );
        }
        let unreadable = target(Some(listed), Some(Err("device offline")));
        assert_eq!(unreadable.status, Status::Fail);
        assert_eq!(
            unreadable.detail,
            "cannot read sys.boot_completed of Android emulator emulator-5554: device offline"
        );
        let offline = target(Some("emulator-5554\toffline\n"), None);
        assert_eq!(offline.status, Status::Fail);
        assert_eq!(
            offline.detail,
            "Android emulator emulator-5554: not ready (adb: offline)"
        );
        assert_eq!(
            offline.fix.as_deref(),
            Some("wait for the emulator to finish starting, or restart it, then re-run")
        );
        let odd = target(Some("emulator-5554\tbad\u{1b}[31mstate\n"), None);
        assert_eq!(
            odd.detail,
            "Android emulator emulator-5554: not ready (adb: an unrecognized state)"
        );
        for absent in ["", "emulator-5556\tdevice\n"] {
            let row = target(Some(absent), None);
            assert_eq!(row.status, Status::Fail, "{absent:?}");
            assert_eq!(
                row.detail,
                "Android emulator emulator-5554 is not listed on the adb server at port 5147"
            );
            assert_eq!(
                row.fix.as_deref(),
                Some("boot the emulator named by --device, then re-run")
            );
        }
        let no_server = target(None, None);
        assert_eq!(no_server.status, Status::Fail);
        assert_eq!(
            no_server.detail,
            "no adb server answers on port 5147 (connection refused)"
        );
        // An emulator is never a phone held by the server on 5037.
        let runner = adb_host(
            &[("ANDROID_ADB_SERVER_PORT", "5147")],
            &[(5037, Some("emulator-5554\tdevice\n"))],
        );
        let elsewhere = android_target_row(&runner, SERIAL);
        assert!(!elsewhere.detail.contains("5037"), "{}", elsewhere.detail);
    }

    #[test]
    fn android_target_fails_unless_that_device_is_ready() {
        let target = |env: &[(&str, &str)], servers: &[(u16, Option<&str>)], serial: &str| {
            let runner = adb_host(env, servers);
            let row = android_target_row(&runner, serial);
            assert_eq!(row.id, "android-target");
            assert!(runner.calls.is_empty(), "{:?}", runner.calls);
            row
        };
        let listed = "0A1B2C3D\tdevice\n0A1B2C3E\tunauthorized\n";
        let ready = target(&[], &[(5037, Some(listed))], "0A1B2C3D");
        assert_eq!(ready.status, Status::Pass);
        assert!(ready.detail.contains("0A1B2C3D"), "{}", ready.detail);
        let unauthorized = target(&[], &[(5037, Some(listed))], "0A1B2C3E");
        assert_eq!(unauthorized.status, Status::Fail);
        assert_eq!(unauthorized.detail, "Android device 0A1B2C3E: USB debugging from this computer is not accepted on the phone (adb: unauthorized)");
        assert_eq!(unauthorized.fix.as_deref(), Some(USB_AUTHORIZATION_FIX));
        let permissions = target(
            &[],
            &[(5037, Some("0A1B2C3D\tno permissions\n"))],
            "0A1B2C3D",
        );
        assert_eq!(permissions.status, Status::Fail);
        assert_eq!(permissions.detail, "Android device 0A1B2C3D: this account has no USB permission for it (adb: no permissions)");
        assert_eq!(permissions.fix.as_deref(), Some(USB_PERMISSION_FIX));
        let absent = target(&[], &[(5037, Some(listed))], "0A1B2C3F");
        assert_eq!(absent.status, Status::Fail);
        assert_eq!(
            absent.detail,
            "no Android device with serial 0A1B2C3F is attached to the adb server on port 5037"
        );
        let env = [("ANDROID_ADB_SERVER_PORT", "5147")];
        let held = target(
            &env,
            &[(5147, Some("")), (5037, Some("0A1B2C3D\tdevice\n"))],
            "0A1B2C3D",
        );
        assert_eq!(held.status, Status::Fail);
        assert_eq!(
            held.detail,
            "Android device 0A1B2C3D is attached to the adb server on port 5037, not to the one on port 5147"
        );
        let no_server = target(&[], &[], "0A1B2C3D");
        assert_eq!(no_server.status, Status::Fail);
        assert!(no_server
            .detail
            .contains("no adb server answers on port 5037"));
    }

    #[test]
    fn android_configured_without_android_home_fails() {
        let s = Scratch::new("android");
        s.file(
            ".qaren/config.yaml",
            "appId: com.example\ndevClientScheme: exp+example\nandroid:\n  avd: Pixel\n",
        );
        let mut runner = MockRunner::new();
        script_toolchain(&mut runner, Some("v24.1.0\n"), RUNTIMES);
        let report = run_doctor(&mut runner, &s, &s.0, None);
        let sdk = row(&report, "android-sdk");
        assert_eq!(sdk.status, Status::Fail);
        assert!(
            sdk.detail.contains("ANDROID_HOME env var"),
            "{}",
            sdk.detail
        );
        assert_eq!(row(&report, "android-avd").status, Status::Skip);
        assert_eq!(report.exit_code(), 1);
    }

    #[test]
    fn a_config_that_fails_validation_never_supplies_the_node_to_run() {
        let s = Scratch::new("unvalidated-node");
        s.file(
            ".qaren/config.yaml",
            "appId: com.example\nnodePath: /tmp/not-a-node\n",
        );
        let mut runner = MockRunner::new();
        script_toolchain(&mut runner, Some("v24.1.0\n"), RUNTIMES);
        let report = run_doctor(&mut runner, &s, &s.0, None);
        assert_eq!(row(&report, "config").status, Status::Fail);
        assert!(runner
            .calls
            .iter()
            .any(|spec| spec.label == "node-version" && spec.program == "node"));
    }

    #[test]
    fn a_configured_node_path_is_never_run_and_the_row_says_it_is_not_used() {
        let s = Scratch::new("configured-node");
        let node = s.exe("tools/node");
        s.file(
            ".qaren/config.yaml",
            &format!(
                "appId: com.example\ndevClientScheme: exp+example\nnodePath: {}\n",
                node.display()
            ),
        );
        let mut runner = MockRunner::new();
        script_toolchain(&mut runner, Some("v24.1.0\n"), RUNTIMES);
        let report = run_doctor(&mut runner, &s, &s.0, None);
        let check = row(&report, "node");
        assert_eq!(check.status, Status::Pass, "{check:?}");
        assert_eq!(
            check.detail,
            "node on PATH reports v24.1.0; nodePath in the config is not used"
        );
        assert!(runner
            .calls
            .iter()
            .all(|call| !call.rendered().contains("tools/node")));
        assert_eq!(runner.remaining(), 0);
    }

    // Intent: doctor tests the Node a check will use, so a named nodePath does not hide an old Node on PATH.
    #[test]
    fn an_old_node_on_path_fails_doctor_though_the_config_names_a_node() {
        let s = Scratch::new("configured-node-old-path");
        let node = s.exe("tools/node");
        s.file(
            ".qaren/config.yaml",
            &format!(
                "appId: com.example\ndevClientScheme: exp+example\nnodePath: {}\n",
                node.display()
            ),
        );
        let mut runner = MockRunner::new();
        // An empty QAREN_NODE counts as not set.
        runner.environment.insert("QAREN_NODE".into(), "".into());
        script_toolchain(&mut runner, Some("v22.4.0\n"), RUNTIMES);
        let report = run_doctor(&mut runner, &s, &s.0, None);
        assert_eq!(row(&report, "node").status, Status::Fail);
    }

    #[test]
    fn config_failures_never_print_file_values() {
        let s = Scratch::new("config-privacy");
        let canary = "private-config-canary";
        for field in [
            format!("packageManager: {canary}\n"),
            format!("metroPort: {canary}\n"),
            "metroPort: 80\n".to_string(),
            format!("appId: [{canary}\n"),
        ] {
            s.file(
                ".qaren/config.yaml",
                &format!("appId: com.example\ndevClientScheme: exp+example\n{field}"),
            );
            let before = s.tree();
            let mut runner = MockRunner::new();
            script_toolchain(&mut runner, Some("v24.1.0\n"), RUNTIMES);
            let report = run_doctor(&mut runner, &s, &s.0, None);
            assert_eq!(row(&report, "config").status, Status::Fail);
            assert!(row(&report, "config").fix.is_some());
            assert_eq!(report.exit_code(), 1);
            for out in [report.render(), report.to_json()] {
                assert!(!out.contains(canary), "{out}");
                assert!(!out.contains("metroPort 80"), "{out}");
            }
            assert_eq!(s.tree(), before);
        }
    }

    // The one next step for every stated parse fault: no edit of its own, and where each key is read.
    const KEY_FAULT_NEXT: &str = "in the config file, correct what the detail identifies; this qaren reads, at the top level: appId, video, packageManager, registryAuthEnv, metroPort, ios, android, installedApp, nodePath, devClientScheme, loginBlock, loginMarker, savePlans, proofInDescription, keepBlocksLocal, privateOnScreen, depsCache, build, deadlines; under `ios:`: deviceType, runtime, build, device; under `ios:` then `build:`: workspace, scheme; under `ios:` then `device:`: team; under `android:`: avd, playProtectAutoDecline; under `installedApp:`: screenContent, interaction, navigationTargets; under `loginMarker:`: id, text; under `privateOnScreen:`: texts; under `build:`: jobs, priority, arch; under `deadlines:`: install_deps_seconds, build_seconds, device_boot_seconds, manifest_warmup_seconds, attach_seconds; then run the same command again";

    #[test]
    fn the_config_row_names_the_key_and_its_place_and_never_a_value() {
        let s = Scratch::new("config-named");
        let rule =
            |fix: &str| format!("in the config file, {fix}; then run the same command again");
        for (field, seen, fix) in [
            (
                "attach_seconds: 4271\n",
                "the top level has a key for `attach_seconds`, which is read only under `deadlines:`",
                KEY_FAULT_NEXT.to_string(),
            ),
            (
                "deadlines:\n  attachSeconds: 4271\n",
                "`deadlines:` has a key for `attach_seconds` in another spelling",
                KEY_FAULT_NEXT.to_string(),
            ),
            (
                "registryAuthEnv: [QAREN_INPUT_PRIVATE_CONFIG_CANARY]\n",
                "`registryAuthEnv` is not a list of at most 64 allowed environment names",
                rule("list at most 64 names, each matching [A-Za-z_][A-Za-z0-9_]* and at most 128 ASCII bytes, and neither TYPESAFE_API_KEY nor a name starting with QAREN_INPUT_ (in any letter case)"),
            ),
            (
                "packageManager: private-config-canary\n",
                "`packageManager` is not pnpm or npm",
                rule("set `packageManager` to pnpm or npm, or remove the key so QaReN reads the app's lockfile"),
            ),
            (
                "metroPort: 1023\n",
                "`metroPort` is below 1024",
                rule("set `metroPort` to a port from 1024 through 65535, or remove the key"),
            ),
            (
                "deadlines:\n  attach_seconds: 7201\n",
                "`deadlines.attach_seconds` is outside 30 through 7200 seconds",
                rule("set `deadlines.attach_seconds` to a whole number of seconds from 30 through 7200"),
            ),
            (
                "nodePath: private-config-canary/bin/node\n",
                "`nodePath` is not an absolute path",
                rule("remove `nodePath`; it is no longer used"),
            ),
            (
                "loginBlock: private-config-canary\n",
                "`loginBlock` and `loginMarker` are not set together",
                rule("set both `loginBlock` and `loginMarker`, or neither"),
            ),
            (
                "loginBlock: ../private-config-canary\nloginMarker: { id: m }\n",
                "`loginBlock` is not a saved-block slug",
                rule("set `loginBlock` to a slug of ASCII letters, digits, `_`, `.` or `-` that starts with a letter or digit, at most 64 characters, without `..`"),
            ),
            (
                "loginBlock: log-in\nloginMarker: { id: private-config-canary, text: private-config-canary }\n",
                "`loginMarker` does not have exactly one of `id` and `text`, set to a non-empty value",
                rule("set exactly one of `id` (testID) or `text` (label) in `loginMarker` to a non-empty value and omit the other"),
            ),
            (
                "ios:\n  build:\n    workspace: ../private-config-canary.xcworkspace\n    scheme: App\n",
                "`build:` under `ios:` is not a normal project-relative ios/*.xcworkspace path with a trimmed 1–256-byte scheme without controls or a leading hyphen",
                rule("correct `workspace` and `scheme` under `ios:` then `build:`, or remove that `build:` block to use the default build route"),
            ),
        ] {
            s.file(
                ".qaren/config.yaml",
                &format!("appId: com.example\ndevClientScheme: exp+example\n{field}"),
            );
            named_row(&s, seen, &fix, field);
        }
        s.file(
            ".qaren/config.yaml",
            "appId: '  '\ndevClientScheme: exp+example\n",
        );
        named_row(
            &s,
            "`appId` is blank",
            &rule("set `appId` to the app's bundle ID or package name"),
            "appId",
        );
    }

    // One failing config row: its whole text in the report, its rendered lines and its JSON fields.
    fn named_row(s: &Scratch, seen: &str, fix: &str, case: &str) {
        let mut runner = MockRunner::new();
        script_toolchain(&mut runner, Some("v24.1.0\n"), RUNTIMES);
        let report = run_doctor(&mut runner, s, &s.0, None);
        let check = row(&report, "config");
        let detail = format!(
            "{}: ScenarioInvalid: {seen}",
            s.0.join(".qaren/config.yaml").display()
        );
        assert_eq!(check.status, Status::Fail, "{case}");
        assert_eq!(check.detail, detail, "{case}");
        assert_eq!(check.fix.as_deref(), Some(fix), "{case}");
        assert_eq!(report.exit_code(), 1);
        let rendered = report.render();
        assert!(
            rendered.contains(&format!("FAIL config: {detail}\n     fix: {fix}\n")),
            "{case}: {rendered}"
        );
        let json: serde_json::Value = serde_json::from_str(&report.to_json()).unwrap();
        let config = json["checks"]
            .as_array()
            .unwrap()
            .iter()
            .find(|check| check["id"] == "config")
            .unwrap();
        assert_eq!(config["status"], "fail", "{case}");
        assert_eq!(config["detail"], detail.as_str(), "{case}");
        assert_eq!(config["fix"], fix, "{case}");
        // Nowhere in either report: the canary in any letter case, or the file's own key spelling.
        let root = s.0.display().to_string();
        for out in [rendered, report.to_json()] {
            let out = out.replace(&root, "<scratch>");
            let lower = out.to_lowercase();
            assert!(!lower.contains("private-config-canary"), "{case}: {out}");
            assert!(!lower.contains("private_config_canary"), "{case}: {out}");
            assert!(!out.contains("attachSeconds"), "{case}: {out}");
        }
    }

    #[test]
    fn the_config_row_is_about_the_selected_file_not_the_default_one() {
        let s = Scratch::new("config-selected");
        s.file(
            ".qaren/config.yaml",
            "appId: com.example\ndevClientScheme: exp+example\n",
        );
        for (other, detail, fix) in [
            (
                "appId: com.example\ndevClientScheme: exp+example\nattach_seconds: 4271\n",
                "ScenarioInvalid: the top level has a key for `attach_seconds`, which is read only under `deadlines:`",
                // The next step names no command and no path: the same command carries the same --config.
                KEY_FAULT_NEXT,
            ),
            // A fault this row cannot name keeps the code, and its fix speaks of no default path.
            (
                "devClientScheme: exp+example\n",
                "ScenarioInvalid",
                "fix the config file (video must be strict or non-strict; installedApp.screenContent must be show, hide-text or hide-all; keys: video, appId, packageManager, metroPort, ios, android, installedApp (screenContent, interaction: navigation-only or full, navigationTargets: a list of testIDs), nodePath, devClientScheme, loginBlock, loginMarker, savePlans, proofInDescription, keepBlocksLocal, privateOnScreen (texts: a list), depsCache, registryAuthEnv, build (jobs: a positive number, priority: low or normal, arch: all), deadlines); if a key comes from documentation newer than this QaReN, `qaren update --check` looks for a newer version",
            ),
        ] {
            s.file("other/config.yaml", other);
            let mut runner = MockRunner::new();
            script_toolchain(&mut runner, Some("v24.1.0\n"), RUNTIMES);
            runner.expect_run(
                "--git-common-dir",
                CmdOutput::failed(128, "not a git checkout"),
            );
            script_host(&mut runner, false);
            let report = doctor(
                &mut runner,
                &s.0,
                &s.0.join(".qaren"),
                &s.0,
                None,
                PathBuf::from("/runtime"),
                Some(Path::new("other/config.yaml")),
            );
            let check = row(&report, "config");
            assert_eq!(check.status, Status::Fail);
            assert_eq!(
                check.detail,
                format!("{}: {detail}", s.0.join("other/config.yaml").display())
            );
            assert_eq!(check.fix.as_deref(), Some(fix));
        }
    }

    #[test]
    fn the_config_row_redacts_its_detail_like_a_failure() {
        let s = Scratch::new("private key");
        for yaml in [
            "appId: com.example\ndevClientScheme: exp+example\nattach_seconds: 300\n",
            "devClientScheme: exp+example\n",
        ] {
            s.file(".qaren/config.yaml", yaml);
            let mut runner = MockRunner::new();
            script_toolchain(&mut runner, Some("v24.1.0\n"), RUNTIMES);
            let report = run_doctor(&mut runner, &s, &s.0, None);
            let check = row(&report, "config");
            assert_eq!(check.status, Status::Fail, "{yaml}");
            assert_eq!(check.detail, crate::redact::PRIVATE_KEY_WITHHELD, "{yaml}");
        }
    }

    #[test]
    fn version_mismatch_never_prints_file_contents() {
        let s = Scratch::new("version-privacy");
        let exe = s.install(VERSION);
        let canary = "private-version-canary";
        s.file(&format!(".qaren/runtime/{VERSION}/VERSION"), canary);
        let before = s.tree();
        let mut runner = MockRunner::new();
        script_toolchain(&mut runner, Some("v24.1.0\n"), RUNTIMES);
        let report = run_doctor(&mut runner, &s, &s.0, Some(exe));
        let check = row(&report, "installed-build");
        assert_eq!(check.status, Status::Fail);
        assert!(check.detail.contains(VERSION));
        assert!(check.fix.is_some());
        assert_eq!(report.exit_code(), 1);
        for out in [report.render(), report.to_json()] {
            assert!(!out.contains(canary), "{out}");
        }
        assert_eq!(s.tree(), before);
    }

    #[test]
    fn an_invalid_config_reports_a_safe_failure_category() {
        let s = Scratch::new("badconfig");
        s.file(
            ".qaren/config.yaml",
            "appId: com.example\ndevClientScheme: exp+example\nmetroPort: 80\n",
        );
        let mut runner = MockRunner::new();
        script_toolchain(&mut runner, Some("v24.1.0\n"), RUNTIMES);
        let check = row(&run_doctor(&mut runner, &s, &s.0, None), "config").clone();
        assert_eq!(check.status, Status::Fail);
        assert!(check.detail.contains("ScenarioInvalid"), "{}", check.detail);
    }

    #[test]
    fn login_rows_cover_missing_saved_candidate_and_sign_out_states() {
        let s = Scratch::new("login-rows");
        assert_eq!(
            login_checks(&mut MockRunner::new(), &s.0, None)[0].status,
            Status::Skip
        );
        let mut config: CheckConfig =
            serde_yaml::from_str("appId: com.example.app\ndevClientScheme: exp+example\n").unwrap();
        assert_eq!(
            login_checks(&mut MockRunner::new(), &s.0, Some(&config))[0].status,
            Status::Skip
        );
        config.login_block = Some("sign-in".into());
        config.login_marker = Some(serde_yaml::from_str("text: Email\n").unwrap());
        let missing = login_checks(&mut MockRunner::new(), &s.0, Some(&config));
        assert_eq!(missing[0].status, Status::Warn);
        assert_eq!(
            missing[0].fix.as_deref(),
            Some("run the plan that holds its `### Sign in` block once")
        );
        let block = "appId: com.example.app\n---\n# id: sign-in\n# intent: Sign in\n# appId: com.example.app\n# platform: ios\n\n# 1. Fill email\n- tapOn: { text: Email }\n- inputText: { input: USERNAME }\n# 2. Fill password\n- tapOn: { id: password }\n- inputText: { input: PASSWORD }\n";
        s.file(".qaren/actions/sign-in.yaml", block);
        let saved = login_checks(&mut MockRunner::new(), &s.0, Some(&config));
        assert_eq!(saved[0].status, Status::Pass);
        assert_eq!(
            saved[0].detail,
            "loginBlock sign-in is saved for ios (inputs USERNAME, PASSWORD)"
        );
        config.login_block = None;
        let candidate = login_checks(&mut MockRunner::new(), &s.0, Some(&config));
        assert_eq!(candidate[0].status, Status::Warn);
        let fix = candidate[0].fix.as_ref().unwrap();
        assert!(fix.contains("is a likely login block"), "{fix}");
        assert!(fix.contains("Confirm it signs in"), "{fix}");
        assert!(fix.contains("text: \"Email\""), "{fix}");
        s.file(
            ".qaren/actions/sign-in.yaml",
            &block.replace(
                "# 1. Fill email",
                "# 1. Tap \"Sign out\"\n- tapOn: { text: \"Sign out\" }\n# 2. Fill email",
            ),
        );
        let warning = login_checks(&mut MockRunner::new(), &s.0, Some(&config));
        assert!(warning[0]
            .fix
            .as_ref()
            .unwrap()
            .contains("signs out (step 1)"));
        assert!(!warning[0].fix.as_ref().unwrap().contains("loginMarker:"));
        config.login_block = Some("sign-in".into());
        assert_eq!(
            login_checks(&mut MockRunner::new(), &s.0, Some(&config))[0].status,
            Status::Warn
        );
        s.file(
            ".qaren/actions/sign-in.yaml",
            &block.replace("platform: ios", "platform: android"),
        );
        assert_eq!(
            login_checks(&mut MockRunner::new(), &s.0, Some(&config))[0].status,
            Status::Warn
        );
        config.android = Some(serde_yaml::from_str("{}\n").unwrap());
        assert_eq!(
            login_checks(&mut MockRunner::new(), &s.0, Some(&config))[1].status,
            Status::Pass
        );
        config.app_id = "com.other.app".into();
        assert_eq!(
            login_checks(&mut MockRunner::new(), &s.0, Some(&config))[1].status,
            Status::Warn
        );
    }

    #[test]
    fn login_rows_check_the_configured_marker_and_runtime_inputs() {
        // A different marker on the same screen can still trigger recovery.
        let s = Scratch::new("login-marker");
        let mut config: CheckConfig = serde_yaml::from_str(
            "appId: com.example.app\ndevClientScheme: exp+example\nloginBlock: sign-in\nloginMarker:\n  text: Welcome back\n",
        )
        .unwrap();
        let block = "appId: com.example.app\n---\n# id: sign-in\n# intent: Sign in\n# appId: com.example.app\n# platform: ios\n\n# 1. Fill email\n- tapOn: { id: login-email }\n- inputText: { input: USERNAME }\n";
        s.file(".qaren/actions/sign-in.yaml", block);
        let mismatch = &login_checks(&mut MockRunner::new(), &s.0, Some(&config))[0];
        assert_eq!(mismatch.status, Status::Warn);
        assert_eq!(
            mismatch.detail,
            "loginBlock sign-in for ios: could not confirm loginMarker against the first selector"
        );
        let fix = mismatch.fix.as_ref().unwrap();
        assert!(fix.contains("is not the first selector"), "{fix}");
        assert!(fix.contains("visible only on the sign-in screen"), "{fix}");
        assert!(
            fix.contains("loginMarker:\n      id: \"login-email\""),
            "{fix}"
        );
        assert!(!fix.contains("Welcome back"), "{fix}");
        config.login_marker = None;
        let unset = &login_checks(&mut MockRunner::new(), &s.0, Some(&config))[0];
        assert_eq!(unset.status, Status::Warn);
        assert!(unset.fix.as_ref().unwrap().contains("id: \"login-email\""));
        config.login_marker = Some(serde_yaml::from_str("id: login-email\n").unwrap());
        assert_eq!(
            login_checks(&mut MockRunner::new(), &s.0, Some(&config))[0].status,
            Status::Pass
        );
        s.file(
            ".qaren/actions/sign-in.yaml",
            &block.replace(
                "- inputText: { input: USERNAME }",
                "- inputText: \"someone\"",
            ),
        );
        let no_inputs = &login_checks(&mut MockRunner::new(), &s.0, Some(&config))[0];
        assert_eq!(no_inputs.status, Status::Warn);
        assert_eq!(
            no_inputs.detail,
            "loginBlock sign-in for ios cannot replay as login"
        );
        assert!(no_inputs
            .fix
            .as_ref()
            .unwrap()
            .contains("fills no runtime inputs"));
        assert!(!no_inputs.fix.as_ref().unwrap().contains("someone"));
    }

    #[test]
    fn unreadable_configured_login_blocks_fail_without_printing_their_body() {
        let s = Scratch::new("login-malformed");
        let config: CheckConfig = serde_yaml::from_str(
            "appId: com.example.app\ndevClientScheme: exp+example\nandroid:\n  avd: Pixel\nloginBlock: sign-in\nloginMarker:\n  id: login-email\n",
        )
        .unwrap();
        let canary = "private-login-canary";
        for platform in ["ios", "android"] {
            let valid = format!("appId: com.example.app\n---\n# id: sign-in\n# intent: Sign in\n# appId: com.example.app\n# platform: {platform}\n\n# 1. Fill email\n- tapOn: {{ id: login-email }}\n- inputText: {{ input: USERNAME }}\n");
            s.file(".qaren/actions/sign-in.yaml", &valid);
            let rows = login_checks(&mut MockRunner::new(), &s.0, Some(&config));
            assert_eq!(
                rows.iter()
                    .find(|row| row.detail.contains(platform))
                    .unwrap()
                    .status,
                Status::Pass
            );
            for malformed in [
                valid.replace(
                    "input: USERNAME }",
                    &format!("input: USERNAME, text: \"{canary}\""),
                ),
                format!("{valid}broken: [{canary}\n"),
                format!("{valid}---\nbroken: [{canary}\n"),
                valid.replacen("appId: com.example.app", &format!("appId: [{canary}"), 1),
            ] {
                s.file(".qaren/actions/sign-in.yaml", &malformed);
                assert!(crate::actions::login_candidate(&malformed).is_none());
                assert!(crate::actions::login_hint(
                    &s.0.join(".qaren/actions"),
                    "sign-in",
                    platform,
                    &config,
                    true
                )
                .is_none());
                let rows = login_checks(&mut MockRunner::new(), &s.0, Some(&config));
                let row = rows
                    .iter()
                    .find(|row| row.detail.contains(platform))
                    .unwrap();
                assert_eq!(row.status, Status::Fail, "{row:?}");
                assert_eq!(
                    row.detail,
                    format!("loginBlock sign-in for {platform} is not a readable saved block")
                );
                assert!(row.fix.as_ref().unwrap().contains("save it again"));
                let report = Report {
                    identity: Identity {
                        exe: None,
                        version: VERSION,
                        build: None,
                        runtime: s.0.clone(),
                        qaren_home: s.0.join(".qaren"),
                    },
                    checks: rows,
                };
                assert_eq!(report.exit_code(), 1);
                for out in [report.render(), report.to_json()] {
                    assert!(!out.contains(canary), "{out}");
                    assert!(!out.contains("USERNAME"), "{out}");
                }
            }
        }
    }

    #[test]
    fn login_rows_inspect_default_ios_when_android_is_also_configured() {
        let s = Scratch::new("login-ios-default");
        let config: CheckConfig = serde_yaml::from_str(
            "appId: com.example.app\ndevClientScheme: exp+example\nandroid:\n  avd: Pixel\nloginBlock: sign-in\nloginMarker:\n  text: Email\n",
        )
        .unwrap();
        s.file(".qaren/actions/sign-in.yaml", "appId: com.example.app\n---\n# id: sign-in\n# intent: Sign in\n# appId: com.example.app\n# platform: ios\n\n# 1. Fill email\n- tapOn: { text: Email }\n- inputText: { input: USERNAME }\n");
        let rows = login_checks(&mut MockRunner::new(), &s.0, Some(&config));
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].status, Status::Pass);
        assert_eq!(
            rows[0].detail,
            "loginBlock sign-in is saved for ios (inputs USERNAME)"
        );
        assert_eq!(
            rows[1].detail,
            "loginBlock sign-in is not saved for android"
        );
    }

    #[test]
    fn doctor_reads_saved_blocks_beside_an_app_relative_config() {
        let s = Scratch::new("login-app-root");
        s.file(
            "apps/mobile/.qaren/config.yaml",
            "appId: com.example.app\ndevClientScheme: exp+example\n",
        );
        s.file("apps/mobile/.qaren/actions/sign-in.yaml", "appId: com.example.app\n---\n# id: sign-in\n# intent: Sign in\n# appId: com.example.app\n# platform: ios\n\n# 1. Fill email\n- tapOn: { id: login-email }\n- inputText: { input: USERNAME }\n");
        let mut runner = MockRunner::new();
        script_toolchain(&mut runner, Some("v24.1.0\n"), RUNTIMES);
        runner.expect_run(
            "--git-common-dir",
            CmdOutput::failed(128, "not a git checkout"),
        );
        script_host(&mut runner, true);
        let report = doctor(
            &mut runner,
            &s.0,
            &s.0.join(".qaren"),
            &s.0,
            None,
            PathBuf::from("/runtime"),
            Some(Path::new("apps/mobile/.qaren/config.yaml")),
        );
        let login = row(&report, "login");
        assert_eq!(login.status, Status::Warn, "{login:?}");
        assert!(login.fix.as_ref().unwrap().contains("id: \"login-email\""));
        // AI-725: this config has no video key; the real doctor call site reports dev mode.
        let video = row(&report, "video");
        assert_eq!(video.status, Status::Warn, "{video:?}");
        assert_eq!(
            video.detail,
            format!(
                "not declared in {} (dev mode: non-strict rules apply)",
                s.0.join("apps/mobile/.qaren/config.yaml").display()
            )
        );
        assert_eq!(
            video.fix.as_deref(),
            Some("add video: strict when this app can show real private data, or video: non-strict to keep dev mode; strict does not check ordinary on-screen text, such as a greeting with a name, unless it is listed under privateOnScreen, so a person must watch the clip before sharing it")
        );
        let git = runner
            .calls
            .iter()
            .find(|call| call.args.iter().any(|arg| arg == "--git-common-dir"))
            .unwrap();
        assert!(
            git.cwd.as_ref().unwrap().ends_with("apps/mobile"),
            "{git:?}"
        );
    }

    #[test]
    fn saved_block_rows_skip_when_git_cannot_identify_a_checkout() {
        let mut runner = MockRunner::new();
        runner.expect_run(
            "--git-common-dir",
            CmdOutput::failed(128, "not a git checkout"),
        );
        let check = saved_blocks_check(&mut runner, Path::new("/not-a-checkout"), true);
        assert_eq!(check.status, Status::Skip);
        assert_eq!(check.detail, "not a Git checkout");
        assert!(check.fix.is_none());
    }

    // Intent: QaReN reads an app's Git state only from a checkout.
    #[test]
    fn a_saved_block_row_skips_an_app_folder_that_is_itself_a_bare_repository() {
        let scratch = crate::test_tmp::TestDir::new("doctor-bare-app");
        let app = scratch.join("app");
        for dir in ["objects", "refs"] {
            std::fs::create_dir_all(app.join(dir)).unwrap();
        }
        std::fs::write(app.join("HEAD"), "ref: refs/heads/main\n").unwrap();
        let mut runner = crate::exec::RealRunner::new();
        let init = runner.run(&CmdSpec::new("test-git", "git", &["init", "--template="], 10).cwd(&scratch));
        assert!(init.ok(), "{}", init.stderr);
        let check = saved_blocks_check(&mut runner, &app, true);
        assert_eq!((check.status, check.detail.as_str()), (Status::Skip, "not a Git checkout"));
    }

    #[test]
    fn saved_blocks_check_leaves_a_refreshable_linked_index_unchanged() {
        let scratch = crate::test_tmp::TestDir::new("doctor-linked-index");
        let primary = scratch.join("primary");
        let linked = scratch.join("linked");
        let git = |root: &Path, args: &[&str]| {
            let output = std::process::Command::new("git")
                .current_dir(root)
                .env("GIT_CONFIG_NOSYSTEM", "1")
                .env("GIT_CONFIG_GLOBAL", "/dev/null")
                .env("GIT_OPTIONAL_LOCKS", "1")
                .args(args)
                .output()
                .unwrap();
            assert!(output.status.success(), "git {args:?}: {output:?}");
            String::from_utf8(output.stdout).unwrap()
        };
        git(&scratch, &["init", "--template=", "primary"]);
        let corpus = primary.join(".qaren/actions");
        std::fs::create_dir_all(&corpus).unwrap();
        std::fs::write(
            corpus.join("sign-in.yaml"),
            "appId: com.example.app\n---\n# id: sign-in\n- tapOn: { id: sign-in }\n",
        )
        .unwrap();
        git(&primary, &["add", ".qaren/actions"]);
        git(
            &primary,
            &[
                "-c",
                "user.name=Doctor Test",
                "-c",
                "user.email=doctor@example.invalid",
                "commit",
                "-m",
                "Add a saved sign-in block",
            ],
        );
        git(&primary, &["worktree", "add", "--detach", "../linked"]);
        let index = git(
            &linked,
            &["rev-parse", "--path-format=absolute", "--git-path", "index"],
        );
        let index = Path::new(index.trim());

        // #1263: unchanged contents with stale stat data make plain Git status refresh the index.
        let block = std::fs::File::open(linked.join(".qaren/actions/sign-in.yaml")).unwrap();
        block
            .set_times(
                std::fs::FileTimes::new()
                    .set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_secs(1)),
            )
            .unwrap();
        let before = std::fs::read(index).unwrap();
        let row = saved_blocks_check(&mut crate::exec::RealRunner::new(), &linked, true);
        assert_eq!(row.status, Status::Pass, "{row:?}");
        assert!(
            std::fs::read(index).unwrap() == before,
            "Doctor refreshed the linked worktree index"
        );

        assert!(git(&linked, &["status", "--porcelain=v1", "--", ".qaren/actions"]).is_empty());
        assert!(
            std::fs::read(index).unwrap() != before,
            "the fixture's index was not refreshable"
        );
    }

    #[test]
    fn saved_block_rows_inspect_only_an_isolated_temporary_git_repository() {
        let s = crate::test_tmp::TestDir::new("doctor-corpus-rows");
        let mut runner = crate::exec::RealRunner::new();
        let primary = s.join("primary");
        std::fs::create_dir(&primary).unwrap();
        let linked = s.join("linked");
        for args in [
            vec!["init", "--template="],
            vec!["config", "commit.gpgsign", "false"],
            vec!["config", "core.excludesFile", "/dev/null"],
            vec![
                "-c",
                "user.name=Test",
                "-c",
                "user.email=test@example.invalid",
                "commit",
                "--allow-empty",
                "-m",
                "initial",
            ],
            vec!["worktree", "add", "--detach", linked.to_str().unwrap()],
        ] {
            let output = runner.run(&CmdSpec::new("test-git", "git", &args, 10).cwd(&primary));
            assert!(output.ok(), "{}", output.stderr);
        }
        assert_eq!(
            saved_blocks_check(&mut runner, &primary, true).status,
            Status::Pass
        );
        // #1264: a new linked checkout has nothing to commit or share.
        let absent = saved_blocks_check(&mut runner, &linked, true);
        assert_eq!(absent.status, Status::Skip, "{absent:?}");
        assert!(absent.fix.is_none());

        std::fs::create_dir_all(linked.join(".qaren/actions")).unwrap();
        let block = "appId: com.example.app\n---\n# id: sign-in\n# intent: Sign in\n- tapOn: { id: sign-in }\n";
        std::fs::write(linked.join(".qaren/actions/sign-in.yaml"), block).unwrap();
        let unconfigured = saved_blocks_check(&mut runner, &linked, false);
        assert_eq!(unconfigured.status, Status::Skip, "{unconfigured:?}");
        assert_eq!(unconfigured.detail, "no valid app config");
        assert!(unconfigured.fix.is_none());

        let local = saved_blocks_check(&mut runner, &linked, true);
        assert_eq!(local.status, Status::Warn);
        let fix = local.fix.unwrap();
        assert!(fix.starts_with("▸ saved blocks: 1 written"), "{fix}");
        assert!(fix.contains("then: ln -s <main>/<app>/.qaren/actions .qaren/actions"));
        std::fs::write(linked.join(".gitignore"), ".qaren/actions/\n").unwrap();
        let ignored = saved_blocks_check(&mut runner, &linked, true);
        assert_eq!(ignored.status, Status::Warn, "{ignored:?}");
        assert!(ignored.fix.unwrap().contains("they leave with this"));
        std::fs::remove_file(linked.join(".gitignore")).unwrap();
        for args in [
            vec!["add", ".qaren/actions"],
            vec![
                "-c",
                "user.name=Test",
                "-c",
                "user.email=test@example.invalid",
                "commit",
                "-m",
                "blocks",
            ],
        ] {
            let output = runner.run(&CmdSpec::new("test-git", "git", &args, 10).cwd(&linked));
            assert!(output.ok(), "{}", output.stderr);
        }
        assert_eq!(
            saved_blocks_check(&mut runner, &linked, true).status,
            Status::Pass
        );
        std::fs::write(
            linked.join(".gitignore"),
            ".qaren/actions/session-only.yaml\n",
        )
        .unwrap();
        std::fs::write(
            linked.join(".qaren/actions/session-only.yaml"),
            "appId: com.example.app\n---\n# id: session-only\n# intent: Open settings\n- tapOn: { id: settings }\n",
        )
        .unwrap();
        let mixed = saved_blocks_check(&mut runner, &linked, true);
        assert_eq!(mixed.status, Status::Warn, "{mixed:?}");
        assert!(mixed.fix.unwrap().contains("they leave with this"));
        std::fs::remove_file(linked.join(".qaren/actions/session-only.yaml")).unwrap();
        std::fs::remove_file(linked.join(".gitignore")).unwrap();
        std::fs::write(
            linked.join(".qaren/actions/sign-in.yaml"),
            block.replace("{ id: sign-in }", "{ id: sign-in-confirm }"),
        )
        .unwrap();
        assert_eq!(
            saved_blocks_check(&mut runner, &linked, true).status,
            Status::Warn
        );
        let output = runner.run(
            &CmdSpec::new("test-git", "git", &["rm", "-rq", "--cached", ".qaren"], 10).cwd(&linked),
        );
        assert!(output.ok(), "{}", output.stderr);
        std::fs::remove_dir_all(linked.join(".qaren/actions")).unwrap();
        let target = primary.join(".qaren/actions");
        std::fs::create_dir_all(&target).unwrap();
        std::os::unix::fs::symlink(&target, linked.join(".qaren/actions")).unwrap();
        assert!(crate::actions::list(&mut runner, &linked).is_ok());
        assert_eq!(
            saved_blocks_check(&mut runner, &linked, true).status,
            Status::Pass
        );
        let login: CheckConfig = serde_yaml::from_str(
            "appId: com.example.app\ndevClientScheme: exp+example\nloginBlock: sign-in\nloginMarker:\n  id: login-email\n",
        )
        .unwrap();
        for (args, tracked) in [
            (vec!["add", ".qaren/actions"], true),
            (vec!["rm", "-q", "--cached", ".qaren/actions"], false),
        ] {
            let output = runner.run(&CmdSpec::new("test-git", "git", &args, 10).cwd(&linked));
            assert!(output.ok(), "{}", output.stderr);
            let blocks = saved_blocks_check(&mut runner, &linked, true);
            let login = &login_checks(&mut runner, &linked, Some(&login))[0];
            assert_eq!(blocks.status == Status::Warn, tracked, "{blocks:?}");
            assert_eq!(blocks.detail.contains("Git tracks"), tracked, "{blocks:?}");
            assert_eq!(login.status, Status::Warn, "{login:?}");
            assert_eq!(
                login
                    .detail
                    .ends_with("this checkout's saved blocks are not used"),
                tracked,
                "{login:?}"
            );
            assert_eq!(
                login.fix.as_ref().unwrap().contains("saved-blocks row"),
                tracked,
                "{login:?}"
            );
            for row in [&blocks, login] {
                assert!(
                    !format!("{row:?}").contains(primary.to_str().unwrap()),
                    "{row:?}"
                );
            }
        }
        let private_root = s.join("private-corpus-canary");
        std::fs::rename(primary.join(".qaren"), &private_root).unwrap();
        std::os::unix::fs::symlink(&private_root, primary.join(".qaren")).unwrap();
        assert!(crate::actions::list(&mut runner, &linked).is_err());
        let rejected = saved_blocks_check(&mut runner, &linked, true);
        assert_eq!(rejected.status, Status::Warn);
        assert!(!rejected.detail.contains("private-corpus-canary"));
        assert!(!rejected.fix.unwrap().contains("private-corpus-canary"));
        std::fs::remove_file(primary.join(".qaren")).unwrap();
        std::fs::rename(&private_root, primary.join(".qaren")).unwrap();
        assert!(crate::actions::list(&mut runner, &linked).is_ok());
        assert_eq!(
            saved_blocks_check(&mut runner, &linked, true).status,
            Status::Pass
        );
        std::fs::remove_file(linked.join(".qaren/actions")).unwrap();
        let unrelated = s.join("unrelated");
        std::fs::create_dir(&unrelated).unwrap();
        for target in [unrelated, s.join("missing")] {
            let link = linked.join(".qaren/actions");
            std::os::unix::fs::symlink(target, &link).unwrap();
            let unsupported = saved_blocks_check(&mut runner, &linked, true);
            assert_eq!(unsupported.status, Status::Warn, "{unsupported:?}");
            assert_eq!(
                unsupported.detail,
                "unsupported saved-block corpus path in this linked worktree"
            );
            assert!(unsupported.fix.is_some());
            std::fs::remove_file(link).unwrap();
        }
        std::fs::remove_dir(linked.join(".qaren")).unwrap();
        std::os::unix::fs::symlink(primary.join(".qaren"), linked.join(".qaren")).unwrap();
        assert!(crate::actions::list(&mut runner, &linked).is_err());
        let unsupported = saved_blocks_check(&mut runner, &linked, false);
        assert_eq!(unsupported.status, Status::Warn, "{unsupported:?}");
        assert_eq!(
            unsupported.detail,
            "unsupported saved-block corpus path in this linked worktree"
        );
    }
}

#[cfg(test)]
mod lane_row_tests {
    use super::*;
    use crate::exec::{CmdOutput, MockRunner};

    const UDID: &str = "AAAABBBB-1111-2222-3333-444455556666";

    fn export(body: &str) -> CmdOutput {
        CmdOutput::success(&format!(
            "<plist version=\"1.0\">\n<dict>\n{body}</dict>\n</plist>\n"
        ))
    }

    fn off() -> String {
        [
            "KeyboardAutocorrection",
            "KeyboardPrediction",
            "KeyboardShowPredictionBar",
            "KeyboardAutocapitalization",
        ]
        .iter()
        .map(|key| format!("\t<key>{key}</key>\n\t<false/>\n"))
        .collect()
    }

    fn global(keyboard: &str) -> CmdOutput {
        export(&format!(
            "\t<key>AppleKeyboards</key>\n\t<array>\n\t\t<string>{keyboard}</string>\n\t</array>\n\
             \t<key>AppleLanguages</key>\n\t<array>\n\t\t<string>en</string>\n\t</array>\n\
             \t<key>AppleLocale</key>\n\t<string>en_US</string>\n{}",
            off()
        ))
    }

    fn lane(runner: &mut MockRunner, keyboard: &str, hardware: &str) -> Check {
        runner.expect_run("defaults export -g", global(keyboard));
        runner.expect_run("defaults export com.apple.Preferences", export(&off()));
        runner.expect_run("PlistBuddy", CmdOutput::success(hardware));
        lane_row(runner, Path::new("/home"), UDID)
    }

    #[test]
    fn a_pinned_lane_passes_and_nothing_is_written() {
        let mut runner = MockRunner::new();
        let row = lane(&mut runner, ios::LANE_LAYOUT, "0\n");
        assert_eq!(row.status, Status::Pass, "{}", row.detail);
        assert!(row.detail.contains("hardware keyboard disconnected"));
        assert!(runner
            .calls
            .iter()
            .all(|c| !c.args.iter().any(|a| a == "write" || a.starts_with("Set"))));
    }

    #[test]
    fn a_lane_that_differs_fails_and_names_the_keys() {
        let mut runner = MockRunner::new();
        let row = lane(&mut runner, "de_DE@sw=QWERTZ;hw=Automatic", "0\n");
        assert_eq!(row.status, Status::Fail);
        assert!(row.detail.contains("AppleKeyboards"), "{}", row.detail);
        assert!(row.fix.unwrap().contains(&format!("--device {UDID}")));
    }

    #[test]
    fn a_connected_hardware_keyboard_fails() {
        let mut runner = MockRunner::new();
        let row = lane(&mut runner, ios::LANE_LAYOUT, "true\n");
        assert_eq!(row.status, Status::Fail);
        assert!(row.detail.contains("hardware keyboard"));
    }

    #[test]
    fn unreadable_or_failed_hardware_keyboard_reads_fail() {
        for mut output in [
            CmdOutput::success(""),
            CmdOutput::success("unknown"),
            CmdOutput::failed(1, "unreadable"),
        ] {
            if !output.ok() {
                output.stdout = "false\n".into();
            }
            let mut runner = MockRunner::new();
            runner.expect_run("defaults export -g", global(ios::LANE_LAYOUT));
            runner.expect_run("defaults export com.apple.Preferences", export(&off()));
            runner.expect_run("PlistBuddy", output);
            let row = lane_row(&mut runner, Path::new("/home"), UDID);
            assert_eq!(row.status, Status::Fail);
            assert!(row.detail.contains("hardware keyboard"));
        }
    }

    #[test]
    fn an_unreadable_simulator_warns() {
        let mut runner = MockRunner::new();
        runner.expect_run("defaults export", CmdOutput::failed(149, "not booted"));
        runner.expect_run("defaults export", CmdOutput::failed(149, "not booted"));
        let row = lane_row(&mut runner, Path::new("/home"), UDID);
        assert_eq!(row.status, Status::Warn);
    }

    fn log_list(data: &Path) -> CmdOutput {
        CmdOutput::success(
            &serde_json::json!({"devices": {"com.apple.CoreSimulator.SimRuntime.iOS-26-5": [
                {"udid": UDID, "dataPath": data.to_str().unwrap()}
            ]}})
            .to_string(),
        )
    }

    fn log_root(name: &str) -> crate::test_tmp::TestDir {
        crate::test_tmp::TestDir::new(&format!("qaren-doctor-lane-log-{name}"))
    }

    const DETAIL: &str = "simulator AAAABBBB-1111-2222-3333-444455556666 keeps typed and displayed field text in its system log; QaReN removes the log of a simulator it did not create only after a run started with --shutdown-device-on-exit shuts it down";
    const GENERIC_FIX: &str = "find its data directory with xcrun simctl list -j devices (dataPath); with the simulator shut down, remove var/db/diagnostics under it";

    #[test]
    fn lane_log_row_prints_the_checked_store_path_and_changes_nothing() {
        let root = log_root("canonical");
        let data = root.join("CoreSimulator/Devices").join(UDID).join("data");
        std::fs::create_dir_all(data.join("var/db/diagnostics")).unwrap();
        let mut runner = MockRunner::new();
        runner.expect_run("simctl list devices -j", log_list(&data));
        let row = lane_log_row(&mut runner, UDID);
        assert_eq!(row.id, "ios-lane-log");
        assert_eq!(row.status, Status::Warn);
        assert_eq!(row.detail, DETAIL);
        assert_eq!(
            row.fix.as_deref(),
            Some(format!(
                "when nothing uses it: run xcrun simctl shutdown {UDID}, confirm Shutdown in xcrun simctl list devices, then rm -rf '{}' (it is recreated at the next boot)",
                data.join("var/db/diagnostics").display()
            ).as_str())
        );
        assert!(data.join("var/db/diagnostics").is_dir());
        assert_eq!(runner.calls.len(), 1);
        assert_eq!(runner.remaining(), 0);
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn lane_log_row_without_a_checked_path_gives_the_generic_fix() {
        let quote_root = log_root("quote");
        let quoted = quote_root.join("it's");
        let quoted_data = quoted.join("CoreSimulator/Devices").join(UDID).join("data");
        std::fs::create_dir_all(&quoted_data).unwrap();
        let outside_root = log_root("outside");
        let outside = outside_root.join("data");
        std::fs::create_dir_all(&outside).unwrap();
        for list in [
            log_list(&quoted_data),
            log_list(&outside),
            CmdOutput {
                exit_code: Some(1),
                ..log_list(&outside)
            },
        ] {
            let mut runner = MockRunner::new();
            runner.expect_run("simctl list devices -j", list);
            let row = lane_log_row(&mut runner, UDID);
            assert_eq!(row.status, Status::Warn);
            assert_eq!(row.detail, DETAIL);
            assert_eq!(row.fix.as_deref(), Some(GENERIC_FIX));
            assert!(!row.fix.as_deref().unwrap().contains("rm "));
            assert_eq!(runner.remaining(), 0);
        }
        assert!(quoted_data.is_dir());
        assert!(outside.is_dir());
    }
}

#[cfg(test)]
mod build_lock_row_tests {
    use super::*;
    use crate::buildplan::{claim_lock, LockHolder, LockOutcome, LockPolicy};
    use crate::exec::{CmdOutput, MockRunner};

    #[test]
    fn build_lock_row_reports_safe_holder_facts_and_never_takes_the_lock() {
        let root =
            std::env::temp_dir().join(format!("qaren-doctor-build-lock-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let root = root.canonicalize().unwrap();
        let mut runner = MockRunner::new();
        let free = build_lock_row(&mut runner, Ok(root.clone()));
        assert_eq!(free.status, Status::Pass, "{}", free.detail);
        assert!(free.detail.contains("private namespace"));

        let holder = LockHolder {
            holder: "qaren-holder-run".into(),
            run_id: "holder-run".into(),
            identity: Some(crate::runrecord::PidIdentity {
                pid: 4242,
                started_at: "Wed Aug 12 10:00:00 2026".into(),
                started_utc: None,
                command: crate::redact::OutputText::from_output("qaren check"),
            }),
            at: crate::timefmt::iso8601_utc(runner.now_epoch_ms() - 540_000),
            home: Some(root.join("other-home")),
            qaren_home: None,
            group: Some(777),
        };
        assert!(matches!(
            claim_lock(
                &mut runner,
                &root,
                "native-build-ios",
                &holder,
                LockPolicy::Strict
            ),
            LockOutcome::Claimed { .. }
        ));
        runner.expect_run("lstart=", CmdOutput::success("Wed Aug 12 10:00:00 2026"));
        runner.expect_run("stat=", CmdOutput::success("S"));
        runner.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
        let held = build_lock_row(&mut runner, Ok(root.clone()));
        assert_eq!(runner.remaining(), 0);
        assert_eq!(held.status, Status::Warn);
        assert_eq!(
            held.detail,
            "native-build-ios is held by run holder-run (alive: yes; build process now: no; held 9 min) (private namespace); native-build-slot is free (private namespace)"
        );
        assert_eq!(
            crate::buildplan::read_holder(&root.join("native-build-ios"))
                .unwrap()
                .run_id,
            "holder-run"
        );

        std::fs::write(root.join("native-build-ios/holder.json"), "{").unwrap();
        let unreadable = build_lock_row(&mut runner, Ok(root.clone()));
        assert_eq!(unreadable.status, Status::Warn);
        assert!(unreadable.detail.contains("unreadable"));
        let _ = std::fs::remove_dir_all(&root);
    }
}

#[cfg(all(test, target_os = "macos"))]
mod native_cache_row_tests {
    use super::*;
    use crate::test_tmp::TestDir;

    fn private(path: PathBuf) -> PathBuf {
        std::fs::create_dir(&path).unwrap();
        set_mode(&path, 0o700);
        path
    }

    fn set_mode(path: &Path, mode: u32) {
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).unwrap();
    }

    // Runs the command the row prints and returns the root the next doctor run would read.
    fn run_printed_fix(row: &Check, root: &Path) -> PathBuf {
        let fix = row.fix.as_deref().unwrap();
        assert!(fix.ends_with(crate::buildplan::NATIVE_ROOT_FIX), "{fix}");
        let command = fix.split('`').nth(1).unwrap();
        let output = std::process::Command::new("/bin/sh")
            .args([
                "-c",
                &format!("{command} && printf %s \"$QAREN_NATIVE_CACHE_ROOT\""),
            ])
            .env("QAREN_NATIVE_CACHE_ROOT", root)
            .output()
            .unwrap();
        assert!(output.status.success(), "{command}: {output:?}");
        PathBuf::from(String::from_utf8(output.stdout).unwrap())
    }

    #[test]
    fn a_folder_that_breaks_a_rule_fails_and_the_printed_command_repairs_it() {
        for (case, reason) in [
            ("mode", "it has mode 0755 and needs mode 0700"),
            ("sticky", "it has mode 1700 and needs mode 0700"),
            ("above", "a path above it has mode 0775 and needs mode 0755"),
            (
                "acl",
                "it has access rules (an ACL) that let others in or cannot be read",
            ),
            ("link", "it is a symbolic link"),
            ("link-above", "a path above it is a symbolic link"),
        ] {
            let dir = TestDir::new("qaren-doctor-native-cache");
            let parent = private(dir.join("parent folder"));
            let store = private(parent.join("it's a cache"));
            let link = dir.join("link");
            let (root, folder) = match case {
                "mode" | "sticky" => {
                    set_mode(&store, if case == "mode" { 0o755 } else { 0o1700 });
                    (store.clone(), store.clone())
                }
                "above" => {
                    set_mode(&parent, 0o775);
                    (store.clone(), parent.clone())
                }
                "acl" => {
                    let added = std::process::Command::new("/bin/chmod")
                        .args(["+a", "everyone allow read"])
                        .arg(&store)
                        .status()
                        .unwrap();
                    assert!(added.success());
                    (store.clone(), store.clone())
                }
                "link" => {
                    std::os::unix::fs::symlink(&store, &link).unwrap();
                    (link.clone(), link.clone())
                }
                _ => {
                    std::os::unix::fs::symlink(&parent, &link).unwrap();
                    (link.join("it's a cache"), link.clone())
                }
            };

            let row = native_cache_row(Ok(root.clone()));

            assert_eq!(row.status, Status::Fail, "{case}");
            assert_eq!(
                row.detail,
                format!(
                    "native cache root: {reason} ({}); iOS checks and prepares stop on it",
                    folder.display()
                ),
                "{case}"
            );
            let repaired = run_printed_fix(&row, &root);
            let row = native_cache_row(Ok(repaired));
            assert_eq!(row.status, Status::Pass, "{case}: {}", row.detail);
        }
    }

    #[test]
    fn a_fault_no_command_repairs_names_only_the_rule() {
        let dir = TestDir::new("qaren-doctor-native-cache");
        let file = dir.join("file");
        std::fs::write(&file, "").unwrap();
        let dangling = dir.join("dangling");
        std::os::unix::fs::symlink(dir.join("absent"), &dangling).unwrap();
        for root in [
            file,
            dangling,
            // Root's own folder: a chmod for it would need an administrator.
            PathBuf::from("/private/var/tmp"),
        ] {
            let row = native_cache_row(Ok(root.clone()));
            assert_eq!(row.status, Status::Fail, "{}", root.display());
            assert_eq!(
                row.fix.as_deref(),
                Some(crate::buildplan::NATIVE_ROOT_FIX),
                "{}",
                root.display()
            );
        }
    }

    #[test]
    fn a_private_folder_passes_and_a_missing_one_is_not_created() {
        let dir = TestDir::new("qaren-doctor-native-cache");
        let store = private(dir.join("store"));
        assert_eq!(native_cache_row(Ok(store)).status, Status::Pass);
        let missing = dir.join("a/b");
        let row = native_cache_row(Ok(missing));
        assert_eq!(row.status, Status::Pass);
        assert!(row.detail.contains("does not exist yet"), "{}", row.detail);
        assert!(!dir.join("a").exists());
    }

    #[test]
    fn a_missing_folder_you_cannot_create_warns_and_names_the_folder_above_it() {
        let dir = TestDir::new("qaren-doctor-native-cache");
        let closed = private(dir.join("closed"));
        set_mode(&closed, 0o500);
        for (root, folder) in [
            (closed.join("a/b"), closed.as_path()),
            // A drive that is not connected: root owns the folder drives appear in.
            (
                PathBuf::from("/Volumes/qaren-absent-drive/cache"),
                Path::new("/Volumes"),
            ),
        ] {
            let row = native_cache_row(Ok(root));
            assert_eq!(row.status, Status::Warn, "{}", row.detail);
            let named = format!("you cannot write to {};", folder.display());
            assert!(row.detail.contains(&named), "{}", row.detail);
            assert!(row.fix.unwrap().contains("that you can write to"));
        }
    }

    #[test]
    fn a_value_that_is_not_an_absolute_path_fails() {
        let root = crate::buildplan::resolve_native_cache_root(Some("~/cache".as_ref()), 501);
        let row = native_cache_row(root);
        assert_eq!(row.status, Status::Fail);
        assert!(
            row.detail.contains("invalid absolute path"),
            "{}",
            row.detail
        );
        assert!(!row.detail.contains("~/cache"));
        assert!(row.fix.unwrap().contains("unset it"));
    }
}

#[cfg(test)]
mod video_tests {
    use super::*;
    use crate::record::VideoPolicy;

    #[test]
    fn policy_row_distinguishes_undeclared_and_both_declarations() {
        let path = Path::new(".qaren/target.yaml");
        for (policy, status) in [
            (VideoPolicy::Undeclared, Status::Warn),
            (VideoPolicy::DefaultNonStrict, Status::Warn),
            (VideoPolicy::Strict, Status::Pass),
            (VideoPolicy::NonStrict, Status::Pass),
        ] {
            let row = video_policy_check(policy, path);
            assert_eq!(row.status, status);
            assert_eq!(row.id, "video");
            assert!(row.detail.contains(".qaren/target.yaml"));
            assert!(!row.detail.contains("screenshots"));
        }
        let row = video_policy_check(VideoPolicy::DefaultNonStrict, path);
        assert_eq!(
            row.detail,
            "not declared in .qaren/target.yaml (dev mode: non-strict rules apply)"
        );
        assert_eq!(
            row.fix.as_deref(),
            Some("add video: strict when this app can show real private data, or video: non-strict to keep dev mode; strict does not check ordinary on-screen text, such as a greeting with a name, unless it is listed under privateOnScreen, so a person must watch the clip before sharing it")
        );
    }
}

#[cfg(test)]
mod ios_device_target_tests {
    use super::*;
    use crate::exec::{CmdOutput, MockRunner};

    const LIST: &str = include_str!("../../tests/fixtures/devicectl/list-devices.json");
    const LOCK: &str = include_str!("../../tests/fixtures/devicectl/lock-state.json");
    const UDID: &str = "00008130-0000000000000001";

    #[test]
    fn a_ready_iphone_passes_with_only_read_commands() {
        let mut runner = MockRunner::new();
        runner.expect_run("devicectl list devices", CmdOutput::success(LIST));
        runner.expect_run("lockState", CmdOutput::success(LOCK));
        let row = ios_device_target_row(&mut runner, UDID);
        assert_eq!(row.status, Status::Pass, "{}", row.detail);
        assert!(row.detail.contains("iPhone16,2"), "{}", row.detail);
        assert!(!row.detail.contains(UDID), "{}", row.detail);
        assert_eq!(runner.calls.len(), 2);
        assert!(runner.calls.iter().all(|c| {
            let rendered = c.rendered();
            !rendered.contains(" install")
                && !rendered.contains(" launch")
                && !rendered.contains(" uninstall")
        }));
    }

    #[test]
    fn a_locked_iphone_fails_with_the_typed_cause_and_its_next_step() {
        let mut runner = MockRunner::new();
        runner.expect_run("devicectl list devices", CmdOutput::success(LIST));
        let locked = LOCK.replace("\"passcodeRequired\": false", "\"passcodeRequired\": true");
        runner.expect_run("lockState", CmdOutput::success(&locked));
        let row = ios_device_target_row(&mut runner, UDID);
        assert_eq!(row.status, Status::Fail);
        assert!(
            row.detail.starts_with("IOS_DEVICE_LOCKED: "),
            "{}",
            row.detail
        );
        assert!(row.fix.as_deref().is_some_and(|f| f.contains("unlock")));
    }

    #[test]
    fn an_unknown_iphone_fails_not_found() {
        let mut runner = MockRunner::new();
        runner.expect_run("devicectl list devices", CmdOutput::success(LIST));
        let row = ios_device_target_row(&mut runner, "00008130-00000000000000FF");
        assert_eq!(row.status, Status::Fail);
        assert!(
            row.detail.starts_with("IOS_DEVICE_NOT_FOUND: "),
            "{}",
            row.detail
        );
    }
}
