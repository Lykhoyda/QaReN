//! `qaren check --app <path.apk>`: a development APK the person names instead of one QaReN builds.
//!
//! The file is read with the SDK's aapt2 before any device is borrowed, judged against the borrowed
//! device before anything on it changes, and copied into the run folder; only that verified copy is
//! installed. QaReN never stores it in the native cache and never deletes or changes the named file.

use crate::buildplan::{ArtifactKind, BuildDecision, BuildPlan, BuildSource, CachedArtifact};
use crate::exec::{CmdSpec, Runner};
use crate::failure::{Failure, FailureCode, FailureRecovery};
use crate::receipt::ReceiptResult;
use crate::redact::OutputText;
use crate::runrecord::BorrowedAndroid;
use std::path::{Path, PathBuf};

pub const NATIVE_SOURCE_PROOF: &str =
    "none: you supplied this APK; its native code is not proven to match this checkout";

// The copy's name inside the run folder; the run removes it when it ends.
pub const COPY_NAME: &str = "supplied-app.apk";

const AAPT2_SECONDS: u64 = 60;

pub const AAPT2_MISSING: &str = "aapt2-missing";
pub const UNREADABLE: &str = "unreadable";
pub const PACKAGE: &str = "package";
pub const NOT_DEVELOPMENT: &str = "not-development";
pub const ABI: &str = "abi";
pub const CHANGED: &str = "changed";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SuppliedApk {
    pub path: PathBuf,
    pub sha256: String,
    pub package: String,
    pub debuggable: bool,
    // Schemes of the intent filters on the APK's activities.
    pub schemes: Vec<String>,
    // native-code and alt-native-code; empty when the APK carries no native libraries.
    pub abis: Vec<String>,
}

fn unsuitable(phase: &str, subreason: &str, detail: String, next: impl Into<String>) -> Failure {
    let mut failure = Failure::new(phase, FailureCode::AppFileUnsuitable, detail, next);
    failure.subreason = Some(subreason.to_string());
    failure
}

// The newest build-tools version that carries aapt2, compared number by number (36.0.0 after 9.0.0).
pub fn aapt2(android_home: Option<&str>) -> Option<PathBuf> {
    let tools = Path::new(android_home?).join("build-tools");
    let mut found: Vec<(Vec<u64>, PathBuf)> = std::fs::read_dir(&tools)
        .ok()?
        .filter_map(|entry| {
            let entry = entry.ok()?;
            let name = entry.file_name().into_string().ok()?;
            let version = name
                .split(['.', '-'])
                .map(|part| part.parse::<u64>().ok())
                .collect::<Option<Vec<_>>>()?;
            let aapt2 = entry.path().join("aapt2");
            aapt2.is_file().then_some((version, aapt2))
        })
        .collect();
    found.sort();
    found.pop().map(|(_, path)| path)
}

fn hash(path: &Path) -> Result<String, Failure> {
    let meta = std::fs::metadata(path).map_err(|e| {
        unsuitable(
            "preflight",
            UNREADABLE,
            format!("{} cannot be read: {e}", path.display()),
            "name an APK file that exists and this user can read with --app",
        )
    })?;
    if !meta.is_file() {
        return Err(unsuitable(
            "preflight",
            UNREADABLE,
            format!("{} is not a file", path.display()),
            "name an APK file with --app",
        ));
    }
    // Reads through a symlink on purpose: the run installs a hash-verified copy, so a link's
    // target changing later cannot reach the device.
    let bytes = std::fs::read(path).map_err(|e| {
        unsuitable(
            "preflight",
            UNREADABLE,
            format!("{} cannot be read: {e}", path.display()),
            "name an APK file that this user can read with --app",
        )
    })?;
    Ok(crate::candidate::sha256_hex(&bytes))
}

fn changed(path: &Path) -> Failure {
    unsuitable(
        "preflight",
        CHANGED,
        format!("{} changed while QaReN was reading it", path.display()),
        "leave the file named with --app alone until the run has copied it, then re-run",
    )
}

