// The physical-iPhone branch of `qaren check --installed-app`: QaReN borrows the phone to read the
// app already installed on it, and never installs, replaces or terminates that app.
use super::RunRequest;
use crate::adapters::ios_device::{self, AppRead};
use crate::config::CheckConfig;
use crate::core::{CorePhysical, NATIVE_RUNNER_ROOT_ENV, QAREN_ROOT_ENV};
use crate::exec::Runner;
use crate::failure::{Failure, FailureCode};
use crate::ios_target::{
    DeveloperInstall, IdentityReread, InstallIdentity, PhysicalIphone, RunnerProducts, TeamId,
};
use crate::required_app::RequiredApp;
use crate::runrecord::{IosPhysicalResource, RunnerProductObservation};

fn unsupported(detail: &str, next: &str) -> Failure {
    Failure::new(
        "preflight",
        FailureCode::InstalledAppUnsupported,
        detail,
        next,
    )
}

// Returned before any device command, so a refusal never follows a change to the phone.
pub(super) fn refuse_pairs(req: &RunRequest) -> Result<(), Failure> {
    if req.pr.is_some() {
        return Err(unsupported(
            "qaren pr builds and installs the pull request, and QaReN never installs an app on a physical iPhone",
            "run qaren pr on a simulator; on the iPhone, install the build yourself and run qaren check --installed-app",
        ));
    }
    if !req.installed_app {
        return Err(unsupported(
            "a physical iPhone is supported only in installed-app mode: QaReN never builds or installs an app on it",
            "add --installed-app to test the app already installed on the iPhone, or pass a simulator UDID",
        ));
    }
    for (set, flag) in [
        (req.fresh_install, "--fresh-install"),
        (req.record, "--record"),
        (req.boot_device, "--boot-device"),
        (req.restart_device, "--restart-device"),
        (req.shutdown_device_on_exit, "--shutdown-device-on-exit"),
    ] {
        if set {
            return Err(unsupported(
                &format!("{flag} is not available on a physical iPhone: QaReN never removes the app, records the screen, or starts or stops the phone"),
                &format!("drop {flag}"),
            ));
        }
    }
    Ok(())
}

fn signing(detail: &str) -> Failure {
    Failure::new(
        "preflight",
        FailureCode::IosRunnerSigningFailed,
        detail,
        "pass --team or set ios.device.team",
    )
}

// The flag wins over the config. Read from the config file alone; no device or keychain is consulted.
pub(super) fn resolve_team(
    flag: Option<&str>,
    config: &CheckConfig,
) -> Result<(TeamId, RunnerProducts), Failure> {
    let configured = config
        .ios
        .as_ref()
        .and_then(|ios| ios.device.as_ref())
        .and_then(|device| device.team.as_deref());
    let Some(raw) = flag.or(configured) else {
        return Err(signing(
            "a physical iPhone needs the Apple development team that signs QaReN's runner",
        ));
    };
    let team = TeamId::parse(raw).ok_or_else(|| {
        signing("the team id must be 10 uppercase letters or digits, as Xcode shows it")
    })?;
    let products = RunnerProducts::for_team(&team);
    if products.collides_with(&config.app_id) {
        return Err(unsupported(
            "the app under test has the bundle id of QaReN's own runner for this team",
            "check app_id in the QaReN config; QaReN does not test its own runner",
        ));
    }
    Ok((team, products))
}

// The phone and the app as admission proved them, before the lease and before anything is installed.
pub(crate) struct Admitted {
    pub(crate) iphone: PhysicalIphone,
    team: TeamId,
    products: RunnerProducts,
    identity: InstallIdentity,
}

