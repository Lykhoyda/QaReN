use crate::candidate::sha256_hex;
use crate::exec::Runner;
use serde::{Deserialize, Serialize};
use std::path::Path;

mod probe;
pub(crate) use probe::has_expo_dependency;
pub(crate) use probe::inspect_for_doctor;
pub use probe::{inspect, requested_modes, Linkage, NativeBuildConfig, RequestedModes};

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub struct SwiftVersion([u32; 4]);

impl SwiftVersion {
    pub fn parse(value: &str) -> Option<Self> {
        let parts: Vec<_> = value.split('.').collect();
        if !(2..=4).contains(&parts.len()) || value.len() > 32 {
            return None;
        }
        let mut numbers = [0; 4];
        for (i, part) in parts.iter().enumerate() {
            if part.is_empty() || !part.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            numbers[i] = part.parse().ok()?;
        }
        Some(Self(numbers))
    }

    fn from_compiler(text: &str) -> Option<Self> {
        let tail = text.split_once("Swift version ")?.1;
        let version = tail
            .split(|c: char| !(c.is_ascii_digit() || c == '.'))
            .next()?;
        Self::parse(version)
    }
}

impl std::fmt::Display for SwiftVersion {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let last = self.0.iter().rposition(|n| *n != 0).unwrap_or(1).max(1);
        let parts: Vec<_> = self.0[..=last].iter().map(u32::to_string).collect();
        f.write_str(&parts.join("."))
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    On,
    Off,
    #[default]
    Unknown,
}

impl Mode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::On => "on",
            Self::Off => "off",
            Self::Unknown => "unknown",
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct CompilerIdentity {
    pub xcode: Option<String>,
    pub swift: Option<SwiftVersion>,
    pub xcode_hash: Option<String>,
}

impl CompilerIdentity {
    pub fn collect(runner: &mut dyn Runner) -> Self {
        let mut identity = Self::collect_xcode(runner);
        let swift = swift_version(runner);
        let text = swift.stdout().trim();
        if swift.exit_code() == Some(0)
            && !swift.timed_out()
            && !text.is_empty()
            && text.len() <= 16384
        {
            identity.swift = SwiftVersion::from_compiler(text);
        }
        identity
    }

    pub(crate) fn collect_xcode(runner: &mut dyn Runner) -> Self {
        let xcode = runner.run_private(&crate::adapters::ios::xcode_version_spec(), &[]);
        let xcode_text = xcode.stdout().trim();
        let token = |s: &str| {
            !s.is_empty()
                && s.len() <= 32
                && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.')
        };
        let normalized = (|| {
            let mut lines = xcode_text.lines();
            let version = lines.next()?.strip_prefix("Xcode ")?;
            let build = lines.next()?.strip_prefix("Build version ")?;
            (token(version) && token(build) && lines.next().is_none())
                .then(|| format!("{version}/{build}"))
        })();
        let succeeded = xcode.exit_code() == Some(0) && !xcode.timed_out();
        Self {
            xcode: succeeded.then_some(normalized).flatten(),
            swift: None,
            xcode_hash: (succeeded && !xcode_text.is_empty() && xcode_text.len() <= 16384)
                .then(|| sha256_hex(xcode_text.as_bytes())),
        }
    }
}

// `swift --version` runs the Swift driver, which leaves a TemporaryDirectory.XXXXXX folder in
// TMPDIR whenever it hands its one job to the frontend (swift-driver issue 2049), once per
// Doctor run and iOS fingerprint. The probe gets a new private folder as its TMPDIR and the
// folder is removed afterwards. When no such folder can be made, the probe runs as before,
// because the reading feeds compatibility verdicts and a leftover folder does not.
fn swift_version(runner: &mut dyn Runner) -> crate::exec::PrivateOutput {
    let spec = crate::adapters::ios::swift_version_spec();
    let Some((dir, dir_text)) = private_probe_dir() else {
        return runner.run_private(&spec, &[]);
    };
    let output = runner.run_private(&spec.env("TMPDIR", &dir_text), &[]);
    // A folder that cannot be removed stays in the system temp folder, as it did before this
    // probe had its own; the version reading does not depend on it.
    let _ = std::fs::remove_dir_all(&dir);
    output
}

