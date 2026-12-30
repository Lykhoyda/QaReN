use crate::failure::{Failure, FailureCode};
use crate::interaction::InteractionPolicy;
use crate::scenario::{
    require_launch_scheme, BuildArch, BuildOwner, BuildPriority, Deadlines, IosWorkspaceBuild,
    Platform,
};
use serde::{Deserialize, Serialize};
use std::path::Path;

mod keys;

pub const DEFAULT_CONFIG_PATH: &str = ".qaren/config.yaml";
pub const DEFAULT_METRO_PORT: u16 = 8791;

// What a refused file trips on and the next step, in fixed words, key names and counts only:
// no value or other text from the file, so qaren doctor may print it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Named {
    pub seen: String,
    pub fix: String,
}

impl Named {
    // The whole next step, the same for check, pr and doctor.
    pub fn next_action(&self) -> String {
        format!(
            "in the config file, {}; then run the same command again",
            self.fix
        )
    }
}

#[derive(Debug, Clone)]
pub struct ConfigRefusal {
    pub failure: Failure,
    pub named: Option<Named>,
}

// `.qaren/config.yaml` in the app root. Flags override what they name.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct CheckConfig {
    pub app_id: String,
    #[serde(default = "d_video", deserialize_with = "declared_video_policy")]
    pub video: crate::record::VideoPolicy,
    // Unset: the app's lockfile and package.json choose (`crate::package_manager::select`).
    #[serde(default)]
    pub package_manager: Option<String>,
    #[serde(
        default,
        deserialize_with = "crate::redact::deserialize_registry_auth_env"
    )]
    pub registry_auth_env: Vec<String>,
    #[serde(default = "d_metro_port")]
    pub metro_port: u16,
    #[serde(default)]
    pub ios: Option<IosConfig>,
    #[serde(default)]
    pub android: Option<AndroidConfig>,
    #[serde(default)]
    pub installed_app: InstalledAppConfig,
    #[serde(default)]
    pub node_path: Option<String>,
    #[serde(default)]
    pub dev_client_scheme: Option<String>,
    #[serde(default)]
    pub login_block: Option<String>,
    #[serde(default)]
    pub login_marker: Option<LoginMarker>,
    #[serde(default)]
    pub save_plans: Option<bool>,
    #[serde(default)]
    pub proof_in_description: Option<bool>,
    #[serde(default)]
    pub keep_blocks_local: Option<bool>,
    #[serde(default, deserialize_with = "private_on_screen")]
    pub private_on_screen: Option<PrivateOnScreen>,
    #[serde(default)]
    pub deps_cache: Option<bool>,
    #[serde(default)]
    pub build: BuildConfig,
    // Nested keys stay snake_case; this block does not inherit camelCase.
    #[serde(default)]
    pub deadlines: Deadlines,
}

// What the app's screens may show of a real person. Its Debug form counts the texts, since none may be printed.
#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PrivateOnScreen {
    pub texts: Vec<String>,
}

impl std::fmt::Debug for PrivateOnScreen {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "PrivateOnScreen({} texts)", self.texts.len())
    }
}

// A key left empty is refused: read as no list, it would protect nothing without saying so.
fn private_on_screen<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<PrivateOnScreen>, D::Error> {
    PrivateOnScreen::deserialize(deserializer).map(Some)
}

pub const MAX_PRIVATE_TEXTS: usize = 50;
pub const MAX_PRIVATE_TEXT_BYTES: usize = 256;
pub const MAX_NAVIGATION_TARGETS: usize = 200;
pub const MAX_NAVIGATION_TARGET_BYTES: usize = 256;

// Overrides for how hard a native build may use the machine.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BuildConfig {
    #[serde(default)]
    pub jobs: Option<std::num::NonZeroU32>,
    #[serde(default)]
    pub priority: Option<BuildPriority>,
    #[serde(default)]
    pub arch: Option<BuildArch>,
}