impl Admitted {
    pub(crate) fn resource(
        &self,
        runner: &dyn Runner,
        runtime_dir: &std::path::Path,
        core_dir: &std::path::Path,
    ) -> IosPhysicalResource {
        // The core resolves a relative runtime or override from its own working folder.
        let override_root = |name| {
            runner
                .env_var_os(name)
                .filter(|value| !value.is_empty())
                .map(|value| core_dir.join(value))
        };
        IosPhysicalResource {
            hardware_udid: self.iphone.hardware_udid.clone(),
            coredevice_id: self.iphone.coredevice_id.clone(),
            team: self.team.as_str().to_string(),
            runner_bundle_ids: self.products.ids(),
            model: self.iphone.product_type.clone(),
            os_version: self.iphone.os_version.clone(),
            // Read right before the core that deploys the runner starts; empty means nothing deployed.
            pre_deploy: Vec::new(),
            app_pid: None,
            app_identity_sha256: self.identity.digest(),
            app_version: self.identity.version.clone(),
            app_build: self.identity.build.clone(),
            app_developer_install: DeveloperInstall::from(self.identity.built_by_developer),
            app_identity: None,
            retired: false,
            runner_runtime: Some(core_dir.join(runtime_dir)),
            native_runner_root: override_root(NATIVE_RUNNER_ROOT_ENV),
            qaren_root: override_root(QAREN_ROOT_ENV),
            runner_log_owed: false,
        }
    }

    pub(crate) fn core_target(&self, app_pid: u32) -> CorePhysical {
        CorePhysical {
            hardware_udid: self.iphone.hardware_udid.clone(),
            coredevice_id: self.iphone.coredevice_id.clone(),
            tunnel_address: self.iphone.tunnel_address.clone(),
            team_id: self.team.as_str().to_string(),
            runner_bundle_id: self.products.host.clone(),
            app_pid,
        }
    }

    pub(crate) fn identity(&self) -> &InstallIdentity {
        &self.identity
    }
}

fn state_unknown(detail: &str) -> Failure {
    Failure::new(
        "preflight",
        FailureCode::IosDeviceStateUnknown,
        detail,
        "keep the iPhone connected and unlocked, check `xcrun devicectl list devices`, then re-run",
    )
}

pub(super) fn admit(
    runner: &mut dyn Runner,
    hardware_udid: &str,
    team: TeamId,
    products: RunnerProducts,
    app_id: &str,
    required: Option<&RequiredApp>,
) -> Result<Admitted, Failure> {
    let iphone = ios_device::admit(runner, hardware_udid)?;
    let identity = match ios_device::read_app(runner, &iphone.coredevice_id, app_id) {
        AppRead::Present(identity) => identity,
        AppRead::Absent => {
            return Err(Failure::new(
                "preflight",
                FailureCode::InstalledAppMissing,
                format!("{app_id} is not installed on the iPhone; installed-app mode tests an app that is already installed and never installs one"),
                "install the build you want to test on the iPhone, then re-run",
            ))
        }
        AppRead::Unreadable => {
            return Err(state_unknown(
                "the installed apps on the iPhone could not be read",
            ))
        }
    };
    if let Some(required) = required {
        required.admit("preflight", app_id, &identity.version, &identity.build)?;
    }
    foreign_driver(runner, &iphone)?;
    Ok(Admitted {
        iphone,
        team,
        products,
        identity,
    })
}

// The last look before the core deploys QaReN's runner: no other driver on the phone, and each
// runner product as the phone holds it now. A product present here is not this run's install, so
// cleanup never removes it.
pub(super) fn pre_deploy(
    runner: &mut dyn Runner,
    admitted: &Admitted,
) -> Result<Vec<RunnerProductObservation>, Failure> {
    foreign_driver(runner, &admitted.iphone)?;
    admitted
        .products
        .ids()
        .into_iter()
        .map(|bundle_id| {
            match ios_device::read_app(runner, &admitted.iphone.coredevice_id, &bundle_id) {
                AppRead::Present(product) => Ok(RunnerProductObservation {
                    bundle_id,
                    present: true,
                    url_sha256: Some(crate::candidate::sha256_hex(product.url.as_bytes())),
                }),
                AppRead::Absent => Ok(RunnerProductObservation {
                    bundle_id,
                    present: false,
                    url_sha256: None,
                }),
                // Without this reading no later uninstall could be proven to touch only what this run installed.
                AppRead::Unreadable => Err(state_unknown(
                    "QaReN could not read whether its own runner is already installed on the iPhone",
                )),
            }
        })
        .collect()
}