// Reads the file before any device is borrowed. A file that changes during the read is refused.
pub fn read(
    runner: &mut dyn Runner,
    android_home: Option<&str>,
    path: &Path,
) -> Result<SuppliedApk, Failure> {
    let Some(aapt2) = aapt2(android_home) else {
        return Err(unsuitable(
            "preflight",
            AAPT2_MISSING,
            format!(
                "QaReN reads {} with aapt2 from the Android SDK build-tools package, and {}",
                path.display(),
                match android_home {
                    Some(home) => format!("{home}/build-tools has no aapt2"),
                    None => "ANDROID_HOME is unset".to_string(),
                }
            ),
            "install the Android SDK build-tools package into ANDROID_HOME, for example sdkmanager \"build-tools;36.0.0\", then re-run",
        ));
    };
    let sha256 = hash(path)?;
    let program = aapt2.to_string_lossy();
    let file = path.to_string_lossy();
    let mut dump = |label: &str, args: &[&str]| {
        let mut all = args.to_vec();
        all.push(&file);
        let out = runner.run(&CmdSpec::new(label, &program, &all, AAPT2_SECONDS));
        if out.ok() {
            Ok(out.stdout)
        } else {
            Err(unsuitable(
                "preflight",
                UNREADABLE,
                format!(
                    "aapt2 could not read {} as an APK: {}",
                    path.display(),
                    out.summary()
                ),
                "name an APK file built by Gradle or EAS with --app",
            ))
        }
    };
    let badging = dump("aapt2-badging", &["dump", "badging"])?;
    let manifest = dump(
        "aapt2-manifest",
        &["dump", "xmltree", "--file", "AndroidManifest.xml"],
    )?;
    if hash(path)? != sha256 {
        return Err(changed(path));
    }
    let Some(package) = badging_package(&badging) else {
        return Err(unsuitable(
            "preflight",
            UNREADABLE,
            format!("aapt2 names no package in {}", path.display()),
            "name an APK file built by Gradle or EAS with --app",
        ));
    };
    Ok(SuppliedApk {
        path: path.to_path_buf(),
        sha256,
        package,
        debuggable: badging
            .lines()
            .any(|l| l.trim() == "application-debuggable"),
        schemes: activity_schemes(&manifest),
        abis: badging_abis(&badging),
    })
}

fn quoted(text: &str) -> Vec<String> {
    text.split('\'')
        .skip(1)
        .step_by(2)
        .map(str::to_string)
        .collect()
}

fn badging_package(badging: &str) -> Option<String> {
    let line = badging.lines().find(|l| l.starts_with("package:"))?;
    let rest = line.split(" name='").nth(1)?;
    rest.split('\'').next().map(str::to_string)
}

fn badging_abis(badging: &str) -> Vec<String> {
    badging
        .lines()
        .filter_map(|l| {
            l.strip_prefix("native-code:")
                .or_else(|| l.strip_prefix("alt-native-code:"))
        })
        .flat_map(quoted)
        .collect()
}

// `android:scheme` values under an intent-filter of an activity or activity-alias: the links the app takes.
// A scheme under `<queries>` names an app it may call, not one it handles.
fn activity_schemes(manifest: &str) -> Vec<String> {
    let mut open: Vec<(usize, String)> = Vec::new();
    let mut schemes = Vec::new();
    for line in manifest.lines() {
        let depth = line.len() - line.trim_start().len();
        let line = line.trim_start();
        while open.last().is_some_and(|(d, _)| *d >= depth) {
            open.pop();
        }
        if let Some(element) = line.strip_prefix("E: ") {
            let name = element.split_whitespace().next().unwrap_or_default();
            open.push((depth, name.to_string()));
        } else if let Some(attr) = line.strip_prefix("A: ") {
            let Some(value) = attr
                .split_once("android:scheme(")
                .and_then(|(_, rest)| rest.split_once(")=\""))
                .and_then(|(_, rest)| rest.split('"').next())
            else {
                continue;
            };
            let in_filter = open.iter().any(|(_, n)| n == "intent-filter");
            let in_activity = open
                .iter()
                .any(|(_, n)| n == "activity" || n == "activity-alias");
            if in_filter && in_activity && !schemes.iter().any(|s| s == value) {
                schemes.push(value.to_string());
            }
        }
    }
    schemes
}