fn declared_video_policy<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<crate::record::VideoPolicy, D::Error> {
    match String::deserialize(deserializer)?.as_str() {
        "strict" => Ok(crate::record::VideoPolicy::Strict),
        "non-strict" => Ok(crate::record::VideoPolicy::NonStrict),
        _ => Err(serde::de::Error::custom(
            "video must be strict or non-strict",
        )),
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct LoginMarker {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
}

// The core's action-ID grammar: the block is read from .qaren/actions/<slug>.yaml.
fn valid_action_id(slug: &str) -> bool {
    let mut bytes = slug.bytes();
    slug.len() <= 64
        && !slug.contains("..")
        && bytes.next().is_some_and(|b| b.is_ascii_alphanumeric())
        && bytes.all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct IosConfig {
    #[serde(default)]
    pub device_type: Option<String>,
    #[serde(default)]
    pub runtime: Option<String>,
    #[serde(default)]
    pub build: Option<IosWorkspaceBuild>,
    #[serde(default)]
    pub device: Option<IosDeviceConfig>,
}

// Only a physical iPhone reads this block.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct IosDeviceConfig {
    #[serde(default)]
    pub team: Option<String>,
}

// Only `check --installed-app` reads this block.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct InstalledAppConfig {
    #[serde(default, deserialize_with = "declared_screen_content")]
    pub screen_content: Option<ScreenContent>,
    #[serde(default)]
    pub interaction: Option<String>,
    #[serde(default)]
    pub navigation_targets: Vec<String>,
}

// What a run keeps of the app's screen: everything, pictures only, or neither text nor pictures.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum ScreenContent {
    Show,
    HideText,
    HideAll,
}

impl ScreenContent {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Show => "show",
            Self::HideText => "hide-text",
            Self::HideAll => "hide-all",
        }
    }
}