#[derive(serde::Deserialize)]
struct RunnerBuildLine {
    status: String,
    #[serde(default)]
    code: Option<String>,
    #[serde(default)]
    detail: Option<String>,
    #[serde(default)]
    next: Option<String>,
}

fn runner_build_failed(detail: String, next: &str) -> Failure {
    Failure::new("runner_build", FailureCode::BuildFailed, detail, next)
}

// Builds or reuses the team's signed runner before the app is launched and before the session core
// starts. Nothing here touches the phone: the build targets a generic iOS device.
pub(super) fn build_runner(
    ctx: &mut crate::commands::prepare::Ctx,
    node: &std::path::Path,
    runtime_dir: &std::path::Path,
    admitted: &Admitted,
) -> Result<(), Failure> {
    crate::cancel::ensure_running(ctx.runner, "runner_build")?;
    let limit = ctx.record.scenario.deadlines.build_seconds;
    let spec = crate::core::iphone_runner_build_spec(
        node,
        runtime_dir,
        admitted.team.as_str(),
        &admitted.products.host,
        limit,
    );
    let out = ctx.runner.run(&spec);
    crate::cancel::ensure_running(ctx.runner, "runner_build")?;
    if out.timed_out {
        return Err(runner_build_failed(
            format!("QaReN's iPhone runner build did not finish within deadlines.build_seconds ({limit} s)"),
            &format!("set deadlines.build_seconds above {limit} in the QaReN config, then re-run"),
        ));
    }
    let line = out
        .stdout
        .lines()
        .rev()
        .find(|line| !line.trim().is_empty())
        .and_then(|line| serde_json::from_str::<RunnerBuildLine>(line).ok());
    match (out.exit_code, line) {
        (Some(0), Some(line)) if matches!(line.status.as_str(), "built" | "reused") => {
            ctx.notes
                .push(("iphone_runner_build".to_string(), line.status));
            Ok(())
        }
        (Some(4), Some(RunnerBuildLine { status, code: Some(code), detail: Some(detail), next: Some(next) }))
            if status == "refused" && code == "IOS_RUNNER_SIGNING_FAILED" =>
        {
            Err(Failure::new("runner_build", FailureCode::IosRunnerSigningFailed, detail, next))
        }
        (exit, line) => Err(runner_build_failed(
            line.and_then(|line| line.detail).unwrap_or_else(|| {
                format!(
                    "QaReN's iPhone runner build ended without a result (exit={})",
                    exit.map_or("signal".to_string(), |code| code.to_string())
                )
            }),
            "check that this Mac's Xcode can build for iOS devices (the iOS platform is installed under Xcode > Settings > Components), then re-run",
        )),
    }
}

fn busy(detail: &str) -> Failure {
    Failure::new(
        "preflight",
        FailureCode::DeviceBusy,
        detail,
        "stop the other UI test or automation driving this iPhone (Xcode, Appium, another QaReN run), then re-run",
    )
}

// Another UI driver on the phone or an xcodebuild driving it from this Mac owns the phone's UI;
// QaReN never stops either.
pub(crate) fn foreign_driver(
    runner: &mut dyn Runner,
    iphone: &PhysicalIphone,
) -> Result<(), Failure> {
    let Some(processes) = ios_device::read_processes(runner, &iphone.coredevice_id) else {
        return Err(state_unknown(
            "the iPhone's running processes could not be read",
        ));
    };
    if processes.iter().any(ios_device::is_foreign_driver) {
        return Err(busy(
            "a UI test runner or WebDriverAgent is already running on the iPhone",
        ));
    }
    let host = runner.run(&ios_device::host_processes_spec());
    if !host.ok() {
        return Err(busy(
            "QaReN could not prove that no xcodebuild on this Mac is driving the iPhone",
        ));
    }
    if ios_device::host_drives(&host.stdout, &iphone.hardware_udid) {
        return Err(busy(
            "an xcodebuild test run on this Mac is already driving the iPhone",
        ));
    }
    Ok(())
}

