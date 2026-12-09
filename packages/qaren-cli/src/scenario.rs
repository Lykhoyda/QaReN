use crate::failure::{Failure, FailureCode};
use serde::{Deserialize, Serialize};
use std::path::Path;

pub const SCENARIO_SCHEMA: &str = "qaren/1";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Scenario {
    pub schema: String,
    pub name: String,
    pub platform: Platform,
    pub candidate: CandidateSpec,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metro: Option<MetroSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ios: Option<IosSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub android: Option<AndroidSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub android_usb: Option<AndroidUsbSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub android_emulator: Option<AndroidEmulatorSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub android_device: Option<AndroidDeviceSpec>,
    #[serde(default)]
    pub build: BuildSpec,
    #[serde(default)]
    pub deps: DepsSpec,
    #[serde(default)]
    pub deadlines: Deadlines,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Platform {
    Ios,
    Android,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CandidateSpec {
    pub project_root: String,
    pub app_id: String,
    pub revision: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dev_client_scheme: Option<String>,
}

pub fn is_emulator_serial(serial: &str) -> bool {
    serial.strip_prefix("emulator-").is_some_and(|port| {
        (4..=5).contains(&port.len()) && port.bytes().all(|b| b.is_ascii_digit())
    })
}

// [A-Za-z0-9._-], not starting with -: the `????????????` adb prints for a serial it cannot read fails.
fn is_plain_serial(serial: &str) -> bool {
    !serial.is_empty()
        && !serial.starts_with('-')
        && serial
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '_' || c == '-')
}

// adb lists a wireless (mDNS) connection under its service name, which is otherwise a plain serial.
pub fn is_wireless_serial(serial: &str) -> bool {
    serial.contains("._adb-tls-connect._tcp") || serial.contains("._adb._tcp")
}

// A physical USB device serial that may be selected or passed to adb; never an emulator, a host:port endpoint or a wireless connection.
pub fn is_usb_serial(serial: &str) -> bool {
    is_plain_serial(serial) && !serial.starts_with("emulator-") && !is_wireless_serial(serial)
}

fn is_dev_client_scheme(scheme: &str) -> bool {
    let mut bytes = scheme.bytes();
    scheme.len() <= 128
        && bytes.next().is_some_and(|b| b.is_ascii_alphabetic())
        && bytes.all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'.' | b'-'))
}