// Judged once the device is borrowed and before anything on it changes, --fresh-install's removal included.
pub fn check_suitable(
    apk: &SuppliedApk,
    app_id: &str,
    dev_client_scheme: &str,
    device: &BorrowedAndroid,
) -> Result<(), Failure> {
    let file = apk.path.display();
    if apk.package != app_id {
        return Err(unsuitable(
            "preflight",
            PACKAGE,
            format!(
                "{file} is an APK of {}, not of {app_id}, the appId this check tests",
                apk.package
            ),
            format!(
                "name a development APK of {app_id} with --app, or check the appId in the config"
            ),
        ));
    }
    let lacking = if !apk.debuggable {
        Some("it is not debuggable".to_string())
    } else if !apk.schemes.iter().any(|s| s == dev_client_scheme) {
        Some(format!(
            "no intent filter takes the devClientScheme {dev_client_scheme}"
        ))
    } else {
        None
    };
    if let Some(lacking) = lacking {
        let mut next = format!(
            "name a development build of {app_id} (a debug build with expo-dev-client, whose JavaScript QaReN serves from this checkout) with --app"
        );
        // installed-app mode reads the APK with the device's own unzip, which emulators ship from API 28.
        if !device.physical && device.api_level >= 28 {
            next.push_str(
                "; to test this build as it is, install it on the emulator and run qaren check --installed-app",
            );
        }
        return Err(unsuitable(
            "preflight",
            NOT_DEVELOPMENT,
            format!("{file} is not a development build: {lacking}"),
            next,
        ));
    }
    if !apk.abis.is_empty() && !apk.abis.iter().any(|abi| abi == &device.abi) {
        return Err(unsuitable(
            "preflight",
            ABI,
            format!(
                "{file} carries native code for {} only; {} runs {}",
                apk.abis.join(", "),
                device.serial,
                device.abi
            ),
            format!(
                "name an APK built for {}, or pass --device with an emulator or phone that runs {}",
                device.abi,
                apk.abis.join(" or ")
            ),
        ));
    }
    Ok(())
}

// The install uses this copy, so a file replaced after the read can never reach the device.
pub fn copy_into(apk: &SuppliedApk, run_dir: &Path) -> Result<CachedArtifact, Failure> {
    let bytes = std::fs::read(&apk.path).map_err(|_| changed(&apk.path))?;
    if crate::candidate::sha256_hex(&bytes) != apk.sha256 {
        return Err(changed(&apk.path));
    }
    let copy = run_dir.join(COPY_NAME);
    let written = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&copy)
        .and_then(|mut file| std::io::Write::write_all(&mut file, &bytes));
    if let Err(e) = written {
        return Err(Failure::new(
            "build",
            FailureCode::ArtifactInstallFailed,
            format!(
                "QaReN could not copy {} into the run folder {}: {e}",
                apk.path.display(),
                run_dir.display()
            ),
            "free space on the volume that holds the QaReN runs folder, then re-run",
        ));
    }
    Ok(CachedArtifact {
        path: copy,
        sha256: apk.sha256.clone(),
        kind: ArtifactKind::Apk,
    })
}

pub fn build_plan(apk: &SuppliedApk, copy: CachedArtifact) -> BuildPlan {
    BuildPlan {
        decision: BuildDecision::Reuse,
        fingerprint: format!("supplied:{}", apk.sha256),
        reason: OutputText::from_output(&format!(
            "--app names {}; QaReN installs a verified copy of it and builds nothing",
            apk.path.display()
        )),
        evidence: Vec::new(),
        artifact: Some(copy),
        regenerate_native_dir: false,
        source: Some(BuildSource::Supplied),
        supplied_path: Some(apk.path.clone()),
        native_source_proof: Some(NATIVE_SOURCE_PROOF.to_string()),
    }
}

// Whether the app itself could have caused this ending: a walk verdict, a refusal the app's own code
// raises at launch or during the walk, an attach that ended because the app crashed, never showed
// its first views or never proved development mode, as an APK missing a native module does, or an
// Android opening whose app never got ready. A cancellation, a lost device, another owner, Metro or
// a Jev outage is not the app's doing, so a supplied APK is not named as its possible cause.
fn app_can_cause(result: ReceiptResult, failure: Option<&Failure>) -> bool {
    match result {
        ReceiptResult::Fail => true,
        ReceiptResult::Failed | ReceiptResult::Refused => failure.is_some_and(|f| {
            matches!(
                f.code,
                FailureCode::AppExitedAtLaunch
                    | FailureCode::ReadyDeadlineExceeded
                    | FailureCode::DevTargetMissing
                    | FailureCode::BundleLoadFailed
                    | FailureCode::DevRedbox
                    | FailureCode::PlanStepFailed
                    | FailureCode::WalkDeadlineExceeded
                    | FailureCode::PressNotRegistered
            ) || (f.code == FailureCode::CoreRefused && core_target_refusal(f))
                || app_side_admission(f)
                || app_side_opening(f)
        }),
        _ => false,
    }
}