// The lease is never reclaimed on a phone: a dead holder's cleanup could uninstall products or stop
// a driver another person started. The lock path names the device, so the detail leaves it out.
pub(super) fn lease_busy(holder_run: Option<&str>) -> Failure {
    Failure::new(
        "lease",
        FailureCode::DeviceBusy,
        match holder_run {
            Some(run) => format!("another QaReN run ({run}) holds this iPhone's device lease"),
            None => "another QaReN run holds this iPhone's device lease".to_string(),
        },
        match holder_run {
            Some(run) => format!("wait for that run to finish, or run qaren cleanup {run} --json if it has ended, then re-run"),
            None => "wait for the other run to finish, then re-run".to_string(),
        },
    )
}

fn unproven(detail: &str) -> Failure {
    Failure::new(
        "launch",
        FailureCode::IosAppProcessUnproven,
        detail,
        "open the app on the iPhone by hand, check that it stays open, then re-run",
    )
}

// One decision: reuse the app's running process, or launch it once and prove the launched pid
// runs from the install. Never terminates an existing instance.
pub(crate) fn launch_decision(
    runner: &mut dyn Runner,
    admitted: &Admitted,
    app_id: &str,
) -> Result<(u32, &'static str), Failure> {
    let coredevice = &admitted.iphone.coredevice_id;
    let url = &admitted.identity.url;
    let Some(processes) = ios_device::read_processes(runner, coredevice) else {
        return Err(unproven(
            "the iPhone's running processes could not be read, so QaReN could not tell whether the app is running",
        ));
    };
    if let Some(running) = processes
        .iter()
        .find(|p| ios_device::is_main_executable_of(p, url))
    {
        return Ok((running.pid, "reused"));
    }
    let Some(pid) = ios_device::launch(runner, coredevice, app_id) else {
        return Err(unproven("the app could not be launched on the iPhone"));
    };
    let confirmed = ios_device::read_processes(runner, coredevice).is_some_and(|processes| {
        processes
            .iter()
            .any(|p| p.pid == pid && ios_device::is_main_executable_of(p, url))
    });
    if !confirmed {
        return Err(unproven(
            "the launched app process was not found running from the installed app",
        ));
    }
    Ok((pid, "launched"))
}

pub(crate) fn reread_identity(
    runner: &mut dyn Runner,
    phone: &IosPhysicalResource,
    app_id: &str,
) -> IdentityReread {
    match ios_device::read_app(runner, &phone.coredevice_id, app_id) {
        AppRead::Present(now) => IdentityReread::judge(&phone.app_identity_sha256, Some(&now)),
        // Proven gone is a change to the app under test, not a failed read.
        AppRead::Absent => IdentityReread::Changed,
        AppRead::Unreadable => IdentityReread::Unreadable,
    }
}

// Records the pid before the core starts, so the runner attaches to that process alone.
pub(super) fn launch(
    ctx: &mut crate::commands::prepare::Ctx,
    admitted: &Admitted,
    app_id: &str,
) -> Result<(), Failure> {
    crate::cancel::ensure_running(ctx.runner, "launch")?;
    let (pid, how) = launch_decision(ctx.runner, admitted, app_id)?;
    if let Some(phone) = ctx.record.resources.ios_physical.as_mut() {
        phone.app_pid = Some(pid);
    }
    ctx.save()?;
    let identity = admitted.identity();
    ctx.notes.extend([
        ("app_source".to_string(), "installed".to_string()),
        (
            "installed_app_version".to_string(),
            identity.version.clone(),
        ),
        ("installed_app_build".to_string(), identity.build.clone()),
        ("installed_app_launch".to_string(), how.to_string()),
        (
            "source_proof".to_string(),
            "none: the installed app is not proven to come from this checkout".to_string(),
        ),
    ]);
    Ok(())
}