// A key left empty refuses too: read as absent, it would pick a policy the file does not name.
fn declared_screen_content<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<ScreenContent>, D::Error> {
    match String::deserialize(deserializer)?.as_str() {
        "show" => Ok(Some(ScreenContent::Show)),
        "hide-text" => Ok(Some(ScreenContent::HideText)),
        "hide-all" => Ok(Some(ScreenContent::HideAll)),
        _ => Err(serde::de::Error::custom(
            "installedApp.screenContent must be show, hide-text or hide-all",
        )),
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct AndroidConfig {
    #[serde(default)]
    pub avd: Option<String>,
    #[serde(default, deserialize_with = "deserialize_optional_bool")]
    pub play_protect_auto_decline: Option<bool>,
}

fn deserialize_optional_bool<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> Result<Option<bool>, D::Error> {
    bool::deserialize(d).map(Some)
}

// No `video` key: dev mode is the default and privacy (strict) is opt-in.
fn d_video() -> crate::record::VideoPolicy {
    crate::record::VideoPolicy::DefaultNonStrict
}

fn d_metro_port() -> u16 {
    DEFAULT_METRO_PORT
}

impl CheckConfig {
    pub fn declared_interaction(&self) -> Option<InteractionPolicy> {
        self.installed_app
            .interaction
            .as_deref()
            .and_then(InteractionPolicy::parse)
    }

    pub fn navigation_targets(&self) -> &[String] {
        &self.installed_app.navigation_targets
    }

    pub fn private_texts(&self) -> &[String] {
        self.private_on_screen
            .as_ref()
            .map_or(&[], |list| &list.texts)
    }

    // Read after `--installed-app` set its strict rules: only strict videos are kept back for a listed text.
    pub fn refuse_private_list_without_strict(&self, path: &Path) -> Result<(), ConfigRefusal> {
        if self.private_on_screen.is_none()
            || self.video.rules() == crate::record::VideoPolicy::Strict
        {
            return Ok(());
        }
        let named = Named {
            seen: "`privateOnScreen` is set and `video` is not strict".to_string(),
            fix: "set `video: strict` or remove `privateOnScreen`".to_string(),
        };
        Err(ConfigRefusal {
            failure: Failure::new(
                "config",
                FailureCode::ScenarioInvalid,
                format!("{}: {}", path.display(), named.seen),
                named.next_action(),
            ),
            named: Some(named),
        })
    }

    pub fn play_protect_auto_decline(&self) -> bool {
        self.android
            .as_ref()
            .and_then(|android| android.play_protect_auto_decline)
            .unwrap_or(true)
    }

    pub fn validate_for_platform(&self, platform: Platform) -> Result<(), Failure> {
        if platform == Platform::Ios {
            if let Some(build) = self.ios.as_ref().and_then(|ios| ios.build.as_ref()) {
                build.validate_for(platform, BuildOwner::Cli)?;
            }
        }
        require_launch_scheme(self.dev_client_scheme.as_deref())
    }

    // Returns the bytes it parsed so the run record hashes exactly that configuration.
    pub fn load(path: &Path) -> Result<(CheckConfig, String), Failure> {
        Self::load_named(path).map_err(|refusal| refusal.failure)
    }

    // `load`, keeping what a refusal can say without a value from the file.
    pub fn load_named(path: &Path) -> Result<(CheckConfig, String), ConfigRefusal> {
        let raw = std::fs::read_to_string(path).map_err(|e| ConfigRefusal {
            failure: Failure::new(
                "config",
                FailureCode::ScenarioUnreadable,
                format!("cannot read {}: {e}", path.display()),
                // Only a missing file is to be created; anything else there is the user's to keep.
                if e.kind() == std::io::ErrorKind::NotFound {
                    "create the config file with at least `appId: <bundle id>` and `devClientScheme: <the app's registered URI scheme>` (.qaren/config.yaml unless --config selects another)"
                } else {
                    "make the selected config path a readable UTF-8 text file, then run the same command again"
                },
            ),
            named: None,
        })?;
        let config: CheckConfig = serde_yaml::from_str(&raw).map_err(|_| {
            let named = keys::name_faults(&raw);
            let (detail, next_action) = match &named {
                Some(named) => (
                    format!(
                        "{} does not parse as check configuration: {}",
                        path.display(),
                        named.seen
                    ),
                    named.next_action(),
                ),
                None => (
                    format!("{} does not parse as check configuration", path.display()),
                    "fix the config file (video must be strict or non-strict; installedApp.screenContent must be show, hide-text or hide-all; keys: video, appId, packageManager, metroPort, ios, android, installedApp (screenContent, interaction: navigation-only or full, navigationTargets: a list of testIDs), nodePath, devClientScheme, loginBlock, loginMarker, savePlans, proofInDescription, keepBlocksLocal, privateOnScreen (texts: a list), depsCache, registryAuthEnv, build (jobs: a positive number, priority: low or normal, arch: all), deadlines); if the file has a key that is not listed here, a newer QaReN may read it: `qaren update --check` looks for one".to_string(),
                ),
            };
            ConfigRefusal {
                failure: Failure::new("config", FailureCode::ScenarioInvalid, detail, next_action),
                named,
            }
        })?;
        config.validate(path)?;
        Ok((config, raw))
    }

    fn validate(&self, path: &Path) -> Result<(), ConfigRefusal> {
        // Each refusal states which key failed its rule, and never what the file held.
        let invalid = |phase: &str, seen: &str, fix: &str| {
            let named = Named {
                seen: seen.to_string(),
                fix: fix.to_string(),
            };
            ConfigRefusal {
                failure: Failure::new(
                    phase,
                    FailureCode::ScenarioInvalid,
                    format!("{}: {seen}", path.display()),
                    named.next_action(),
                ),
                named: Some(named),
            }
        };
        if let Some(build) = self.ios.as_ref().and_then(|ios| ios.build.as_ref()) {
            // The rule is the shared validator's; its phase is kept, its prepare wording is not.
            build.validate().map_err(|failure| {
                invalid(
                    &failure.phase,
                    "`build:` under `ios:` is not a normal project-relative ios/*.xcworkspace path with a trimmed 1–256-byte scheme without controls or a leading hyphen",
                    "correct `workspace` and `scheme` under `ios:` then `build:`, or remove that `build:` block to use the default build route",
                )
            })?;
        }
        let invalid = |seen: &str, fix: &str| invalid("config", seen, fix);
        if !crate::redact::valid_registry_auth_env_names(&self.registry_auth_env) {
            return Err(invalid(
                "`registryAuthEnv` is not a list of at most 64 allowed environment names",
                "list at most 64 names, each matching [A-Za-z_][A-Za-z0-9_]* and at most 128 ASCII bytes, and neither TYPESAFE_API_KEY nor a name starting with QAREN_INPUT_ (in any letter case)",
            ));
        }
        if self
            .package_manager
            .as_deref()
            .is_some_and(|value| crate::package_manager::Manager::parse(value).is_none())
        {
            return Err(invalid(
                "`packageManager` is not pnpm or npm",
                "set `packageManager` to pnpm or npm, or remove the key so QaReN reads the app's lockfile",
            ));
        }
        if self.metro_port < 1024 {
            return Err(invalid(
                "`metroPort` is below 1024",
                "set `metroPort` to a port from 1024 through 65535, or remove the key",
            ));
        }
        if let Some((field, _)) = self.deadlines.out_of_range() {
            return Err(invalid(
                &format!("`{field}` is outside 30 through 7200 seconds"),
                &format!("set `{field}` to a whole number of seconds from 30 through 7200"),
            ));
        }
        if self.app_id.trim().is_empty() {
            return Err(invalid(
                "`appId` is blank",
                "set `appId` to the app's bundle ID or package name",
            ));
        }
        if let Some(node) = &self.node_path {
            if !Path::new(node).is_absolute() {
                return Err(invalid(
                    "`nodePath` is not an absolute path",
                    "set `nodePath` to the absolute path of a Node 24 or newer binary, or remove the key",
                ));
            }
        }
        if self
            .installed_app
            .interaction
            .as_deref()
            .is_some_and(|declared| InteractionPolicy::parse(declared).is_none())
        {
            return Err(invalid(
                "`interaction` under `installedApp:` is not navigation-only or full",
                "set `interaction` under `installedApp:` to navigation-only or full, or remove the key",
            ));
        }
        let targets = &self.installed_app.navigation_targets;
        if targets.len() > MAX_NAVIGATION_TARGETS
            || targets.iter().any(|target| {
                target.trim().is_empty() || target.len() > MAX_NAVIGATION_TARGET_BYTES
            })
            || targets
                .iter()
                .collect::<std::collections::HashSet<_>>()
                .len()
                != targets.len()
        {
            return Err(invalid(
                "`navigationTargets` under `installedApp:` is not a list of at most 200 different, non-empty testIDs of at most 256 bytes",
                "list each navigation control's testID once under `navigationTargets`, at most 200 of them and at most 256 bytes each",
            ));
        }
        if let Some(list) = &self.private_on_screen {
            let texts = &list.texts;
            if texts.is_empty()
                || texts.len() > MAX_PRIVATE_TEXTS
                || texts.iter().any(|text| {
                    text.chars()
                        .all(|c| c.is_whitespace() || crate::listed::is_invisible(c))
                        || text.len() > MAX_PRIVATE_TEXT_BYTES
                        || text.chars().any(char::is_control)
                })
                || texts.iter().collect::<std::collections::HashSet<_>>().len() != texts.len()
            {
                return Err(invalid(
                    "`texts` under `privateOnScreen:` is not a list of 1 to 50 different, non-blank texts of at most 256 bytes without control characters",
                    "list each private text once under `texts`, from 1 to 50 of them, each on one line and at most 256 bytes, or remove `privateOnScreen`",
                ));
            }
        }
        if self.login_block.is_some() != self.login_marker.is_some() {
            return Err(invalid(
                "`loginBlock` and `loginMarker` are not set together",
                "set both `loginBlock` and `loginMarker`, or neither",
            ));
        }
        if let Some(slug) = &self.login_block {
            if !valid_action_id(slug) {
                return Err(invalid(
                    "`loginBlock` is not a saved-block slug",
                    "set `loginBlock` to a slug of ASCII letters, digits, `_`, `.` or `-` that starts with a letter or digit, at most 64 characters, without `..`",
                ));
            }
        }
        if let Some(marker) = &self.login_marker {
            let one = match (&marker.id, &marker.text) {
                (Some(value), None) | (None, Some(value)) => !value.is_empty(),
                _ => false,
            };
            if !one {
                return Err(invalid(
                    "`loginMarker` does not have exactly one of `id` and `text`, set to a non-empty value",
                    "set exactly one of `id` (testID) or `text` (label) in `loginMarker` to a non-empty value and omit the other",
                ));
            }
        }
        Ok(())
    }
}