fn app_side_admission(failure: &Failure) -> bool {
    use crate::failure::AdmissionCause as C;
    matches!(
        failure.recovery.as_deref(),
        Some(FailureRecovery::Admission(recovery)) if matches!(
            recovery.cause,
            C::AppProcessDead
                | C::AppProcessDeadAfterRestart
                | C::NoAttachableTarget
                | C::ReactReadinessTimeout
                | C::DevRuntimeUnproven
                | C::NoDevTargetUnknown
        )
    )
}

// The Android opening writes "; app: " only when the launcher is in front of the app it started; a launcher
// found later in the walk says nothing about the app.
fn app_side_opening(failure: &Failure) -> bool {
    let detail = failure.detail.as_str();
    failure.code == FailureCode::DeviceUnavailable
        && match failure.subreason.as_deref() {
            Some("app-not-ready") => true,
            Some("launcher") => detail.contains("; app: "),
            Some("not-responding-dialog") => detail.contains("process: app-under-test"),
            _ => false,
        }
}

// A core refusal keeps the core's own code at the front of its detail, "CODE: message".
fn core_target_refusal(failure: &Failure) -> bool {
    failure
        .detail
        .as_str()
        .split_once(':')
        .is_some_and(|(code, _)| crate::failure::target_class_refusal(code))
}

// Added to the next step of a run that installed a supplied APK and ended in a way the app can cause.
pub fn older_apk_words(
    plan: &BuildPlan,
    result: ReceiptResult,
    failure: Option<&Failure>,
) -> Option<String> {
    if !app_can_cause(result, failure) {
        return None;
    }
    let path = plan.supplied_path.as_ref().filter(|_| plan.is_supplied())?;
    let sha256 = plan.artifact.as_ref().map(|a| a.sha256.as_str())?;
    Some(format!(
        "this run installed the APK named with --app ({}, sha256 {sha256}), whose native code is not proven to match this checkout: an APK built from older or other native code than this JavaScript can cause this failure",
        path.display()
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    const DEV_BADGING: &str = include_str!("../tests/fixtures/aapt2-badging-dev-client.txt");
    const DEV_MANIFEST: &str = include_str!("../tests/fixtures/aapt2-manifest-dev-client.txt");
    const RELEASE_MANIFEST: &str = include_str!("../tests/fixtures/aapt2-manifest-release.txt");

    // Read from a debug Test App APK with aapt2 36: its package, ABI and the links its activities take.
    #[test]
    fn reads_the_package_abis_and_activity_schemes_of_a_real_dump() {
        assert_eq!(
            badging_package(DEV_BADGING).as_deref(),
            Some("com.rndevagent.testapp")
        );
        assert_eq!(badging_abis(DEV_BADGING), ["x86_64"]);
        assert_eq!(
            activity_schemes(DEV_MANIFEST),
            ["rndatest", "exp+rn-dev-agent-test", "expo-dev-launcher"]
        );
        // The release build's `https` scheme sits under <queries>, not an activity.
        assert_eq!(
            activity_schemes(RELEASE_MANIFEST),
            ["rndatest", "exp+rn-dev-agent-test"]
        );
    }

    #[test]
    fn reads_every_abi_of_a_multi_abi_apk() {
        let badging = "package: name='a.b' versionCode='1'\nnative-code: 'arm64-v8a' 'x86_64'\nalt-native-code: 'armeabi-v7a'\n";
        assert_eq!(
            badging_abis(badging),
            ["arm64-v8a", "x86_64", "armeabi-v7a"]
        );
    }

    #[test]
    fn picks_the_newest_build_tools_by_number() {
        let home = crate::test_tmp::TestDir::new("aapt2-lookup");
        for version in ["9.0.0", "36.0.0", "35.0.0-rc1", "37.0.0"] {
            let tools = home.join("build-tools").join(version);
            std::fs::create_dir_all(&tools).unwrap();
            if version != "37.0.0" {
                std::fs::write(tools.join("aapt2"), "").unwrap();
            }
        }
        let home_text = home.to_string_lossy().into_owned();
        assert_eq!(
            aapt2(Some(&home_text)),
            Some(home.join("build-tools/36.0.0/aapt2"))
        );
        assert_eq!(aapt2(None), None);
    }
}
