// CoreDevice (`xcrun devicectl`) for a physical iPhone. Every call prints JSON on stdout; the
// `properties` schema is read first and the deprecated keys only when it is absent.
use crate::exec::{CmdSpec, Runner};
use crate::failure::{Failure, FailureCode};
use crate::ios_target::{InstallIdentity, PhysicalIphone};
use serde_json::Value;
use std::time::Duration;

const DEVICECTL_SECONDS: u64 = 30;
// CoreDevice brings a tunnel up within seconds of an unlock; a phone still connecting after
// this is waiting on its owner.
const CONNECTING_WAIT_MS: u64 = 10_000;

fn devicectl(label: &str, args: &[&str]) -> CmdSpec {
    let mut all = vec!["devicectl"];
    all.extend_from_slice(args);
    all.extend_from_slice(&["--json-output", "-", "-q"]);
    CmdSpec::new(label, "xcrun", &all, DEVICECTL_SECONDS)
}

pub fn list_devices_spec() -> CmdSpec {
    devicectl("devicectl-list", &["list", "devices"])
}

pub fn lock_state_spec(coredevice_id: &str) -> CmdSpec {
    devicectl(
        "devicectl-lock-state",
        &["device", "info", "lockState", "--device", coredevice_id],
    )
}

pub fn apps_spec(coredevice_id: &str, bundle_id: &str) -> CmdSpec {
    devicectl(
        "devicectl-apps",
        &[
            "device",
            "info",
            "apps",
            "--device",
            coredevice_id,
            "--include-all-apps",
            "--bundle-id",
            bundle_id,
        ],
    )
}

pub fn processes_spec(coredevice_id: &str) -> CmdSpec {
    devicectl(
        "devicectl-processes",
        &["device", "info", "processes", "--device", coredevice_id],
    )
}

// Never `--terminate-existing`: a running app under test is the owner's, and is reused instead.
pub fn launch_spec(coredevice_id: &str, bundle_id: &str) -> CmdSpec {
    devicectl(
        "devicectl-launch",
        &[
            "device",
            "process",
            "launch",
            "--device",
            coredevice_id,
            "--activate",
            bundle_id,
        ],
    )
}

pub fn uninstall_spec(coredevice_id: &str, bundle_id: &str) -> CmdSpec {
    devicectl(
        "devicectl-uninstall",
        &[
            "device",
            "uninstall",
            "app",
            "--device",
            coredevice_id,
            bundle_id,
        ],
    )
}

pub fn host_processes_spec() -> CmdSpec {
    CmdSpec::new(
        "iphone-host-drivers",
        "ps",
        &["-ww", "-axo", "pid=,command="],
        10,
    )
}

fn result(stdout: &str) -> Option<Value> {
    serde_json::from_str::<Value>(stdout)
        .ok()?
        .get("result")
        .cloned()
}

fn text<'a>(value: &'a Value, path: &[&str]) -> Option<&'a str> {
    path.iter()
        .try_fold(value, |v, key| v.get(key))?
        .as_str()
        .filter(|s| !s.is_empty())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Connection {
    Connected,
    Connecting,
    Other,
}

// One inventory entry, as either schema states it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ListedDevice {
    pub coredevice_id: String,
    pub hardware_udid: String,
    pub platform: Option<String>,
    pub device_type: Option<String>,
    pub reality: Option<String>,
    pub product_type: Option<String>,
    pub os_version: Option<String>,
    pub pairing: Option<String>,
    pub connection: Connection,
    pub transport: Option<String>,
    pub tunnel_address: Option<String>,
    pub developer_mode: Option<bool>,
}