pub(crate) fn require_launch_scheme(scheme: Option<&str>) -> Result<(), Failure> {
    if scheme.is_some_and(is_dev_client_scheme) {
        return Ok(());
    }
    Err(Failure::new(
        "config",
        FailureCode::DevClientSchemeRequired,
        "CLI-owned builds require a 1–128-byte dev-client URI scheme matching [A-Za-z][A-Za-z0-9+.-]*",
        "set devClientScheme in .qaren/config.yaml (candidate.dev_client_scheme for prepare) to the app's registered URI scheme",
    ))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MetroSpec {
    pub port: u16,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct IosSpec {
    // Empty on a physical iPhone, which has neither.
    #[serde(default)]
    pub device_type: String,
    #[serde(default)]
    pub runtime: String,
    // Cap on QaReN-created pool simulators in this QaReN home; unset means 1.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_devices: Option<u32>,
    // A physical iPhone, borrowed only to test the app already installed on it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub physical: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AndroidSpec {
    pub ssh_host: String,
    pub farm_path: String,
    pub slot: u8,
    pub adb_server_port: u16,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AndroidUsbSpec {
    pub serial: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub adb_server_port: Option<u16>,
}

// The booted emulator `qaren check` borrows on the host's running adb server.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AndroidEmulatorSpec {
    pub serial: String,
    pub avd: String,
}

// The attached physical device `qaren check` borrows on the host's running adb server.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AndroidDeviceSpec {
    pub serial: String,
    pub model: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BuildStrategy {
    Auto,
    Clean,
}

// Who performs the one authoritative build/install: the CLI itself (default),
// or a cooperating session that takes a typed handoff after allocation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum BuildOwner {
    Cli,
    Qaren,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BuildSpec {
    #[serde(default = "d_strategy")]
    pub strategy: BuildStrategy,
    #[serde(default = "d_owner")]
    pub owner: BuildOwner,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ios_workspace: Option<IosWorkspaceBuild>,
    // Unset: native builds run at nice 10 with a worker cap computed from the machine.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub jobs: Option<std::num::NonZeroU32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub priority: Option<BuildPriority>,
    // Unset: an iOS simulator build on Apple silicon compiles arm64 only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub arch: Option<BuildArch>,
}

// `all` keeps every simulator architecture, for apps whose dependencies lack an arm64 simulator slice.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BuildArch {
    All,
}

impl BuildSpec {
    pub fn niced(&self) -> bool {
        self.priority != Some(BuildPriority::Normal)
    }
}

// CPU priority of a native build: low runs it under nice 10, normal as the user would.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BuildPriority {
    Low,
    Normal,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct IosWorkspaceBuild {
    pub workspace: String,
    pub scheme: String,
}

impl IosWorkspaceBuild {
    pub(crate) fn validate_for(
        &self,
        platform: Platform,
        owner: BuildOwner,
    ) -> Result<(), Failure> {
        if platform != Platform::Ios || owner != BuildOwner::Cli {
            return Err(Failure::new(
                "validate",
                FailureCode::ScenarioInvalid,
                "explicit iOS workspace builds require platform ios and build.owner cli",
                "remove the workspace build opt-in for Android or handoff runs",
            ));
        }
        self.validate()
    }

    pub fn validate(&self) -> Result<(), Failure> {
        let workspace_ok = self.workspace.starts_with("ios/")
            && self.workspace.ends_with(".xcworkspace")
            && !self.workspace.contains('\\')
            && !self.workspace.chars().any(char::is_control)
            && self
                .workspace
                .split('/')
                .all(|part| !matches!(part, "" | "." | ".."));
        let scheme_ok = !self.scheme.is_empty()
            && self.scheme == self.scheme.trim()
            && self.scheme.len() <= 256
            && !self.scheme.starts_with('-')
            && !self.scheme.chars().any(char::is_control);
        if !workspace_ok || !scheme_ok {
            return Err(Failure::new(
                "validate",
                FailureCode::ScenarioInvalid,
                "iOS workspace build requires a normal project-relative ios/*.xcworkspace path and a trimmed 1–256-byte scheme without controls or a leading hyphen",
                "set the explicit workspace and scheme in ios.build (build.ios_workspace for prepare)",
            ));
        }
        Ok(())
    }
}

fn d_strategy() -> BuildStrategy {
    BuildStrategy::Auto
}

fn d_owner() -> BuildOwner {
    BuildOwner::Cli
}

impl Default for BuildSpec {
    fn default() -> Self {
        BuildSpec {
            strategy: BuildStrategy::Auto,
            owner: BuildOwner::Cli,
            ios_workspace: None,
            jobs: None,
            priority: None,
            arch: None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum DepsPolicy {
    Install,
    RequirePrewarm,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DepsSpec {
    #[serde(default = "d_policy")]
    pub policy: DepsPolicy,
    #[serde(
        default,
        skip_serializing_if = "Vec::is_empty",
        deserialize_with = "crate::redact::deserialize_registry_auth_env"
    )]
    pub registry_auth_env: Vec<String>,
}

fn d_policy() -> DepsPolicy {
    DepsPolicy::Install
}

impl Default for DepsSpec {
    fn default() -> Self {
        DepsSpec {
            policy: DepsPolicy::Install,
            registry_auth_env: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Deadlines {
    #[serde(default = "d_deps")]
    pub install_deps_seconds: u64,
    #[serde(default = "d_build")]
    pub build_seconds: u64,
    #[serde(default = "d_boot")]
    pub device_boot_seconds: u64,
    #[serde(default = "d_boot")]
    pub manifest_warmup_seconds: u64,
    #[serde(default = "d_attach")]
    pub attach_seconds: u64,
}

fn d_deps() -> u64 {
    900
}
fn d_build() -> u64 {
    2400
}
fn d_boot() -> u64 {
    420
}
fn d_attach() -> u64 {
    120
}

impl Default for Deadlines {
    fn default() -> Self {
        Deadlines {
            install_deps_seconds: d_deps(),
            build_seconds: d_build(),
            device_boot_seconds: d_boot(),
            manifest_warmup_seconds: d_boot(),
            attach_seconds: d_attach(),
        }
    }
}

impl Deadlines {
    // The first limit outside 30..=7200, by its config path, with the value read.
    pub(crate) fn out_of_range(&self) -> Option<(&'static str, u64)> {
        [
            ("deadlines.install_deps_seconds", self.install_deps_seconds),
            ("deadlines.build_seconds", self.build_seconds),
            ("deadlines.device_boot_seconds", self.device_boot_seconds),
            (
                "deadlines.manifest_warmup_seconds",
                self.manifest_warmup_seconds,
            ),
            ("deadlines.attach_seconds", self.attach_seconds),
        ]
        .into_iter()
        .find(|(_, value)| !(30..=7200).contains(value))
    }

    pub(crate) fn validate(&self) -> Result<(), String> {
        match self.out_of_range() {
            Some((field, value)) => Err(format!(
                "{field} = {value} must be within 30..=7200 seconds"
            )),
            None => Ok(()),
        }
    }
}

impl Scenario {
    pub fn load(path: &Path) -> Result<(Scenario, String), Failure> {
        let raw = std::fs::read_to_string(path).map_err(|e| {
            Failure::new(
                "validate",
                FailureCode::ScenarioUnreadable,
                format!("cannot read scenario {}: {e}", path.display()),
                "check the scenario path",
            )
        })?;
        let scenario: Scenario = serde_yaml::from_str(&raw).map_err(|_| {
            Failure::new(
                "validate",
                FailureCode::ScenarioInvalid,
                format!("scenario {} does not parse as qaren/1", path.display()),
                "fix the scenario file against packages/qaren-cli/README.md",
            )
        })?;
        scenario.validate()?;
        // A scenario file drives prepare, which builds and installs; a physical iPhone is never a target for that.
        if scenario.ios.as_ref().is_some_and(|ios| ios.physical) {
            return Err(Failure::new(
                "validate",
                FailureCode::InstalledAppUnsupported,
                "a scenario file cannot target a physical iPhone: QaReN never builds or installs on one",
                "remove ios.physical; to test the app already installed on an iPhone, run qaren check --installed-app --device <udid> --team <team id>",
            ));
        }
        Ok((scenario, raw))
    }

    pub fn validate(&self) -> Result<(), Failure> {
        let invalid = |detail: String| {
            Failure::new(
                "validate",
                FailureCode::ScenarioInvalid,
                detail,
                "fix the scenario file against packages/qaren-cli/README.md",
            )
        };
        if !crate::redact::valid_registry_auth_env_names(&self.deps.registry_auth_env) {
            return Err(invalid("deps.registry_auth_env requires at most 64 non-reserved environment names matching [A-Za-z_][A-Za-z0-9_]*, each at most 128 ASCII bytes".into()));
        }
        if self.schema != SCENARIO_SCHEMA {
            return Err(Failure::new(
                "validate",
                FailureCode::ScenarioSchemaUnsupported,
                format!("scenario schema {:?} is not {SCENARIO_SCHEMA}", self.schema),
                "use a scenario with schema qaren/1",
            ));
        }
        if let Some(workspace) = &self.build.ios_workspace {
            workspace.validate_for(self.platform, self.build.owner)?;
        }
        if self.name.is_empty()
            || !self
                .name
                .chars()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
        {
            return Err(invalid(format!(
                "scenario name {:?} must be non-empty [a-z0-9-]",
                self.name
            )));
        }
        match (&self.metro, self.build.owner) {
            (Some(metro), _) if metro.port < 1024 => {
                return Err(invalid(format!(
                    "metro.port {} must be >= 1024",
                    metro.port
                )));
            }
            (None, BuildOwner::Cli) => {
                return Err(invalid(
                    "a `metro:` section is required when qaren owns the build".into(),
                ));
            }
            (Some(_), BuildOwner::Qaren) => {
                return Err(invalid(
                    "build.owner qaren must not carry a `metro:` section: the qaren session allocates and owns its own Metro port".into(),
                ));
            }
            _ => {}
        }
        if self.build.owner == BuildOwner::Qaren && self.build.strategy != BuildStrategy::Auto {
            return Err(invalid(
                "build.strategy names qaren's own build path and must stay `auto` when build.owner is qaren".into(),
            ));
        }
        if self.build.owner == BuildOwner::Qaren && self.candidate.dev_client_scheme.is_some() {
            // The scheme only drives qaren's own cached-reuse deep link; in
            // handoff mode it would promise a launch path qaren does not own.
            return Err(invalid(
                "candidate.dev_client_scheme drives qaren's cached-reuse launch and must be absent when build.owner is qaren".into(),
            ));
        }
        let root = Path::new(&self.candidate.project_root);
        // "." selects a project living at the worktree root itself.
        let root_is_plain = self.candidate.project_root == "."
            || (!self.candidate.project_root.is_empty()
                && !root.is_absolute()
                && root
                    .components()
                    .all(|c| matches!(c, std::path::Component::Normal(_))));
        if !root_is_plain {
            return Err(invalid(
                "candidate.project_root must be `.` or a repo-relative path without `..` or leading `/`"
                    .into(),
            ));
        }
        let app_id = &self.candidate.app_id;
        let app_id_ok = !app_id.starts_with('-')
            && app_id.split('.').all(|segment| {
                !segment.is_empty()
                    && segment
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
            });
        if !app_id_ok {
            return Err(invalid(format!(
                "candidate.app_id {app_id:?} must be dot-separated segments of [A-Za-z0-9_-], not starting with -"
            )));
        }
        let rev = &self.candidate.revision;
        if rev != "HEAD" && !(rev.len() == 40 && rev.chars().all(|c| c.is_ascii_hexdigit())) {
            return Err(invalid(format!(
                "candidate.revision {rev:?} must be \"HEAD\" or a 40-char commit sha"
            )));
        }
        if let Some(worktree) = &self.candidate.worktree {
            let path = Path::new(worktree);
            let plain = path.is_absolute()
                && path.components().all(|c| {
                    matches!(
                        c,
                        std::path::Component::RootDir | std::path::Component::Normal(_)
                    )
                })
                && path
                    .components()
                    .any(|c| matches!(c, std::path::Component::Normal(_)));
            if !plain {
                return Err(invalid(format!(
                    "candidate.worktree {worktree:?} must be an absolute path below the filesystem root without `.` or `..` components"
                )));
            }
        }
        if (self.platform == Platform::Ios
            || self.android_emulator.is_some()
            || self.android_device.is_some())
            && self.build.owner == BuildOwner::Cli
        {
            require_launch_scheme(self.candidate.dev_client_scheme.as_deref())?;
        } else if let Some(scheme) = &self.candidate.dev_client_scheme {
            if !is_dev_client_scheme(scheme) {
                return Err(invalid(
                    "candidate.dev_client_scheme must be a 1–128-byte URI scheme ([A-Za-z][A-Za-z0-9+.-]*)"
                        .into(),
                ));
            }
        }
        self.deadlines.validate().map_err(invalid)?;
        match self.platform {
            Platform::Ios => {
                let ios = self
                    .ios
                    .as_ref()
                    .ok_or_else(|| invalid("platform ios requires an `ios:` section".into()))?;
                if self.android.is_some()
                    || self.android_usb.is_some()
                    || self.android_emulator.is_some()
                    || self.android_device.is_some()
                {
                    return Err(invalid(
                        "platform ios must not carry an `android:`, `android_usb:`, `android_emulator:` or `android_device:` section"
                            .into(),
                    ));
                }
                // A physical iPhone has no CoreSimulator identifiers, and QaReN never builds or installs
                // on it: only the app already installed there is tested.
                if ios.physical
                    && (self.build.owner == BuildOwner::Qaren
                        || self.build.ios_workspace.is_some()
                        || ios.max_devices.is_some())
                {
                    return Err(invalid(
                        "ios.physical tests the app already installed on the iPhone; it takes no build, workspace or pool"
                            .into(),
                    ));
                }
                for (field, value) in [
                    ("ios.device_type", &ios.device_type),
                    ("ios.runtime", &ios.runtime),
                ]
                .into_iter()
                .filter(|_| !ios.physical)
                {
                    let ok = !value.is_empty()
                        && !value.starts_with('-')
                        && value
                            .chars()
                            .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-');
                    if !ok {
                        return Err(invalid(format!(
                            "{field} {value:?} must be a CoreSimulator identifier ([A-Za-z0-9.-], not starting with -)"
                        )));
                    }
                }
                if ios.max_devices == Some(0) {
                    return Err(invalid("ios.max_devices must be at least 1".into()));
                }
            }
            Platform::Android => {
                if self.ios.is_some() {
                    return Err(invalid(
                        "platform android must not carry an `ios:` section".into(),
                    ));
                }
                let borrowed = [
                    self.android_emulator.is_some(),
                    self.android_device.is_some(),
                ];
                if borrowed.contains(&true)
                    && (self.android.is_some()
                        || self.android_usb.is_some()
                        || borrowed == [true; 2])
                {
                    return Err(invalid(
                        "platform android must carry exactly one of `android:` (farm), `android_usb:`, `android_emulator:` or `android_device:`".into(),
                    ));
                }
                if let Some(emulator) = &self.android_emulator {
                    return self.validate_android_emulator(emulator);
                }
                if let Some(device) = &self.android_device {
                    return self.validate_android_device(device);
                }
                let android = match (&self.android, &self.android_usb) {
                    (Some(android), None) => {
                        // The farm emulator is only reachable through qaren's
                        // run-scoped vendor-key adb server, which the
                        // qaren session cannot use.
                        if self.build.owner == BuildOwner::Qaren {
                            return Err(invalid(
                                "build.owner qaren does not support the `android:` farm adapter (the leased emulator is only reachable through qaren's run-scoped vendor-key adb server); use `android_usb:` or platform ios".into(),
                            ));
                        }
                        android
                    }
                    (None, Some(usb)) => {
                        return self.validate_android_usb(usb);
                    }
                    (Some(_), Some(_)) => {
                        return Err(invalid(
                            "platform android must carry exactly one of `android:` (farm) or `android_usb:`; both is ambiguous".into(),
                        ));
                    }
                    (None, None) => {
                        return Err(invalid(
                            "platform android requires an `android:` (farm) or `android_usb:` section".into(),
                        ));
                    }
                };
                let host_ok = !android.ssh_host.is_empty()
                    && !android.ssh_host.starts_with('-')
                    && android
                        .ssh_host
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '_');
                if !host_ok {
                    return Err(invalid(format!(
                        "android.ssh_host {:?} must be a plain host alias ([A-Za-z0-9._-], not starting with -)",
                        android.ssh_host
                    )));
                }
                let farm_ok = !android.farm_path.is_empty()
                    && !android.farm_path.starts_with('/')
                    && !android.farm_path.starts_with('-')
                    && !android.farm_path.contains("..")
                    && android.farm_path.chars().all(|c| {
                        c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '_' || c == '/'
                    });
                if !farm_ok {
                    return Err(invalid(
                        "android.farm_path must be a $HOME-relative path like bin/android-farm ([A-Za-z0-9._/-])".into(),
                    ));
                }
                if android.slot == 0 {
                    return Err(invalid("android.slot must be >= 1".into()));
                }
                if android.adb_server_port < 1024 {
                    return Err(invalid(format!(
                        "android.adb_server_port {} must be >= 1024",
                        android.adb_server_port
                    )));
                }
                if Some(android.adb_server_port) == self.metro.as_ref().map(|m| m.port) {
                    return Err(invalid(
                        "android.adb_server_port must differ from metro.port".into(),
                    ));
                }
            }
        }
        Ok(())
    }

    fn validate_android_emulator(&self, emulator: &AndroidEmulatorSpec) -> Result<(), Failure> {
        let invalid = |detail: String| {
            Failure::new(
                "validate",
                FailureCode::ScenarioInvalid,
                detail,
                "fix the scenario file against packages/qaren-cli/README.md",
            )
        };
        if self.build.owner != BuildOwner::Cli {
            return Err(invalid(
                "android_emulator is borrowed by qaren check and requires build.owner cli".into(),
            ));
        }
        if !is_emulator_serial(&emulator.serial) {
            return Err(invalid(format!(
                "android_emulator.serial {:?} must match emulator-NNNN (4 or 5 digits)",
                emulator.serial
            )));
        }
        let avd_ok = (1..=128).contains(&emulator.avd.len())
            && emulator
                .avd
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'));
        if !avd_ok {
            return Err(invalid(format!(
                "android_emulator.avd {:?} must be 1–128 bytes of [A-Za-z0-9._-]",
                emulator.avd
            )));
        }
        Ok(())
    }

    fn validate_android_device(&self, device: &AndroidDeviceSpec) -> Result<(), Failure> {
        let invalid = |detail: String| {
            Failure::new(
                "validate",
                FailureCode::ScenarioInvalid,
                detail,
                "fix the scenario file against packages/qaren-cli/README.md",
            )
        };
        if self.build.owner != BuildOwner::Cli {
            return Err(invalid(
                "android_device is borrowed by qaren check and requires build.owner cli".into(),
            ));
        }
        if !is_usb_serial(&device.serial) {
            return Err(invalid(format!(
                "android_device.serial {:?} must be a plain USB device serial ([A-Za-z0-9._-], not an emulator, host:port endpoint or wireless connection)",
                device.serial
            )));
        }
        let model_ok = (1..=128).contains(&device.model.len())
            && device
                .model
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'));
        if !model_ok {
            return Err(invalid(format!(
                "android_device.model {:?} must be 1–128 bytes of [A-Za-z0-9._-]",
                device.model
            )));
        }
        Ok(())
    }

    fn validate_android_usb(&self, usb: &AndroidUsbSpec) -> Result<(), Failure> {
        let invalid = |detail: String| {
            Failure::new(
                "validate",
                FailureCode::ScenarioInvalid,
                detail,
                "fix the scenario file against packages/qaren-cli/README.md",
            )
        };
        let serial = &usb.serial;
        if !is_plain_serial(serial) {
            return Err(invalid(format!(
                "android_usb.serial {serial:?} must be a plain USB device serial ([A-Za-z0-9._-], not starting with -)"
            )));
        }
        // Emulator and loopback-tunnel serial forms belong to the farm path;
        // accepting them here would blur the two exclusive allocation paths.
        if !is_usb_serial(serial) {
            return Err(invalid(format!(
                "android_usb.serial {serial:?} must name a physical USB device, not an emulator, loopback endpoint or wireless connection"
            )));
        }
        match (usb.adb_server_port, self.build.owner) {
            (None, BuildOwner::Cli) => {
                return Err(invalid(
                    "android_usb.adb_server_port is required when qaren owns the build".into(),
                ));
            }
            (Some(_), BuildOwner::Qaren) => {
                // In handoff mode qaren never starts an adb server; a pinned
                // port would falsely promise an qaren-owned adb lifecycle.
                return Err(invalid(
                    "build.owner qaren must not carry android_usb.adb_server_port: the qaren session owns the adb lifecycle".into(),
                ));
            }
            (Some(port), BuildOwner::Cli) => {
                if port < 1024 {
                    return Err(invalid(format!(
                        "android_usb.adb_server_port {port} must be >= 1024"
                    )));
                }
                if Some(port) == self.metro.as_ref().map(|m| m.port) {
                    return Err(invalid(
                        "android_usb.adb_server_port must differ from metro.port".into(),
                    ));
                }
            }
            (None, BuildOwner::Qaren) => {}
        }
        Ok(())
    }
}
