use super::*;

// Installed-app mode: admit the build already on the device and launch it as installed.
// Returns the identity the post-walk read compares against: the sha256 of the iOS main.jsbundle,
// or of the Android base APK. Nothing here installs, removes or reconfigures the app.
pub(crate) fn launch_installed_app(
    ctx: &mut Ctx,
    required: Option<&RequiredApp>,
) -> Result<String, Failure> {
    ensure_running(ctx.runner, "launch")?;
    if ctx.record.resources.borrowed_android().is_some() {
        return launch_installed_android(ctx, required);
    }
    let udid = ctx
        .record
        .resources
        .ios_simulator
        .as_ref()
        .expect("ios allocated")
        .udid
        .clone();
    let app_id = ctx.record.candidate.app_id.clone();
    let unknown = || {
        Failure::new(
            "launch",
            FailureCode::AppPresenceUnknown,
            "a successful structured app inventory could not prove app presence or absence",
            "restore simulator inventory access, then re-run",
        )
    };
    match ios::probe_app_presence(ctx.runner, &udid, &app_id) {
        ios::AppPresence::Installed => {}
        ios::AppPresence::ProvenAbsent => {
            return Err(Failure::new(
                "launch",
                FailureCode::InstalledAppMissing,
                format!("{app_id} is not installed on simulator {udid}; installed-app mode tests an app that is already installed and never installs one"),
                "install the build you want to test on this simulator, then re-run; or drop --installed-app to let QaReN build and install its development build",
            ));
        }
        ios::AppPresence::Unknown => return Err(unknown()),
    }
    let bundle = installed_bundle_path(ctx.runner, &udid, &app_id).ok_or_else(unknown)?;
    let Some(js) = embedded_js_bundle(&bundle) else {
        return Err(Failure::new(
            "launch",
            FailureCode::InstalledAppNotStandalone,
            format!("the installed {app_id} has no embedded JavaScript bundle (main.jsbundle), so it needs Metro: it is a development build"),
            "drop --installed-app to test this development build with Metro; or install a release build and re-run",
        ));
    };
    let info = ctx.runner.run_private(
        &CmdSpec::new(
            "ios-app-info",
            "plutil",
            &[
                "-convert",
                "json",
                "-o",
                "-",
                &bundle.join("Info.plist").to_string_lossy(),
            ],
            10,
        ),
        &[],
    );
    let info: serde_json::Value = if info.clean() {
        serde_json::from_str(info.stdout()).unwrap_or_default()
    } else {
        serde_json::Value::Null
    };
    let field = |key: &str| info[key].as_str().map(str::to_string);
    let unreadable = |what: &str| {
        Failure::new(
            "launch",
            FailureCode::AppPresenceUnknown,
            format!("the installed {app_id} could not be read: {what}"),
            "check that the app is still installed on the simulator, then re-run",
        )
    };
    let (Some(version), Some(build), Some(executable)) = (
        field("CFBundleShortVersionString"),
        field("CFBundleVersion"),
        field("CFBundleExecutable"),
    ) else {
        return Err(unreadable(
            "Info.plist has no version, build or executable name",
        ));
    };
    if let Some(required) = required {
        required.admit("launch", &app_id, &version, &build)?;
    }
    let js_sha256 = file_sha256(&js).ok_or_else(|| unreadable("main.jsbundle"))?;
    let executable_sha256 =
        file_sha256(&bundle.join(&executable)).ok_or_else(|| unreadable("the executable"))?;
    ctx.notes.extend([
        ("app_source".to_string(), "installed".to_string()),
        ("installed_app_version".to_string(), version),
        ("installed_app_build".to_string(), build),
        ("installed_app_js_sha256".to_string(), js_sha256.clone()),
        (
            "installed_app_executable_sha256".to_string(),
            executable_sha256,
        ),
        (
            "source_proof".to_string(),
            "none: the app's JavaScript is not proven to come from this checkout".to_string(),
        ),
    ]);
    let deadline = ctx.runner.monotonic_ms() + ctx.record.scenario.deadlines.build_seconds * 1000;
    let launch = ios::launch_installed_spec(&udid, &app_id);
    let mut attempts = 0;
    let mut proven = false;
    enter_substage(ctx, Some("app_launch"));
    let launched = run_launch_command(ctx, &launch, deadline, &mut attempts, &mut |ctx| {
        proven = ios_app_running(ctx, &udid, &app_id);
        proven
    })?;
    let load = launched.timed_out.then(crate::core::host_load_1m).flatten();
    if !launched.ok() && !proven {
        return Err(launch_failure(
            "installed app launch",
            &launched,
            load,
            attempts,
            &ctx.record.run_id,
        ));
    }
    enter_substage(ctx, None);
    Ok(js_sha256)
}