fn parse_listed(device: &Value) -> Option<ListedDevice> {
    let new = |path: &[&str]| {
        let mut full = vec!["properties"];
        full.extend_from_slice(path);
        text(device, &full).map(str::to_string)
    };
    let old = |path: &[&str]| text(device, path).map(str::to_string);
    let either = |n: &[&str], o: &[&str]| new(n).or_else(|| old(o));
    let hardware_udid = either(&["hardware", "udid"], &["hardwareProperties", "udid"])?;
    let state = either(
        &["connection", "state"],
        &["connectionProperties", "tunnelState"],
    );
    let developer_mode = match device.pointer("/properties/state/developerModeStatus") {
        Some(Value::Object(status)) => Some(status.contains_key("enabled")),
        _ => text(device, &["deviceProperties", "developerModeStatus"]).map(|s| s == "enabled"),
    };
    Some(ListedDevice {
        coredevice_id: old(&["identifier"])?,
        hardware_udid: hardware_udid.to_ascii_uppercase(),
        platform: either(
            &["hardware", "platform"],
            &["hardwareProperties", "platform"],
        ),
        device_type: either(
            &["hardware", "deviceType"],
            &["hardwareProperties", "deviceType"],
        ),
        reality: either(&["hardware", "reality"], &["hardwareProperties", "reality"]),
        product_type: either(
            &["hardware", "productType"],
            &["hardwareProperties", "productType"],
        ),
        os_version: new(&["software", "osVersionNumber", "stringValue"])
            .or_else(|| old(&["deviceProperties", "osVersionNumber"])),
        pairing: either(
            &["connection", "pairingState"],
            &["connectionProperties", "pairingState"],
        ),
        connection: match state.as_deref() {
            Some("connected") => Connection::Connected,
            Some("connecting") => Connection::Connecting,
            _ => Connection::Other,
        },
        transport: either(
            &["connection", "transportType"],
            &["connectionProperties", "transportType"],
        )
        .filter(|t| t != "none"),
        tunnel_address: either(
            &["connection", "tunnelIPAddressString"],
            &["connectionProperties", "tunnelIPAddress"],
        ),
        developer_mode,
    })
}

// None when the inventory is unreadable or no entry parses under either schema.
pub fn parse_devices(stdout: &str) -> Option<Vec<ListedDevice>> {
    let devices = result(stdout)?.get("devices")?.as_array()?.clone();
    let parsed: Vec<ListedDevice> = devices.iter().filter_map(parse_listed).collect();
    (devices.is_empty() || !parsed.is_empty()).then_some(parsed)
}

// Some(true) when a passcode is needed now; None when CoreDevice did not say.
pub fn parse_passcode_required(stdout: &str) -> Option<bool> {
    result(stdout)?.get("passcodeRequired")?.as_bool()
}

pub fn parse_app(stdout: &str, bundle_id: &str) -> Option<Option<InstallIdentity>> {
    let apps = result(stdout)?.get("apps")?.as_array()?.clone();
    let Some(app) = apps
        .iter()
        .find(|app| text(app, &["bundleIdentifier"]) == Some(bundle_id))
    else {
        return Some(None);
    };
    Some(Some(InstallIdentity {
        bundle_id: bundle_id.to_string(),
        version: text(app, &["version"])?.to_string(),
        build: text(app, &["bundleVersion"])?.to_string(),
        url: text(app, &["url"])?.to_string(),
        built_by_developer: app.get("builtByDeveloper").and_then(Value::as_bool),
    }))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeviceProcess {
    pub pid: u32,
    pub executable: String,
}

pub fn parse_processes(stdout: &str) -> Option<Vec<DeviceProcess>> {
    result(stdout)?
        .get("runningProcesses")?
        .as_array()?
        .iter()
        .map(|p| {
            Some(DeviceProcess {
                pid: u32::try_from(p.get("processIdentifier")?.as_u64()?).ok()?,
                executable: p.get("executable")?.as_str()?.to_string(),
            })
        })
        .collect()
}

pub fn parse_launched_pid(stdout: &str) -> Option<u32> {
    u32::try_from(
        result(stdout)?
            .pointer("/process/processIdentifier")?
            .as_u64()?,
    )
    .ok()
    .filter(|pid| *pid > 0)
}

// The path below the bundle at `url`; the trailing slash keeps `A.app` from matching `A.app2`.
fn below<'a>(process: &'a DeviceProcess, url: &str) -> Option<&'a str> {
    let bundle = url.strip_suffix('/').unwrap_or(url);
    process
        .executable
        .strip_prefix(bundle)?
        .strip_prefix('/')
        .filter(|rest| !rest.is_empty())
}