// A new folder only this process made, inside the system temp folder, with its path as text.
fn private_probe_dir() -> Option<(std::path::PathBuf, String)> {
    use std::os::unix::fs::DirBuilderExt;
    use std::sync::atomic::{AtomicU32, Ordering};
    static PROBES: AtomicU32 = AtomicU32::new(0);
    let nonce = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let dir = std::env::temp_dir().canonicalize().ok()?.join(format!(
        "qaren-swift-probe-{}-{}-{nonce}",
        std::process::id(),
        PROBES.fetch_add(1, Ordering::Relaxed)
    ));
    let text = dir.to_str()?.to_string();
    std::fs::DirBuilder::new().mode(0o700).create(&dir).ok()?;
    Some((dir, text))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Interface {
    pub package: &'static str,
    pub swift: SwiftVersion,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Observation {
    pub compiler: CompilerIdentity,
    pub interfaces: Vec<Interface>,
    pub incomplete: bool,
}

pub const UNKNOWN_FIX: &str =
    "verify the selected Xcode and installed Expo packages, then re-run qaren doctor --json";
pub const JSI_SOURCE_FIX: &str = "Expo module source builds are already selected; update expo-modules-jsi and expo-modules-core to compatible Expo patch versions, or select a compatible installed Xcode with DEVELOPER_DIR, then re-run qaren doctor --json";
pub const SOURCE_FIX: &str = "export EXPO_USE_PRECOMPILED_MODULES=0 and regenerate pods to build Expo modules from source, update the app's Expo patch versions, or select a compatible installed Xcode with DEVELOPER_DIR; re-run qaren doctor --json";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InterfaceFailure {
    package: &'static str,
    host: Option<SwiftVersion>,
    built: Option<SwiftVersion>,
}

pub struct RecoveryAdvice {
    pub next_action: String,
    pub next_rung: &'static str,
    pub destroys_state: &'static str,
    pub requires_user_ok: bool,
}

impl InterfaceFailure {
    pub fn cause(&self) -> Option<&'static str> {
        self.host
            .as_ref()
            .zip(self.built.as_ref())
            .filter(|(host, built)| host > built)
            .map(|_| "toolchain-newer-than-prebuilt")
    }

    pub fn detail(&self) -> String {
        match (&self.host, &self.built, self.cause()) {
            (Some(host), Some(built), Some(cause)) => format!(
                "cause={cause}; the host Swift {host} is newer than the Swift {built} that built {}",
                self.package
            ),
            _ => format!("an inspected {} interface failed to compile; compiler compatibility is unproven", self.package),
        }
    }

    pub fn recovery(&self, generated: bool, source_mode: Mode) -> RecoveryAdvice {
        let explanation = match (&self.host, &self.built, self.cause()) {
            (Some(host), Some(built), Some(_)) => format!(
                "the host Swift {host} is newer than the Swift {built} that built {}; ",
                self.package
            ),
            _ => String::new(),
        };
        if self.package == "expo-modules-jsi" && source_mode == Mode::Off {
            return RecoveryAdvice {
                next_action: format!("{explanation}Expo module source linkage is already proven; do not repeat that rebuild for this expo-modules-jsi interface failure; ask the app owner to update expo-modules-jsi and expo-modules-core to compatible Expo patch versions, or select a compatible installed Xcode with DEVELOPER_DIR, then retry the original command only after owned-resource cleanup completes"),
                next_rung: "expo-patch-or-compatible-xcode",
                destroys_state: "false",
                requires_user_ok: true,
            };
        }
        let action: String = if generated {
            "export EXPO_USE_PRECOMPILED_MODULES=0, set build.owner=cli and build.strategy=clean in a valid preparation scenario, then run qaren prepare <scenario.yaml> --device <udid> --json; after Ready, run qaren cleanup <recovery-run-id> --json and retry the original qaren check or pr command with the same exported environment only after cleanup completes; this regenerates a generated ios directory and pods and makes a slower source build; ask the user to preserve any manual native changes before regeneration, or to update expo-modules-jsi and expo-modules-core to compatible Expo patch versions, or select a compatible installed Xcode with DEVELOPER_DIR=<path>".into()
        } else {
            "ask the user for a valid CLI-owned preparation scenario and permission to regenerate the generated ios directory; for tracked native source, have the app owner reinstall pods with EXPO_USE_PRECOMPILED_MODULES=0 without deleting native source, then re-run the original qaren check command with EXPO_USE_PRECOMPILED_MODULES=0 still exported; alternatively update the Expo patch versions or select a compatible installed Xcode with DEVELOPER_DIR".into()
        };
        if self.cause().is_none() {
            RecoveryAdvice {
                next_action: format!("verify the selected Xcode and installed Expo interfaces with qaren doctor --json; if an incompatible Expo interface is confirmed, {action}"),
                next_rung: "inspect-interface-compatibility",
                destroys_state: "false",
                requires_user_ok: false,
            }
        } else {
            RecoveryAdvice {
                next_action: format!("{explanation}{action}"),
                next_rung: "source-rebuild",
                destroys_state: if generated {
                    "generated-native-directory"
                } else {
                    "false"
                },
                requires_user_ok: true,
            }
        }
    }
}

pub fn classify_failure(log: &str, observation: Option<&Observation>) -> Option<InterfaceFailure> {
    let mut fallback = None;
    for line in log.lines() {
        let Some((before_error, _)) = line.split_once("error:") else {
            continue;
        };
        if before_error.contains("warning:")
            || !(line.contains(".swiftinterface")
                || line.contains("SDK")
                || line.contains("built with")
                || line.contains("compiled with"))
            || !(line.contains("is not supported by the compiler")
                || line.contains("cannot find type '__ObjC::expo'"))
        {
            continue;
        }
        let Some(package) = [
            ("ExpoModulesCore", "expo-modules-core"),
            ("ExpoModulesJSI", "expo-modules-jsi"),
        ]
        .into_iter()
        .find_map(|(module, package)| {
            line.split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
                .any(|token| token == module)
                .then_some(package)
        }) else {
            continue;
        };
        let built = ["built with", "compiled with"]
            .iter()
            .find_map(|marker| SwiftVersion::from_compiler(line.split_once(marker)?.1))
            .or_else(|| {
                let mut versions = observation
                    .filter(|o| !o.incomplete)?
                    .interfaces
                    .iter()
                    .filter(|i| i.package == package)
                    .map(|i| &i.swift);
                let first = versions.next()?;
                versions.all(|v| v == first).then(|| first.clone())
            });
        let host = line
            .split_once("compiler is")
            .and_then(|(_, s)| SwiftVersion::from_compiler(s))
            .or_else(|| observation?.compiler.swift.clone());
        let failure = InterfaceFailure {
            package,
            host,
            built,
        };
        if failure.cause().is_some() {
            return Some(failure);
        }
        fallback.get_or_insert(failure);
    }
    fallback
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::exec::{CmdOutput, CmdSpec, PipedChild, PrivateOutput, RealRunner, Spawned};
    use std::time::Duration;

    // A real runner whose commands find the fixture's tools first on PATH.
    struct OnPath {
        inner: RealRunner,
        path: String,
    }

    impl OnPath {
        fn spec(&self, spec: &CmdSpec) -> CmdSpec {
            spec.clone().env("PATH", &self.path)
        }
    }

    impl Runner for OnPath {
        fn execute(&mut self, spec: &CmdSpec, interruptible: bool) -> CmdOutput {
            let spec = self.spec(spec);
            self.inner.execute(&spec, interruptible)
        }
        fn execute_private(
            &mut self,
            spec: &CmdSpec,
            input: &[u8],
            interruptible: bool,
        ) -> PrivateOutput {
            let spec = self.spec(spec);
            self.inner.execute_private(&spec, input, interruptible)
        }
        fn spawn_group_unchecked(
            &mut self,
            spec: &CmdSpec,
            log: &Path,
        ) -> std::io::Result<Spawned> {
            let spec = self.spec(spec);
            self.inner.spawn_group_unchecked(&spec, log)
        }
        fn spawn_piped_unchecked(
            &mut self,
            spec: &CmdSpec,
            log: &Path,
        ) -> std::io::Result<PipedChild> {
            let spec = self.spec(spec);
            self.inner.spawn_piped_unchecked(&spec, log)
        }
        fn sleep(&mut self, duration: Duration) {
            self.inner.sleep(duration)
        }
        fn now_epoch_ms(&self) -> u64 {
            self.inner.now_epoch_ms()
        }
        fn commands_executed(&self) -> u64 {
            self.inner.commands_executed()
        }
    }

    // On macOS every `xcrun swift --version` left a TemporaryDirectory.XXXXXX folder in TMPDIR,
    // seven per guarded `cargo test` run. The stand-in xcrun leaves one the same way.
    #[test]
    fn the_swift_probe_leaves_nothing_in_the_callers_temp_folder() {
        use std::os::unix::fs::PermissionsExt;
        let s = crate::test_tmp::TestDir::new("swift-probe-tmp");
        let bin = s.join("bin");
        std::fs::create_dir(&bin).unwrap();
        let seen = s.join("xcrun-tmpdir");
        for (name, script) in [
            (
                "xcrun",
                format!(
                    "#!/bin/sh\nprintf '%s' \"${{TMPDIR:-unset}}\" > '{}'\n[ \"$1\" = swift ] || exit 2\nmktemp -d \"$TMPDIR/TemporaryDirectory.XXXXXX\" >/dev/null || exit 3\nprintf 'swift-driver version: 1.0 Apple Swift version 6.4 (swiftlang-test clang-test)\\n'\n",
                    seen.display()
                ),
            ),
            (
                "xcodebuild",
                "#!/bin/sh\nprintf 'Xcode 27.0\\nBuild version 27A1\\n'\n".to_string(),
            ),
        ] {
            let tool = bin.join(name);
            std::fs::write(&tool, script).unwrap();
            std::fs::set_permissions(&tool, std::fs::Permissions::from_mode(0o700)).unwrap();
        }
        let mut runner = OnPath {
            inner: RealRunner::new(),
            path: format!("{}:/usr/bin:/bin", bin.display()),
        };

        let identity = CompilerIdentity::collect(&mut runner);

        assert_eq!(identity.swift, SwiftVersion::parse("6.4"));
        let probe_tmp = std::path::PathBuf::from(std::fs::read_to_string(&seen).unwrap());
        let caller_tmp = std::env::temp_dir().canonicalize().unwrap();
        assert_eq!(
            probe_tmp.parent(),
            Some(caller_tmp.as_path()),
            "the probe ran in the caller's own temp folder: {}",
            probe_tmp.display()
        );
        assert!(
            !probe_tmp.exists(),
            "the probe's folder was not removed: {}",
            probe_tmp.display()
        );
    }
}