fn installed_app_unreadable(app_id: &str, what: &str) -> Failure {
    Failure::new(
        "launch",
        FailureCode::AppPresenceUnknown,
        format!("the installed {app_id} could not be read: {what}"),
        "check that the emulator answers adb and the app is still installed, then re-run",
    )
}

// The single base APK `pm path` names for the app, refused unless the app is installed as one APK.
fn installed_android_apk(
    runner: &mut dyn Runner,
    adb: &Path,
    server_port: u16,
    serial: &str,
    app_id: &str,
) -> Result<String, Failure> {
    use android::InstalledBaseApk::*;
    match android::installed_base_apk(&runner.run(&android::pm_path_spec(
        adb,
        server_port,
        serial,
        app_id,
        30,
    ))) {
        Single(path) => Ok(path),
        NotInstalled => Err(Failure::new(
            "launch",
            FailureCode::InstalledAppMissing,
            format!("{app_id} is not installed on {serial}; installed-app mode tests an app that is already installed and never installs one"),
            "install the release APK you want to test on this emulator (adb install <app>.apk), then re-run; or drop --installed-app to let QaReN build and install its development build",
        )),
        Multiple => Err(Failure::new(
            "launch",
            FailureCode::InstalledAppUnsupported,
            format!("{app_id} is installed on {serial} as split APKs; installed-app mode reads one universal APK"),
            "install a universal APK (bundletool build-apks --mode=universal, then adb install the APK inside), then re-run",
        )),
        Unrecognised | Unreadable => Err(Failure::new(
            "launch",
            FailureCode::AppPresenceUnknown,
            format!("the package manager on {serial} did not prove {app_id} present or absent"),
            "check that the emulator answers adb shell pm path, then re-run",
        )),
    }
}

fn android_apk_sha256(
    runner: &mut dyn Runner,
    adb: &Path,
    server_port: u16,
    serial: &str,
    apk: &str,
) -> Option<String> {
    let read = runner.run(&android::sha256sum_spec(adb, server_port, serial, apk));
    read.ok()
        .then(|| android::parse_sha256sum(&read.stdout, apk))
        .flatten()
}

fn android_app_running(
    ctx: &mut Ctx,
    adb: &Path,
    server_port: u16,
    serial: &str,
    app_id: &str,
) -> bool {
    let read = ctx
        .runner
        .run(&android::pidof_spec(adb, server_port, serial, app_id));
    android::devmenu_process_read(&read) == android::ProcessRead::Running
}

// The process can appear a moment after monkey returns; the read repeats within this window.
const ANDROID_INSTALLED_START_PROOF_MS: u64 = 10_000;