// Any executable of the bundle, its extensions and plug-ins included.
pub fn runs_inside(process: &DeviceProcess, url: &str) -> bool {
    below(process, url).is_some()
}

// The app itself: its executable sits at the bundle's top level, unlike an extension's.
pub fn is_main_executable_of(process: &DeviceProcess, url: &str) -> bool {
    below(process, url).is_some_and(|rest| !rest.contains('/'))
}

// Any UI-test runner or WebDriverAgent: another driver already owns the phone's UI.
pub fn is_foreign_driver(process: &DeviceProcess) -> bool {
    process.executable.contains(".xctrunner/")
        || process.executable.contains("WebDriverAgentRunner")
}

// A host xcodebuild driving this phone's tests, by its argv alone.
pub fn host_drives(ps_output: &str, hardware_udid: &str) -> bool {
    ps_output.lines().any(|line| {
        line.contains("xcodebuild")
            && line.contains("test-without-building")
            && line.contains(hardware_udid)
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AppRead {
    Present(InstallIdentity),
    Absent,
    Unreadable,
}

pub fn read_app(runner: &mut dyn Runner, coredevice_id: &str, bundle_id: &str) -> AppRead {
    let out = runner.run(&apps_spec(coredevice_id, bundle_id));
    if !out.ok() {
        return AppRead::Unreadable;
    }
    match parse_app(&out.stdout, bundle_id) {
        Some(Some(identity)) => AppRead::Present(identity),
        Some(None) => AppRead::Absent,
        None => AppRead::Unreadable,
    }
}

pub fn read_processes(runner: &mut dyn Runner, coredevice_id: &str) -> Option<Vec<DeviceProcess>> {
    let out = runner.run(&processes_spec(coredevice_id));
    out.ok().then(|| parse_processes(&out.stdout)).flatten()
}

pub fn launch(runner: &mut dyn Runner, coredevice_id: &str, bundle_id: &str) -> Option<u32> {
    let out = runner.run(&launch_spec(coredevice_id, bundle_id));
    out.ok().then(|| parse_launched_pid(&out.stdout)).flatten()
}

pub fn uninstall(runner: &mut dyn Runner, coredevice_id: &str, bundle_id: &str) -> bool {
    runner.run(&uninstall_spec(coredevice_id, bundle_id)).ok()
}

fn refusal(code: FailureCode, detail: &str, next: &str) -> Failure {
    Failure::new("preflight", code, detail, next)
}

fn state_unknown(detail: &str) -> Failure {
    refusal(
        FailureCode::IosDeviceStateUnknown,
        detail,
        "check that Xcode's command line tools work (`xcrun devicectl list devices`), keep the iPhone connected and unlocked, then re-run",
    )
}

const CABLE: &str =
    "connect the iPhone directly to the Mac with a data cable, unlock it, then rerun";

enum Verdict {
    Admitted(ListedDevice),
    Connecting,
    // Paired and reachable over a transport, but CoreDevice has no tunnel open yet.
    Idle(String),
    Refused(Failure),
}

fn judge(stdout: Option<&str>, hardware_udid: &str) -> Verdict {
    let Some(devices) = stdout.and_then(parse_devices) else {
        return Verdict::Refused(state_unknown("CoreDevice's device list could not be read"));
    };
    let Some(device) = devices
        .into_iter()
        .find(|d| d.hardware_udid == hardware_udid)
    else {
        return Verdict::Refused(refusal(
            FailureCode::IosDeviceNotFound,
            "no paired device with this UDID is known to CoreDevice on this Mac",
            "check the UDID with `xcrun devicectl list devices`, connect and unlock the iPhone, then re-run",
        ));
    };
    if device.platform.as_deref() != Some("iOS")
        || device.device_type.as_deref() != Some("iPhone")
        || device.reality.as_deref().is_some_and(|r| r != "physical")
    {
        return Verdict::Refused(refusal(
            FailureCode::InstalledAppUnsupported,
            "this device is not a physical iPhone; installed-app mode on hardware supports iPhones only",
            "pass the UDID of a physical iPhone, or a simulator UDID",
        ));
    }
    if device.pairing.as_deref() != Some("paired") {
        return Verdict::Refused(refusal(
            FailureCode::IosDeviceUnpaired,
            "this Mac is not paired with the iPhone",
            "connect the iPhone with a cable, unlock it and tap Trust on the iPhone, then re-run",
        ));
    }
    // Only a cable is supported: a phone reached over the network is refused before any request
    // could open its tunnel.
    if device.transport.as_deref().is_some_and(|t| t != "wired") {
        return Verdict::Refused(refusal(
            FailureCode::IosDeviceUnavailable,
            "the iPhone is reached over the network, not by cable",
            CABLE,
        ));
    }
    let wired = device.transport.is_some();
    match device.connection {
        Connection::Connected if wired => {}
        Connection::Connecting => return Verdict::Connecting,
        Connection::Other if wired => return Verdict::Idle(device.coredevice_id),
        Connection::Connected | Connection::Other => {
            return Verdict::Refused(refusal(
                FailureCode::IosDeviceUnavailable,
                "the iPhone has no connection to this Mac",
                CABLE,
            ))
        }
    }
    match device.developer_mode {
        Some(true) => {}
        Some(false) => {
            return Verdict::Refused(refusal(
                FailureCode::IosDeveloperModeOff,
                "Developer Mode is off on the iPhone",
                "turn on Developer Mode in Settings > Privacy & Security on the iPhone, restart it when asked, then re-run",
            ))
        }
        None => {
            return Verdict::Refused(state_unknown(
                "CoreDevice did not say whether Developer Mode is on",
            ))
        }
    }
    Verdict::Admitted(device)
}

// Admission order: inventory, kind, pairing, connection, Developer Mode, lock, tunnel. No step
// changes the phone.
pub fn admit(runner: &mut dyn Runner, hardware_udid: &str) -> Result<PhysicalIphone, Failure> {
    let started = runner.monotonic_ms();
    let mut woken = false;
    let device = loop {
        let out = runner.run(&list_devices_spec());
        let stdout = out.ok().then_some(out.stdout.as_str());
        match judge(stdout, hardware_udid) {
            Verdict::Admitted(device) => break device,
            Verdict::Refused(failure) => return Err(failure),
            // CoreDevice closes an unused tunnel and opens it only for a device request; the
            // lock-state read is such a request, read-only, and works on a locked phone.
            Verdict::Idle(coredevice_id) if !woken => {
                woken = true;
                runner.run(&lock_state_spec(&coredevice_id));
            }
            Verdict::Idle(_)
                if runner.monotonic_ms().saturating_sub(started) < CONNECTING_WAIT_MS =>
            {
                runner.sleep(Duration::from_secs(1));
            }
            Verdict::Idle(_) => {
                return Err(refusal(
                    FailureCode::IosDeviceUnavailable,
                    "the iPhone is not connected to this Mac",
                    CABLE,
                ))
            }
            Verdict::Connecting
                if runner.monotonic_ms().saturating_sub(started) < CONNECTING_WAIT_MS =>
            {
                runner.sleep(Duration::from_secs(1));
            }
            Verdict::Connecting => {
                return Err(refusal(
                    FailureCode::IosDeviceUnavailable,
                    "the iPhone was still connecting to this Mac after 10 s",
                    "unlock the iPhone and wait until Xcode shows it connected, then rerun",
                ))
            }
        }
    };
    let lock = runner.run(&lock_state_spec(&device.coredevice_id));
    match lock
        .ok()
        .then(|| parse_passcode_required(&lock.stdout))
        .flatten()
    {
        Some(false) => {}
        Some(true) => {
            return Err(refusal(
                FailureCode::IosDeviceLocked,
                "the iPhone is locked",
                "unlock the iPhone and keep it unlocked, then re-run",
            ))
        }
        None => return Err(state_unknown("the iPhone's lock state could not be read")),
    }
    let Some(tunnel_address) = device.tunnel_address.clone() else {
        return Err(refusal(
            FailureCode::IosDeviceUnavailable,
            "the iPhone is connected but CoreDevice reports no tunnel address",
            CABLE,
        ));
    };
    Ok(PhysicalIphone {
        hardware_udid: device.hardware_udid,
        coredevice_id: device.coredevice_id,
        product_type: device.product_type.unwrap_or_else(|| "unknown".into()),
        os_version: device.os_version.unwrap_or_else(|| "unknown".into()),
        tunnel_address,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::exec::{CmdOutput, MockRunner};

    const LIST: &str = include_str!("../../tests/fixtures/devicectl/list-devices.json");
    const LIST_OLD: &str =
        include_str!("../../tests/fixtures/devicectl/list-devices-deprecated-keys.json");
    const LOCK: &str = include_str!("../../tests/fixtures/devicectl/lock-state.json");
    const APPS: &str = include_str!("../../tests/fixtures/devicectl/apps-installed.json");
    const LAUNCH: &str = include_str!("../../tests/fixtures/devicectl/launch.json");
    const PROCS: &str = include_str!("../../tests/fixtures/devicectl/processes.json");
    const UDID: &str = "00008130-0000000000000001";
    const COREDEVICE: &str = "11111111-2222-3333-4444-555555555555";

    fn iphone(list: &str) -> ListedDevice {
        parse_devices(list)
            .unwrap()
            .into_iter()
            .find(|d| d.hardware_udid == UDID)
            .unwrap()
    }

    #[test]
    fn both_schemas_read_the_same_iphone() {
        let new = iphone(LIST);
        let old = iphone(LIST_OLD);
        for d in [&new, &old] {
            assert_eq!(d.coredevice_id, COREDEVICE);
            assert_eq!(d.platform.as_deref(), Some("iOS"));
            assert_eq!(d.device_type.as_deref(), Some("iPhone"));
            assert_eq!(d.product_type.as_deref(), Some("iPhone16,2"));
            assert_eq!(d.os_version.as_deref(), Some("27.2.1"));
            assert_eq!(d.pairing.as_deref(), Some("paired"));
            assert_eq!(d.connection, Connection::Connected);
            assert_eq!(d.transport.as_deref(), Some("wired"));
            assert_eq!(d.tunnel_address.as_deref(), Some("fd00::1"));
            assert_eq!(d.developer_mode, Some(true));
        }
        let watch = parse_devices(LIST)
            .unwrap()
            .into_iter()
            .find(|d| d.hardware_udid != UDID)
            .unwrap();
        assert_eq!(watch.device_type.as_deref(), Some("appleWatch"));
        assert_eq!(watch.developer_mode, Some(false));
        assert_eq!(watch.connection, Connection::Other);
    }

    #[test]
    fn an_unreadable_inventory_is_refused_as_unknown() {
        assert!(parse_devices("not json").is_none());
        assert!(parse_devices(r#"{"result":{"devices":[{"identifier":"x"}]}}"#).is_none());
        assert_eq!(
            parse_devices(r#"{"result":{"devices":[]}}"#),
            Some(Vec::new())
        );
    }

    #[test]
    fn app_processes_and_launch_parse_from_fixtures() {
        let app = parse_app(APPS, "com.example.installed").unwrap().unwrap();
        assert_eq!(app.version, "19.9.0");
        assert_eq!(app.build, "272");
        assert_eq!(app.built_by_developer, Some(true));
        assert_eq!(parse_app(APPS, "com.example.other"), Some(None));
        let processes = parse_processes(PROCS).unwrap();
        let running: Vec<_> = processes
            .iter()
            .filter(|p| is_main_executable_of(p, &app.url))
            .collect();
        assert_eq!(running.len(), 1);
        assert_eq!(running[0].pid, 36623);
        assert!(!processes.iter().any(is_foreign_driver));
        assert_eq!(parse_launched_pid(LAUNCH), Some(36623));
        assert_eq!(parse_passcode_required(LOCK), Some(false));
    }

    #[test]
    fn a_bundle_url_matches_only_its_own_executables() {
        let p = |e: &str| DeviceProcess {
            pid: 1,
            executable: e.into(),
        };
        let url = "file:///A/Example.app/";
        assert!(is_main_executable_of(
            &p("file:///A/Example.app/Example"),
            url
        ));
        assert!(is_main_executable_of(
            &p("file:///A/Example.app/Example"),
            "file:///A/Example.app"
        ));
        assert!(!is_main_executable_of(
            &p("file:///A/Example.app2/Example"),
            url
        ));
        let extension = p("file:///A/Example.app/PlugIns/Widget.appex/Widget");
        assert!(!is_main_executable_of(&extension, url));
        assert!(runs_inside(&extension, url));
        assert!(!runs_inside(&p("file:///A/Example.app/"), url));
        assert!(is_foreign_driver(&p(
            "file:///B/Runner-Runner.app/PlugIns/X.xctrunner/X"
        )));
        assert!(is_foreign_driver(&p(
            "file:///B/WebDriverAgentRunner-Runner.app/W"
        )));
    }

    #[test]
    fn host_driver_needs_xcodebuild_test_without_building_and_the_udid() {
        let line = format!("123 xcodebuild test-without-building -destination id={UDID}");
        assert!(host_drives(&line, UDID));
        assert!(!host_drives("123 xcodebuild build-for-testing", UDID));
        assert!(!host_drives(
            "123 xcodebuild test-without-building -destination id=OTHER",
            UDID
        ));
    }

    #[test]
    fn devicectl_calls_name_the_coredevice_id_and_emit_json() {
        let spec = launch_spec(COREDEVICE, "com.example.installed");
        assert_eq!(
            spec.rendered(),
            format!("xcrun devicectl device process launch --device {COREDEVICE} --activate com.example.installed --json-output - -q")
        );
        assert!(!spec.rendered().contains("terminate"));
        assert!(uninstall_spec(COREDEVICE, "dev.qaren.runner.x")
            .rendered()
            .contains("device uninstall app --device"));
    }

    fn with(list: &str, edit: impl Fn(&mut Value)) -> String {
        let mut v: Value = serde_json::from_str(list).unwrap();
        for device in v["result"]["devices"].as_array_mut().unwrap() {
            if device["identifier"] == COREDEVICE {
                edit(device);
            }
        }
        v.to_string()
    }

    fn admit_with(list: &str, lock: Option<&str>) -> (Result<PhysicalIphone, Failure>, MockRunner) {
        let mut runner = MockRunner::new();
        runner.expect_run("devicectl list devices", CmdOutput::success(list));
        if let Some(lock) = lock {
            runner.expect_run("lockState", CmdOutput::success(lock));
        }
        let result = admit(&mut runner, UDID);
        (result, runner)
    }

    fn refused_code(list: &str, lock: Option<&str>) -> FailureCode {
        admit_with(list, lock).0.unwrap_err().code
    }

    #[test]
    fn a_ready_iphone_is_admitted_with_the_coredevice_id_for_later_calls() {
        let (admitted, runner) = admit_with(LIST, Some(LOCK));
        let iphone = admitted.unwrap();
        assert_eq!(iphone.coredevice_id, COREDEVICE);
        assert_eq!(iphone.hardware_udid, UDID);
        assert_eq!(iphone.tunnel_address, "fd00::1");
        assert_eq!(iphone.product_type, "iPhone16,2");
        assert!(runner.calls[1]
            .rendered()
            .contains(&format!("--device {COREDEVICE}")));
    }

    #[test]
    fn admission_refuses_in_order_with_typed_codes() {
        let mut runner = MockRunner::new();
        runner.expect_run("devicectl list devices", CmdOutput::failed(1, "boom"));
        assert_eq!(
            admit(&mut runner, UDID).unwrap_err().code,
            FailureCode::IosDeviceStateUnknown
        );
        let mut runner = MockRunner::new();
        runner.expect_run("devicectl list devices", CmdOutput::success(LIST));
        assert_eq!(
            admit(&mut runner, "00008130-00000000000000FF")
                .unwrap_err()
                .code,
            FailureCode::IosDeviceNotFound
        );
        let ipad = with(LIST, |d| {
            d["properties"]["hardware"]["deviceType"] = "iPad".into();
        });
        assert_eq!(
            refused_code(&ipad, None),
            FailureCode::InstalledAppUnsupported
        );
        let unpaired = with(LIST, |d| {
            d["properties"]["connection"]["pairingState"] = "unpaired".into();
        });
        assert_eq!(
            refused_code(&unpaired, None),
            FailureCode::IosDeviceUnpaired
        );
        let away = with(LIST, |d| {
            d["properties"]["connection"]["state"] = "disconnected".into();
            d["properties"]["connection"]
                .as_object_mut()
                .unwrap()
                .remove("transportType");
            d["connectionProperties"]["transportType"] = "none".into();
        });
        let failure = admit_with(&away, None).0.unwrap_err();
        assert_eq!(failure.code, FailureCode::IosDeviceUnavailable);
        assert_eq!(failure.next_action.to_string(), CABLE);
        let off = with(LIST, |d| {
            d["properties"]["state"]["developerModeStatus"] = serde_json::json!({"disabled":{}});
        });
        assert_eq!(refused_code(&off, None), FailureCode::IosDeveloperModeOff);
        let locked = LOCK.replace("\"passcodeRequired\": false", "\"passcodeRequired\": true");
        assert_eq!(
            refused_code(LIST, Some(&locked)),
            FailureCode::IosDeviceLocked
        );
        assert_eq!(
            refused_code(LIST, Some("{}")),
            FailureCode::IosDeviceStateUnknown
        );
        let no_tunnel = with(LIST, |d| {
            d["properties"]["connection"]
                .as_object_mut()
                .unwrap()
                .remove("tunnelIPAddressString");
            d["connectionProperties"]
                .as_object_mut()
                .unwrap()
                .remove("tunnelIPAddress");
        });
        assert_eq!(
            refused_code(&no_tunnel, Some(LOCK)),
            FailureCode::IosDeviceUnavailable
        );
    }

    #[test]
    fn a_connecting_iphone_is_reread_each_second_for_ten_seconds_then_refused() {
        let connecting = with(LIST, |d| {
            d["properties"]["connection"]["state"] = "connecting".into();
        });
        let mut runner = MockRunner::new();
        for _ in 0..11 {
            runner.expect_run("devicectl list devices", CmdOutput::success(&connecting));
        }
        let failure = admit(&mut runner, UDID).unwrap_err();
        assert_eq!(failure.code, FailureCode::IosDeviceUnavailable);
        assert!(failure.next_action.to_string().contains("unlock"));
        assert_eq!(runner.calls.len(), 11);

        let mut runner = MockRunner::new();
        runner.expect_run("devicectl list devices", CmdOutput::success(&connecting));
        runner.expect_run("devicectl list devices", CmdOutput::success(LIST));
        runner.expect_run("lockState", CmdOutput::success(LOCK));
        assert!(admit(&mut runner, UDID).is_ok());
    }

    fn idle(list: &str) -> String {
        with(list, |d| {
            d["properties"]["connection"]["state"] = "disconnected".into();
        })
    }

    #[test]
    fn a_wired_iphone_with_an_idle_tunnel_is_woken_by_one_lock_read_then_admitted() {
        let mut runner = MockRunner::new();
        runner.expect_run("devicectl list devices", CmdOutput::success(&idle(LIST)));
        runner.expect_run("lockState", CmdOutput::success(LOCK));
        runner.expect_run("devicectl list devices", CmdOutput::success(LIST));
        runner.expect_run("lockState", CmdOutput::success(LOCK));
        let iphone = admit(&mut runner, UDID).unwrap();
        assert_eq!(iphone.tunnel_address, "fd00::1");
        assert!(runner.calls[1]
            .rendered()
            .contains(&format!("lockState --device {COREDEVICE}")));
        assert_eq!(runner.calls.len(), 4);
    }

    #[test]
    fn a_locked_iphone_with_an_idle_tunnel_is_refused_as_locked() {
        let locked = LOCK.replace("\"passcodeRequired\": false", "\"passcodeRequired\": true");
        let mut runner = MockRunner::new();
        runner.expect_run("devicectl list devices", CmdOutput::success(&idle(LIST)));
        runner.expect_run("lockState", CmdOutput::success(&locked));
        runner.expect_run("devicectl list devices", CmdOutput::success(LIST));
        runner.expect_run("lockState", CmdOutput::success(&locked));
        assert_eq!(
            admit(&mut runner, UDID).unwrap_err().code,
            FailureCode::IosDeviceLocked
        );
    }

    #[test]
    fn an_iphone_on_the_network_is_refused_for_a_cable_without_opening_its_tunnel() {
        for state in ["connected", "disconnected"] {
            let network = with(LIST, |d| {
                d["properties"]["connection"]["state"] = state.into();
                d["properties"]["connection"]["transportType"] = "localNetwork".into();
                d["connectionProperties"]["transportType"] = "localNetwork".into();
            });
            let mut runner = MockRunner::new();
            runner.expect_run("devicectl list devices", CmdOutput::success(&network));
            let failure = admit(&mut runner, UDID).unwrap_err();
            assert_eq!(failure.code, FailureCode::IosDeviceUnavailable);
            assert_eq!(
                failure.detail.to_string(),
                "the iPhone is reached over the network, not by cable"
            );
            assert_eq!(failure.next_action.to_string(), CABLE);
            assert_eq!(runner.calls.len(), 1, "{state}: no request may reach the phone");
        }
    }

    #[test]
    fn an_idle_tunnel_that_never_opens_is_woken_once_then_refused_after_ten_seconds() {
        let mut runner = MockRunner::new();
        runner.expect_run("devicectl list devices", CmdOutput::success(&idle(LIST)));
        runner.expect_run("lockState", CmdOutput::failed(1, "no tunnel"));
        for _ in 0..11 {
            runner.expect_run("devicectl list devices", CmdOutput::success(&idle(LIST)));
        }
        let failure = admit(&mut runner, UDID).unwrap_err();
        assert_eq!(failure.code, FailureCode::IosDeviceUnavailable);
        assert_eq!(failure.detail.to_string(), "the iPhone is not connected to this Mac");
        assert_eq!(failure.next_action.to_string(), CABLE);
        let wakes = runner
            .calls
            .iter()
            .filter(|c| c.rendered().contains("lockState"))
            .count();
        assert_eq!(wakes, 1);
    }
}