fn launch_installed_android(
    ctx: &mut Ctx,
    required: Option<&RequiredApp>,
) -> Result<String, Failure> {
    let (adb, serial, server_port) = ctx
        .record
        .resources
        .adb_endpoint()
        .expect("android allocated");
    let app_id = ctx.record.candidate.app_id.clone();
    let apk = installed_android_apk(ctx.runner, &adb, server_port, &serial, &app_id)?;
    match android::apk_embedded_bundle(&ctx.runner.run(&android::apk_listing_spec(
        &adb,
        server_port,
        &serial,
        &apk,
    ))) {
        android::EmbeddedBundle::Present => {}
        android::EmbeddedBundle::Absent => {
            return Err(Failure::new(
                "launch",
                FailureCode::InstalledAppNotStandalone,
                format!(
                    "the installed {app_id} has no embedded JavaScript bundle ({}), so it needs Metro: it is a development build",
                    android::EMBEDDED_JS_ASSET
                ),
                "drop --installed-app to test this development build with Metro; or install a release APK and re-run",
            ));
        }
        android::EmbeddedBundle::Unreadable => {
            return Err(installed_app_unreadable(
                &app_id,
                "the APK listing",
            ));
        }
    }
    let package = ctx.runner.run(&android::dumpsys_package_spec(
        &adb,
        server_port,
        &serial,
        &app_id,
    ));
    let Some((version, build)) = package
        .ok()
        .then(|| android::parse_package_version(&package.stdout, &app_id))
        .flatten()
    else {
        return Err(installed_app_unreadable(
            &app_id,
            "dumpsys package names no versionName or versionCode",
        ));
    };
    if let Some(required) = required {
        required.admit("launch", &app_id, &version, &build)?;
    }
    let apk_sha256 = android_apk_sha256(ctx.runner, &adb, server_port, &serial, &apk)
        .ok_or_else(|| installed_app_unreadable(&app_id, "the base APK"))?;
    ctx.notes.extend([
        ("app_source".to_string(), "installed".to_string()),
        ("installed_app_version".to_string(), version),
        ("installed_app_build".to_string(), build),
        ("installed_app_apk_sha256".to_string(), apk_sha256.clone()),
        (
            "source_proof".to_string(),
            "none: the app's JavaScript is not proven to come from this checkout".to_string(),
        ),
    ]);
    let deadline = ctx.runner.monotonic_ms() + ctx.record.scenario.deadlines.build_seconds * 1000;
    enter_substage(ctx, Some("app_launch"));
    // A running copy would keep its own screen state; the stop leaves the app's data in place.
    let stopped = ctx.runner.run(&android::force_stop_spec(
        &adb,
        server_port,
        &serial,
        &app_id,
    ));
    if !stopped.ok() {
        return Err(Failure::new(
            "launch",
            FailureCode::CoreRefused,
            format!(
                "adb could not stop {app_id} before its launch: {}",
                stopped.summary()
            ),
            "check that the emulator answers adb, then re-run",
        ));
    }
    let launch = android::launcher_launch_spec(&adb, server_port, &serial, &app_id);
    let mut attempts = 0;
    let mut proven = false;
    let launched = run_launch_command(ctx, &launch, deadline, &mut attempts, &mut |ctx| {
        proven = android_app_running(ctx, &adb, server_port, &serial, &app_id);
        proven
    })?;
    if !launched.ok() && !proven {
        let load = launched.timed_out.then(crate::core::host_load_1m).flatten();
        return Err(launch_failure(
            "installed app launch",
            &launched,
            load,
            attempts,
            &ctx.record.run_id,
        ));
    }
    let window = ctx.runner.monotonic_ms() + ANDROID_INSTALLED_START_PROOF_MS;
    while !proven {
        ensure_running(ctx.runner, "launch")?;
        proven = android_app_running(ctx, &adb, server_port, &serial, &app_id);
        if !proven && ctx.runner.monotonic_ms() >= window.min(deadline) {
            return Err(Failure::new(
                "launch",
                FailureCode::CoreRefused,
                format!("the installed {app_id} did not start: no process within {} s of its launcher start", ANDROID_INSTALLED_START_PROOF_MS / 1000),
                "start the app by hand on the emulator and check that it stays open, then re-run",
            ));
        }
        if !proven {
            ctx.runner.sleep(std::time::Duration::from_millis(500));
        }
    }
    enter_substage(ctx, None);
    Ok(apk_sha256)
}

// The identity launch_installed_app returned, read again now; None when the app or its file cannot be read.
pub(crate) fn installed_app_identity(ctx: &mut Ctx) -> Option<String> {
    let app_id = ctx.record.candidate.app_id.clone();
    if ctx.record.resources.borrowed_android().is_some() {
        let (adb, serial, server_port) = ctx.record.resources.adb_endpoint()?;
        let apk = installed_android_apk(ctx.runner, &adb, server_port, &serial, &app_id).ok()?;
        return android_apk_sha256(ctx.runner, &adb, server_port, &serial, &apk);
    }
    let udid = ctx.record.resources.ios_simulator.as_ref()?.udid.clone();
    installed_js_sha256(ctx.runner, &udid, &app_id)
}

pub(crate) fn installed_bundle_path(
    runner: &mut dyn Runner,
    udid: &str,
    app_id: &str,
) -> Option<PathBuf> {
    let container = runner.run(&ios::app_container_spec(udid, app_id));
    let path = container.stdout.trim();
    (container.ok() && !path.is_empty()).then(|| PathBuf::from(path))
}

pub(crate) fn embedded_js_bundle(bundle: &Path) -> Option<PathBuf> {
    let js = bundle.join("main.jsbundle");
    std::fs::symlink_metadata(&js)
        .is_ok_and(|meta| meta.is_file())
        .then_some(js)
}

fn installed_js_sha256(runner: &mut dyn Runner, udid: &str, app_id: &str) -> Option<String> {
    let bundle = installed_bundle_path(runner, udid, app_id)?;
    file_sha256(&bundle.join("main.jsbundle"))
}

fn file_sha256(path: &Path) -> Option<String> {
    std::fs::read(path)
        .ok()
        .map(|bytes| candidate::sha256_hex(&bytes))
}
