use super::*;

const APP_ID: &str = "com.rndevagent.testapp";
const HARDWARE: &str = "00008130-0000000000000001";
const HARDWARE_40: &str = "0123456789abcdef0123456789abcdef01234567";
const COREDEVICE: &str = "11111111-2222-3333-4444-555555555555";
const TEAM: &str = "ABCDE12345";
const HOST_PRODUCT: &str = "dev.qaren.runner.abcde12345";
const XCTRUNNER: &str = "dev.qaren.runner.abcde12345.uitests.xctrunner";
const APP_URL: &str =
    "file:///private/var/containers/Bundle/Application/AAAAAAAA-0000-0000-0000-000000000001/Example.app/";
const RUNNER_URL: &str =
    "file:///private/var/containers/Bundle/Application/BBBBBBBB-0000-0000-0000-000000000002/Runner.app/";
const TUNNEL: &str = "fd00::1";
const OWNER_NAME: &str = "Jane Example's iPhone";

const LIST: &str = include_str!("../fixtures/devicectl/list-devices.json");
const LOCK: &str = include_str!("../fixtures/devicectl/lock-state.json");
const APPS: &str = include_str!("../fixtures/devicectl/apps-installed.json");
const LAUNCH: &str = include_str!("../fixtures/devicectl/launch.json");
const PROCESSES: &str = include_str!("../fixtures/devicectl/processes.json");

fn physical_request(repo: &Path, app: &Path, udid: &str) -> RunRequest {
    let mut req = request(repo, app, 30);
    req.installed_app = true;
    req.device = Some(udid.to_string());
    req.team = Some(TEAM.to_string());
    req
}

// The fixture iPhone, renamed to an owner's personal name so no output can be shown to carry it.
fn listed(edit: impl Fn(&mut serde_json::Value)) -> String {
    let mut v: serde_json::Value = serde_json::from_str(LIST).unwrap();
    for device in v["result"]["devices"].as_array_mut().unwrap() {
        if device["identifier"] == COREDEVICE {
            device["properties"]["name"] = OWNER_NAME.into();
            device["deviceProperties"]["name"] = OWNER_NAME.into();
            edit(device);
        }
    }
    v.to_string()
}

fn ready() -> CmdOutput {
    CmdOutput::success(&listed(|_| {}))
}

fn with_hardware_udid(udid: &str) -> CmdOutput {
    let udid = udid.to_string();
    CmdOutput::success(&listed(move |d| {
        d["properties"]["hardware"]["udid"] = udid.clone().into();
        d["hardwareProperties"]["udid"] = udid.clone().into();
    }))
}

fn app_installed(build: &str, url: &str) -> CmdOutput {
    let mut v: serde_json::Value =
        serde_json::from_str(&APPS.replace("com.example.installed", APP_ID)).unwrap();
    v["result"]["apps"][0]["bundleVersion"] = build.into();
    v["result"]["apps"][0]["url"] = url.into();
    CmdOutput::success(&v.to_string())
}

fn the_app() -> CmdOutput {
    app_installed("272", APP_URL)
}

fn product(bundle_id: &str) -> CmdOutput {
    CmdOutput::success(
        &serde_json::json!({"result":{"apps":[{
            "bundleIdentifier": bundle_id, "version": "1.0", "bundleVersion": "1",
            "url": RUNNER_URL, "builtByDeveloper": true
        }]}})
        .to_string(),
    )
}

fn absent() -> CmdOutput {
    CmdOutput::success(r#"{"result":{"apps":[]}}"#)
}

// The fixture's process list, with the app's own process optionally removed and extra ones added.
fn processes(app_running: bool, extra: &[(u32, &str)]) -> CmdOutput {
    let mut v: serde_json::Value = serde_json::from_str(PROCESSES).unwrap();
    let list = v["result"]["runningProcesses"].as_array_mut().unwrap();
    if !app_running {
        list.retain(|p| p["processIdentifier"] != 36623);
    }
    for (pid, executable) in extra {
        list.push(serde_json::json!({"processIdentifier": pid, "executable": executable}));
    }
    CmdOutput::success(&v.to_string())
}

fn host_clean() -> CmdOutput {
    CmdOutput::success("    1 /sbin/launchd\n  500 /usr/bin/login -pf qa\n")
}

fn script_driver_check(mock: &mut MockRunner, app_running: bool) {
    mock.expect_run("device info processes", processes(app_running, &[]));
    mock.expect_run("ps -ww -axo", host_clean());
}

// Everything the phone answers before the lease: inventory, lock state, the app and the
// foreign-driver check.
fn script_admission(mock: &mut MockRunner, list: CmdOutput, app_running: bool) {
    mock.expect_run("devicectl list devices", list);
    mock.expect_run("lockState", CmdOutput::success(LOCK));
    mock.expect_run(&format!("--bundle-id {APP_ID}"), the_app());
    script_driver_check(mock, app_running);
}

fn build_line(status: &str) -> CmdOutput {
    CmdOutput::success(&format!("{{\"v\":1,\"status\":\"{status}\"}}\n"))
}

// The runner build stage, after the lease and before the app's launch.
fn script_build(mock: &mut MockRunner) {
    mock.expect_run("ios-physical-build.js", build_line("built"));
}

fn script_host(mock: &mut MockRunner, repo: &Path) {
    mock.expect_run("git", CmdOutput::success(&format!("{}\n", repo.display())));
    mock.expect_run("git", CmdOutput::success(&format!("{}\n", repo.display())));
    mock.expect_run("git", CmdOutput::success(&format!("{}\n", "b".repeat(40))));
    mock.expect_run("git", CmdOutput::success(UNTRACKED_PLAN));
    for tool in ["git", "node", "ps", "xcrun"] {
        mock.expect_run(
            &format!("which {tool}"),
            CmdOutput::success(&format!("/usr/bin/{tool}\n")),
        );
    }
    mock.expect_run("df", df_ok());
    mock.expect_run("ps", CmdOutput::success("Wed Aug 12 15:59:00 2026\n"));
    mock.expect_run("ps", CmdOutput::success("qaren check\n"));
}

fn script_preflight(mock: &mut MockRunner, repo: &Path, list: CmdOutput, app_running: bool) {
    mock.expect_run("node --version", CmdOutput::success("v26.8.1\n"));
    script_installed_plan(mock, repo, serde_json::Value::Null);
    script_admission(mock, list, app_running);
    script_host(mock, repo);
    script_build(mock);
}

fn script_reuse(mock: &mut MockRunner) {
    mock.expect_run("device info processes", processes(true, &[]));
}

fn script_launch(mock: &mut MockRunner) {
    mock.expect_run("device info processes", processes(false, &[]));
    mock.expect_run("device process launch", CmdOutput::success(LAUNCH));
    mock.expect_run("device info processes", processes(true, &[]));
}

// The drift baseline, the pre-deploy look right before the core starts (drivers, then both runner
// products), then the walk.
fn script_walk_holding(mock: &mut MockRunner, host_present: bool, stdout: &str, exit: i32) {
    mock.expect_run("(exclude).qaren/actions", CmdOutput::success(""));
    script_driver_check(mock, true);
    mock.expect_run(
        &format!("--bundle-id {HOST_PRODUCT}"),
        if host_present {
            product(HOST_PRODUCT)
        } else {
            absent()
        },
    );
    mock.expect_run(&format!("--bundle-id {XCTRUNNER}"), absent());
    mock.expect_spawn_piped("walk.js", 9000, stdout, Some(exit));
    script_core_identity(mock);
}

fn script_walk(mock: &mut MockRunner, stdout: &str, exit: i32) {
    script_walk_holding(mock, false, stdout, exit);
}

fn script_reread(mock: &mut MockRunner, output: CmdOutput) {
    mock.expect_run("(exclude).qaren/actions", CmdOutput::success(""));
    mock.expect_run(&format!("--bundle-id {APP_ID}"), output);
}

// The core is proven gone; the log it removed itself on a normal stop is read back as absent.
fn script_teardown_core(mock: &mut MockRunner) {
    mock.expect_run("ps -A", CmdOutput::success("1 1 S\n"));
    mock.expect_run("ps -ww -axo", host_clean());
    mock.expect_run("--remove-results", build_line("absent"));
}

// Neither runner product is on the phone after the walk.
fn script_retire_nothing(mock: &mut MockRunner) {
    mock.expect_run(&format!("--bundle-id {HOST_PRODUCT}"), absent());
    mock.expect_run(&format!("--bundle-id {XCTRUNNER}"), absent());
}

fn script_full(mock: &mut MockRunner, repo: &Path) {
    script_preflight(mock, repo, ready(), true);
    script_reuse(mock);
    script_walk(mock, &pass_stdout(), 0);
    script_reread(mock, the_app());
    script_teardown_core(mock);
    script_retire_nothing(mock);
}

const BUILD_OR_SIMULATOR: &[&str] = &["simctl", "xcodebuild", "expo", "pnpm", "lsof", "metro"];

fn assert_no_build_or_simulator(mock: &MockRunner) {
    for call in &mock.calls {
        let rendered = call.rendered();
        assert!(
            !BUILD_OR_SIMULATOR
                .iter()
                .any(|word| rendered.contains(word)),
            "{rendered}"
        );
    }
}

// Commands that change the phone: a launch or an uninstall.
fn phone_changing(mock: &MockRunner) -> Vec<String> {
    mock.calls
        .iter()
        .filter(|c| matches!(c.label.as_str(), "devicectl-launch" | "devicectl-uninstall"))
        .map(|c| c.rendered())
        .collect()
}

fn assert_private(text: &str, hardware: &str) {
    for private in [
        hardware,
        &hardware.to_uppercase(),
        COREDEVICE,
        APP_URL,
        "AAAAAAAA-0000-0000-0000-000000000001",
        RUNNER_URL,
        TUNNEL,
        OWNER_NAME,
        "Jane",
    ] {
        assert!(!text.contains(private), "{private} in {text}");
    }
}

#[test]
fn a_physical_iphone_walks_the_running_installed_app_and_leaves_it_in_place() {
    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    script_full(&mut mock, &repo);
    let req = physical_request(&repo, &app, HARDWARE);

    let (receipt, events) = run_with_events(&mut mock, &req);

    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    assert_eq!(mock.remaining(), 0, "{:?}", labels(&mock));
    assert!(
        phone_changing(&mock).is_empty(),
        "{:?}",
        phone_changing(&mock)
    );
    assert_no_build_or_simulator(&mock);
    // devicectl is addressed by the CoreDevice id; the hardware UDID never reaches it.
    for call in mock
        .calls
        .iter()
        .filter(|c| c.label.starts_with("devicectl-"))
    {
        if call.label != "devicectl-list" {
            assert!(call.rendered().contains(COREDEVICE), "{}", call.rendered());
        }
        assert!(!call.rendered().contains(HARDWARE), "{}", call.rendered());
        assert!(
            call.rendered().contains("--json-output -"),
            "{}",
            call.rendered()
        );
    }
    assert_eq!(receipt.outcomes["app_source"], "installed");
    assert_eq!(receipt.outcomes["installed_app_launch"], "reused");
    assert_eq!(receipt.outcomes["installed_app_version"], "19.9.0");
    assert_eq!(receipt.outcomes["installed_app_build"], "272");
    assert_eq!(receipt.outcomes["candidate_drift"], "none");
    assert_eq!(receipt.cleanup["iphone_runner"], "absent");
    assert_eq!(receipt.cleanup["iphone_runner_log"], "absent");
    assert_eq!(receipt.cleanup["device_lease"], "removed");

    // The core reaches the phone by both ids and the reused process; xcodebuild's destination is the hardware UDID.
    let payload = core_request_payload(&mock);
    let target = &payload["target"];
    assert_eq!(target["deviceId"], HARDWARE);
    assert_eq!(target["iosPhysical"]["hardwareUdid"], HARDWARE);
    assert_eq!(target["iosPhysical"]["coredeviceId"], COREDEVICE);
    assert_eq!(target["iosPhysical"]["tunnelAddress"], TUNNEL);
    assert_eq!(target["iosPhysical"]["teamId"], TEAM);
    assert_eq!(target["iosPhysical"]["runnerBundleId"], HOST_PRODUCT);
    assert_eq!(target["iosPhysical"]["appPid"], 36623);
    assert_eq!(payload["appSource"], "installed");

    let record = RunRecord::load(&repo.join("runs"), &run_id()).unwrap();
    let phone = record.resources.ios_physical.as_ref().unwrap();
    assert_eq!(phone.hardware_udid, HARDWARE);
    assert_eq!(phone.coredevice_id, COREDEVICE);
    assert_eq!(phone.runner_bundle_ids, [HOST_PRODUCT, XCTRUNNER]);
    assert_eq!(phone.app_pid, Some(36623));
    assert!(phone.pre_deploy.iter().all(|seen| !seen.present));
    assert!(phone.retired);
    assert!(record.resources.ios_simulator.is_none());
    assert!(record.resources.lease.is_none());
    assert!(!repo
        .join(".locks")
        .join(qaren::lease::lock_name(Platform::Ios, HARDWARE))
        .exists());

    // The public projection names the phone by model and iOS alone.
    let json = serde_json::to_value(&receipt).unwrap();
    assert_eq!(json["device"]["kind"], "physical-iphone");
    assert_eq!(json["device"]["model"], "iPhone16,2");
    assert_eq!(json["device"]["ios"], "27.2.1");
    assert_eq!(json["app"]["version"], "19.9.0");
    assert_eq!(json["app"]["build"], "272");
    assert_eq!(json["app"]["developer_install"], true);
    assert_eq!(json["app"]["identity_comparison"], "install-identity");
    assert_eq!(json["app"]["identity"], "unchanged");
    assert_private(&json.to_string(), HARDWARE);
    for event in &events {
        assert_private(&event.to_string(), HARDWARE);
    }
    let report = std::fs::read_to_string(&receipt.artifacts["report"]).unwrap();
    assert!(report.contains("## Physical iPhone"), "{report}");
    assert!(
        report.contains("media: withheld on a physical device"),
        "{report}"
    );
    assert_private(&report, HARDWARE);
}

// A killed check's XCTest log lies in the runner folder that check used, so its record keeps what
// chose the folder: an override as the core resolved it, and none where the check had none.
#[test]
fn an_iphone_check_records_the_folders_that_lead_to_its_runner() {
    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    for (name, value) in [
        ("QAREN_NATIVE_RUNNER_ROOT", "my-runners"),
        ("QAREN_ROOT", ""),
    ] {
        mock.environment.insert(name.into(), value.into());
    }
    script_full(&mut mock, &repo);

    let mut req = physical_request(&repo, &app, HARDWARE);
    req.runtime_dir = "my-runtime".into();
    run(&mut mock, &req);

    let phone = RunRecord::load(&repo.join("runs"), &run_id())
        .unwrap()
        .resources
        .ios_physical
        .unwrap();
    assert_eq!(phone.runner_runtime, Some(app.join("my-runtime")));
    assert_eq!(phone.native_runner_root, Some(app.join("my-runners")));
    assert_eq!(phone.qaren_root, None);
    let core = mock.calls.iter().find(|c| c.label == "core-walk").unwrap();
    assert_eq!(core.cwd.as_deref(), Some(app.as_path()));
}

#[test]
fn a_physical_iphone_launches_the_app_once_when_it_is_not_running() {
    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    let canonical = HARDWARE_40.to_uppercase();
    script_preflight(&mut mock, &repo, with_hardware_udid(&canonical), false);
    script_launch(&mut mock);
    script_walk(&mut mock, &pass_stdout(), 0);
    script_reread(&mut mock, the_app());
    script_teardown_core(&mut mock);
    script_retire_nothing(&mut mock);

    let receipt = run(&mut mock, &physical_request(&repo, &app, HARDWARE_40));

    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    assert_eq!(mock.remaining(), 0);
    assert_eq!(receipt.outcomes["installed_app_launch"], "launched");
    let launch = mock
        .calls
        .iter()
        .find(|c| c.label == "devicectl-launch")
        .unwrap();
    assert_eq!(phone_changing(&mock), vec![launch.rendered()]);
    assert!(launch
        .rendered()
        .contains(&format!("--device {COREDEVICE}")));
    assert!(launch.rendered().ends_with(APP_ID) || launch.rendered().contains(APP_ID));
    assert!(!launch.rendered().contains("terminate"));
    let payload = core_request_payload(&mock);
    assert_eq!(payload["target"]["deviceId"], canonical);
    assert_eq!(payload["target"]["iosPhysical"]["appPid"], 36623);
    let record = RunRecord::load(&repo.join("runs"), &run_id()).unwrap();
    assert_eq!(
        record.resources.ios_physical.unwrap().hardware_udid,
        canonical
    );
    let json = serde_json::to_string(&receipt).unwrap();
    assert_private(&json, HARDWARE_40);
}

#[test]
fn a_launch_that_cannot_be_proven_refuses_without_a_second_launch_or_a_walk() {
    for (case, after_launch) in [
        ("not running", processes(false, &[])),
        (
            "another bundle's pid",
            processes(
                false,
                &[(
                    36623,
                    "file:///private/var/containers/Bundle/Application/CCCC/Other.app/Other",
                )],
            ),
        ),
        ("unreadable", CmdOutput::failed(1, "lost")),
    ] {
        let (repo, app) = app_repo();
        let mut mock = MockRunner::new();
        script_preflight(&mut mock, &repo, ready(), false);
        mock.expect_run("device info processes", processes(false, &[]));
        mock.expect_run("device process launch", CmdOutput::success(LAUNCH));
        mock.expect_run("device info processes", after_launch);

        let receipt = run(&mut mock, &physical_request(&repo, &app, HARDWARE));

        assert_eq!(receipt.result, ReceiptResult::Refused, "{case}");
        assert_eq!(
            receipt.failure.as_ref().unwrap().code,
            FailureCode::IosAppProcessUnproven,
            "{case}"
        );
        assert_eq!(mock.remaining(), 0, "{case}: {:?}", labels(&mock));
        assert_eq!(phone_changing(&mock).len(), 1, "{case}");
        assert!(!labels(&mock).iter().any(|l| l == "core-walk"), "{case}");
        assert_eq!(receipt.cleanup["device_lease"], "removed", "{case}");
        // Nothing was deployed, so cleanup does not read the phone's runner products.
        assert_eq!(receipt.cleanup["iphone_runner"], "absent", "{case}");
        assert!(
            !mock
                .calls
                .iter()
                .any(|c| c.label == "devicectl-apps" && c.rendered().contains(HOST_PRODUCT)),
            "{case}"
        );
    }
}

#[test]
fn unreadable_processes_before_the_launch_decision_refuse_without_launching() {
    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    script_preflight(&mut mock, &repo, ready(), false);
    mock.expect_run("device info processes", CmdOutput::failed(1, "lost"));

    let receipt = run(&mut mock, &physical_request(&repo, &app, HARDWARE));

    assert_eq!(
        receipt.failure.as_ref().unwrap().code,
        FailureCode::IosAppProcessUnproven
    );
    assert!(phone_changing(&mock).is_empty());
    assert_eq!(mock.remaining(), 0);
}

type Edit = Box<dyn Fn(&mut RunRequest, &Path)>;

#[test]
fn refusals_before_any_phone_command_name_their_code() {
    let write_config = |team: &'static str| -> Edit {
        Box::new(move |req: &mut RunRequest, app: &Path| {
            req.team = None;
            std::fs::write(
                app.join(".qaren/config.yaml"),
                format!("appId: {APP_ID}\nmetroPort: 8791\ndevClientScheme: rndatest\n{team}"),
            )
            .unwrap();
        })
    };
    for (case, edit, code, next) in [
        (
            "pr",
            Box::new(|req: &mut RunRequest, _: &Path| {
                req.pr = Some(qaren::run::PrTarget {
                    target: "12".into(),
                    commit: None,
                })
            }) as Edit,
            FailureCode::InstalledAppUnsupported,
            None,
        ),
        (
            "without --installed-app",
            Box::new(|req: &mut RunRequest, _: &Path| req.installed_app = false),
            FailureCode::InstalledAppUnsupported,
            None,
        ),
        (
            "fresh install",
            Box::new(|req: &mut RunRequest, _: &Path| req.fresh_install = true),
            FailureCode::InstalledAppUnsupported,
            Some("drop --fresh-install"),
        ),
        (
            "record",
            Box::new(|req: &mut RunRequest, _: &Path| req.record = true),
            FailureCode::InstalledAppUnsupported,
            Some("drop --record"),
        ),
        (
            "boot",
            Box::new(|req: &mut RunRequest, _: &Path| req.boot_device = true),
            FailureCode::InstalledAppUnsupported,
            Some("drop --boot-device"),
        ),
        (
            "restart",
            Box::new(|req: &mut RunRequest, _: &Path| req.restart_device = true),
            FailureCode::InstalledAppUnsupported,
            Some("drop --restart-device"),
        ),
        (
            "shutdown",
            Box::new(|req: &mut RunRequest, _: &Path| req.shutdown_device_on_exit = true),
            FailureCode::InstalledAppUnsupported,
            Some("drop --shutdown-device-on-exit"),
        ),
        (
            "no team",
            Box::new(|req: &mut RunRequest, _: &Path| req.team = None),
            FailureCode::IosRunnerSigningFailed,
            Some("pass --team or set ios.device.team"),
        ),
        (
            "invalid team",
            Box::new(|req: &mut RunRequest, _: &Path| req.team = Some("abc".into())),
            FailureCode::IosRunnerSigningFailed,
            Some("pass --team or set ios.device.team"),
        ),
        (
            "invalid configured team",
            write_config("ios:\n  device:\n    team: nope\n"),
            FailureCode::IosRunnerSigningFailed,
            Some("pass --team or set ios.device.team"),
        ),
    ] {
        let (repo, app) = app_repo();
        let mut req = physical_request(&repo, &app, HARDWARE);
        edit(&mut req, &app);
        let mut mock = MockRunner::new();

        let receipt = run(&mut mock, &req);

        assert_eq!(receipt.result, ReceiptResult::Refused, "{case}");
        let failure = receipt.failure.as_ref().unwrap();
        assert_eq!(failure.code, code, "{case}: {}", failure.detail.as_str());
        if let Some(next) = next {
            assert_eq!(failure.next_action.as_str(), next, "{case}");
        }
        assert!(
            !mock.calls.iter().any(|c| c.program == "xcrun"),
            "{case}: {:?}",
            labels(&mock)
        );
    }
}

#[test]
fn the_configured_team_signs_the_runner_and_an_app_with_the_runner_id_is_refused() {
    let configured = |app: &Path, app_id: &str, team: &str| {
        std::fs::write(
            app.join(".qaren/config.yaml"),
            format!("appId: {app_id}\nmetroPort: 8791\ndevClientScheme: rndatest\nios:\n  device:\n    team: {team}\n"),
        )
        .unwrap();
    };
    let (repo, app) = app_repo();
    configured(&app, HOST_PRODUCT, TEAM);
    let mut req = physical_request(&repo, &app, HARDWARE);
    req.team = None;
    let mut mock = MockRunner::new();

    let receipt = run(&mut mock, &req);

    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.code, FailureCode::InstalledAppUnsupported);
    assert!(failure.detail.as_str().contains("QaReN's own runner"));
    assert!(!mock.calls.iter().any(|c| c.program == "xcrun"));

    // The flag wins over the config.
    let (repo, app) = app_repo();
    configured(&app, APP_ID, "ZZZZZZZZZZ");
    let mut mock = MockRunner::new();
    script_full(&mut mock, &repo);

    let receipt = run(&mut mock, &physical_request(&repo, &app, HARDWARE));

    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    assert_eq!(
        core_request_payload(&mock)["target"]["iosPhysical"]["teamId"],
        TEAM
    );
}

type Script = Box<dyn Fn(&mut MockRunner)>;

fn refused_at_admission(script: impl Fn(&mut MockRunner)) -> (qaren::receipt::Receipt, MockRunner) {
    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    mock.expect_run("node --version", CmdOutput::success("v26.8.1\n"));
    script_installed_plan(&mut mock, &repo, serde_json::Value::Null);
    script(&mut mock);
    let receipt = run(&mut mock, &physical_request(&repo, &app, HARDWARE));
    assert_eq!(mock.remaining(), 0, "{:?}", labels(&mock));
    assert!(phone_changing(&mock).is_empty());
    assert!(!labels(&mock).iter().any(|l| l == "core-walk"));
    assert!(!repo
        .join(".locks")
        .join(qaren::lease::lock_name(Platform::Ios, HARDWARE))
        .exists());
    (receipt, mock)
}

// The phone is read once for the named build; a mismatch builds no runner and changes nothing on the phone.
#[test]
fn a_phone_with_another_build_than_the_plan_names_is_refused_at_the_app_read() {
    for (required, named) in [
        (
            serde_json::json!({"version":"19.9.0","build":"273"}),
            "version \"19.9.0\" build \"273\"",
        ),
        (serde_json::json!({"version":"19.9"}), "version \"19.9\""),
        (serde_json::json!({"build":"27"}), "build \"27\""),
    ] {
        let (repo, app) = app_repo();
        let mut mock = MockRunner::new();
        mock.expect_run("node --version", CmdOutput::success("v26.8.1\n"));
        script_installed_plan(&mut mock, &repo, required);
        mock.expect_run("devicectl list devices", ready());
        mock.expect_run("lockState", CmdOutput::success(LOCK));
        mock.expect_run(&format!("--bundle-id {APP_ID}"), the_app());

        let receipt = run(&mut mock, &physical_request(&repo, &app, HARDWARE));

        assert_eq!(receipt.result, ReceiptResult::Refused, "{named}");
        let failure = receipt.failure.as_ref().unwrap();
        assert_eq!(
            failure.code,
            FailureCode::InstalledAppVersionMismatch,
            "{failure:?}"
        );
        assert_eq!(
            failure.detail.as_str(),
            format!("the plan requires {APP_ID} {named}; the installed app is version \"19.9.0\" build \"272\"; QaReN launched nothing")
        );
        assert_eq!(
            failure.next_action.as_str(),
            format!("install {APP_ID} {named} and re-run; or, if the installed build is the one to test, edit the plan's requires app line")
        );
        assert_eq!(mock.remaining(), 0, "{:?}", labels(&mock));
        assert_no_build_or_simulator(&mock);
        assert!(phone_changing(&mock).is_empty());
        assert!(!repo
            .join(".locks")
            .join(qaren::lease::lock_name(Platform::Ios, HARDWARE))
            .exists());
    }
}

#[test]
fn a_phone_with_the_build_the_plan_names_walks_and_says_it_matched() {
    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    mock.expect_run("node --version", CmdOutput::success("v26.8.1\n"));
    script_installed_plan(&mut mock, &repo, serde_json::json!({"build":"272"}));
    script_admission(&mut mock, ready(), true);
    script_host(&mut mock, &repo);
    script_build(&mut mock);
    script_reuse(&mut mock);
    script_walk(&mut mock, &pass_stdout(), 0);
    script_reread(&mut mock, the_app());
    script_teardown_core(&mut mock);
    script_retire_nothing(&mut mock);

    let receipt = run(&mut mock, &physical_request(&repo, &app, HARDWARE));

    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    assert_eq!(mock.remaining(), 0, "{:?}", labels(&mock));
    assert_eq!(receipt.outcomes["required_app"], "matched: build \"272\"");
}

#[test]
fn admission_refuses_a_phone_it_cannot_use_with_typed_codes_and_no_change() {
    let list_only = |list: CmdOutput| {
        move |mock: &mut MockRunner| mock.expect_run("devicectl list devices", list.clone())
    };
    let cases: Vec<(&str, Script, FailureCode)> = vec![
        (
            "unreadable inventory",
            Box::new(list_only(CmdOutput::failed(1, "boom"))),
            FailureCode::IosDeviceStateUnknown,
        ),
        (
            "not listed",
            Box::new(list_only(with_hardware_udid("00008130-0000000000000002"))),
            FailureCode::IosDeviceNotFound,
        ),
        (
            "unpaired",
            Box::new(list_only(CmdOutput::success(&listed(|d| {
                d["properties"]["connection"]["pairingState"] = "unpaired".into();
                d["connectionProperties"]["pairingState"] = "unpaired".into();
            })))),
            FailureCode::IosDeviceUnpaired,
        ),
        (
            "developer mode off",
            Box::new(list_only(CmdOutput::success(&listed(|d| {
                d["properties"]["state"]["developerModeStatus"] =
                    serde_json::json!({"disabled":{}});
            })))),
            FailureCode::IosDeveloperModeOff,
        ),
        (
            "locked",
            Box::new(|mock: &mut MockRunner| {
                mock.expect_run("devicectl list devices", ready());
                mock.expect_run(
                    "lockState",
                    CmdOutput::success(
                        &LOCK.replace("\"passcodeRequired\": false", "\"passcodeRequired\": true"),
                    ),
                );
            }),
            FailureCode::IosDeviceLocked,
        ),
        (
            "app missing",
            Box::new(|mock: &mut MockRunner| {
                mock.expect_run("devicectl list devices", ready());
                mock.expect_run("lockState", CmdOutput::success(LOCK));
                mock.expect_run(&format!("--bundle-id {APP_ID}"), absent());
            }),
            FailureCode::InstalledAppMissing,
        ),
        (
            "apps unreadable",
            Box::new(|mock: &mut MockRunner| {
                mock.expect_run("devicectl list devices", ready());
                mock.expect_run("lockState", CmdOutput::success(LOCK));
                mock.expect_run(&format!("--bundle-id {APP_ID}"), CmdOutput::failed(1, "x"));
            }),
            FailureCode::IosDeviceStateUnknown,
        ),
        (
            "a UI test runner on the phone",
            Box::new(|mock: &mut MockRunner| {
                mock.expect_run("devicectl list devices", ready());
                mock.expect_run("lockState", CmdOutput::success(LOCK));
                mock.expect_run(&format!("--bundle-id {APP_ID}"), the_app());
                mock.expect_run(
                    "device info processes",
                    processes(
                        true,
                        &[(4242, "file:///private/var/containers/Bundle/Application/DDDD/OtherUITests-Runner.app/PlugIns/OtherUITests.xctest/../OtherUITests-Runner.xctrunner/x")],
                    ),
                );
            }),
            FailureCode::DeviceBusy,
        ),
        (
            "xcodebuild driving the phone from this Mac",
            Box::new(|mock: &mut MockRunner| {
                mock.expect_run("devicectl list devices", ready());
                mock.expect_run("lockState", CmdOutput::success(LOCK));
                mock.expect_run(&format!("--bundle-id {APP_ID}"), the_app());
                mock.expect_run("device info processes", processes(true, &[]));
                mock.expect_run(
                    "ps -ww -axo",
                    CmdOutput::success(&format!(
                        "  700 /usr/bin/xcodebuild test-without-building -destination id={HARDWARE}\n"
                    )),
                );
            }),
            FailureCode::DeviceBusy,
        ),
    ];
    for (case, script, code) in cases {
        let (receipt, _mock) = refused_at_admission(script);
        assert_eq!(receipt.result, ReceiptResult::Refused, "{case}");
        let failure = receipt.failure.as_ref().unwrap();
        assert_eq!(failure.code, code, "{case}: {}", failure.detail.as_str());
        let json = serde_json::to_string(&receipt).unwrap();
        assert_private(&json, HARDWARE);
    }
}

#[test]
fn a_dead_holder_of_the_phone_lease_is_never_reclaimed() {
    let (repo, app) = app_repo();
    let identity = common::identity(4242, EARLIER_BIRTH);
    let held = qaren::lease::acquire(
        &mut qaren::exec::MockRunner::new(),
        &repo.join(".locks"),
        Platform::Ios,
        HARDWARE,
        "check-earlier",
        Some(identity.clone()),
    )
    .unwrap();
    let mut record = common::base_record(
        &repo,
        &common::ios_scenario_yaml(8791),
        "check-earlier",
        Phase::Walking,
    );
    record.prepare = Some(identity);
    record.resources.lease = Some(held.clone());
    record.resources.device_borrowed = true;
    record.save(&repo.join("runs")).unwrap();
    let mut mock = MockRunner::new();
    mock.expect_run("node --version", CmdOutput::success("v26.8.1\n"));
    script_installed_plan(&mut mock, &repo, serde_json::Value::Null);
    script_admission(&mut mock, ready(), true);
    script_host(&mut mock, &repo);
    mock.expect_run("ps", CmdOutput::success(""));

    let receipt = run(&mut mock, &physical_request(&repo, &app, HARDWARE));

    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.code, FailureCode::DeviceBusy);
    assert_eq!(
        failure.detail.as_str(),
        "another QaReN run (check-earlier) holds this iPhone's device lease"
    );
    assert_eq!(mock.remaining(), 0, "{:?}", labels(&mock));
    assert!(phone_changing(&mock).is_empty());
    assert!(held.lock_dir.exists());
    assert_eq!(
        RunRecord::load(&repo.join("runs"), "check-earlier")
            .unwrap()
            .phase,
        Phase::Walking
    );
    assert!(!labels(&mock).iter().any(|l| l == "iphone-runner-build"));
    assert_private(&serde_json::to_string(&receipt).unwrap(), HARDWARE);
}

fn script_retire_present(mock: &mut MockRunner, read_back: CmdOutput) {
    mock.expect_run(
        &format!("--bundle-id {HOST_PRODUCT}"),
        product(HOST_PRODUCT),
    );
    mock.expect_run(&format!("--bundle-id {XCTRUNNER}"), absent());
    mock.expect_run("device info processes", processes(true, &[]));
    mock.expect_run("device uninstall app", CmdOutput::success("{}"));
    mock.expect_run(&format!("--bundle-id {HOST_PRODUCT}"), read_back);
}

#[test]
fn the_runner_this_run_installed_is_uninstalled_and_proven_gone() {
    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    script_preflight(&mut mock, &repo, ready(), true);
    script_reuse(&mut mock);
    script_walk(&mut mock, &pass_stdout(), 0);
    script_reread(&mut mock, the_app());
    script_teardown_core(&mut mock);
    script_retire_present(&mut mock, absent());

    let receipt = run(&mut mock, &physical_request(&repo, &app, HARDWARE));

    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    assert_eq!(mock.remaining(), 0, "{:?}", labels(&mock));
    assert_eq!(receipt.cleanup["iphone_runner"], "removed");
    let uninstall = mock
        .calls
        .iter()
        .find(|c| c.label == "devicectl-uninstall")
        .unwrap();
    assert!(uninstall.rendered().contains(HOST_PRODUCT));
    assert!(!uninstall.rendered().contains(APP_ID));
    assert_eq!(phone_changing(&mock), vec![uninstall.rendered()]);
}

#[test]
fn a_cancelled_run_still_retires_its_runner_from_the_phone_and_releases_the_lease() {
    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    script_preflight(&mut mock, &repo, ready(), true);
    script_reuse(&mut mock);
    let one_row = format!("{}\n", envelope(2, "row", &row(1, "step")));
    script_walk(&mut mock, &one_row, 4);
    script_teardown_core(&mut mock);
    script_retire_present(&mut mock, absent());
    mock.cancel_after = Some(("-p 9000".into(), "received SIGINT".into()));

    let receipt = run(&mut mock, &physical_request(&repo, &app, HARDWARE));

    assert_eq!(receipt.result, ReceiptResult::Refused);
    assert_eq!(
        receipt.failure.as_ref().unwrap().code,
        FailureCode::RunCancelled
    );
    assert_eq!(mock.remaining(), 0, "{:?}", labels(&mock));
    assert_eq!(
        receipt.cleanup["iphone_runner"], "removed",
        "{:?}",
        receipt.cleanup
    );
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    assert!(!repo
        .join(".locks")
        .join(qaren::lease::lock_name(Platform::Ios, HARDWARE))
        .exists());
    let record = RunRecord::load(&repo.join("runs"), &run_id()).unwrap();
    assert!(record.resources.ios_physical.as_ref().unwrap().retired);
    let uninstall = mock
        .calls
        .iter()
        .find(|c| c.label == "devicectl-uninstall")
        .unwrap();
    assert!(uninstall.rendered().contains(HOST_PRODUCT));
    assert_eq!(phone_changing(&mock), vec![uninstall.rendered()]);
}

#[test]
fn a_runner_the_phone_held_before_the_run_is_kept() {
    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    script_preflight(&mut mock, &repo, ready(), true);
    script_reuse(&mut mock);
    script_walk_holding(&mut mock, true, &pass_stdout(), 0);
    script_reread(&mut mock, the_app());
    script_teardown_core(&mut mock);
    mock.expect_run(
        &format!("--bundle-id {HOST_PRODUCT}"),
        product(HOST_PRODUCT),
    );
    mock.expect_run(&format!("--bundle-id {XCTRUNNER}"), absent());
    mock.expect_run("device info processes", processes(true, &[]));

    let receipt = run(&mut mock, &physical_request(&repo, &app, HARDWARE));

    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    assert_eq!(mock.remaining(), 0, "{:?}", labels(&mock));
    assert_eq!(receipt.cleanup["iphone_runner"], "kept");
    assert!(phone_changing(&mock).is_empty());
    let record = RunRecord::load(&repo.join("runs"), &run_id()).unwrap();
    let phone = record.resources.ios_physical.unwrap();
    assert!(phone.pre_deploy[0].present);
    assert_eq!(
        phone.pre_deploy[0].url_sha256.as_deref(),
        Some(qaren::candidate::sha256_hex(RUNNER_URL.as_bytes()).as_str())
    );
}

#[test]
fn an_uninstall_that_is_not_read_back_as_gone_keeps_the_lease_for_cleanup() {
    for read_back in [product(HOST_PRODUCT), CmdOutput::failed(1, "lost")] {
        let (repo, app) = app_repo();
        let mut mock = MockRunner::new();
        script_preflight(&mut mock, &repo, ready(), true);
        script_reuse(&mut mock);
        script_walk(&mut mock, &pass_stdout(), 0);
        script_reread(&mut mock, the_app());
        script_teardown_core(&mut mock);
        script_retire_present(&mut mock, read_back);

        let receipt = run(&mut mock, &physical_request(&repo, &app, HARDWARE));

        assert_eq!(mock.remaining(), 0, "{:?}", labels(&mock));
        assert!(
            receipt.cleanup["iphone_runner"].starts_with("unresolved"),
            "{:?}",
            receipt.cleanup
        );
        assert_ne!(receipt.cleanup["device_lease"], "removed");
        assert!(repo
            .join(".locks")
            .join(qaren::lease::lock_name(Platform::Ios, HARDWARE))
            .exists());
        let record = RunRecord::load(&repo.join("runs"), &run_id()).unwrap();
        assert!(!record.resources.ios_physical.as_ref().unwrap().retired);
        assert!(record.resources.lease.is_some());
        let json = serde_json::to_string(&receipt).unwrap();
        assert_private(&json, HARDWARE);

        // qaren cleanup retires the runner once the phone answers, then releases the lease.
        let mut cleanup = MockRunner::new();
        cleanup.expect_run("ps -p", CmdOutput::success(""));
        cleanup.expect_run("ps -ww -axo", host_clean());
        cleanup.expect_run("--remove-results", build_line("absent"));
        cleanup.expect_run(&format!("--bundle-id {HOST_PRODUCT}"), absent());
        cleanup.expect_run(&format!("--bundle-id {XCTRUNNER}"), absent());
        let receipt =
            qaren::commands::cleanup::cleanup(&mut cleanup, &repo.join("runs"), &run_id());
        assert_eq!(
            receipt.cleanup["iphone_runner"], "absent",
            "{:?}",
            receipt.cleanup
        );
        let record = RunRecord::load(&repo.join("runs"), &run_id()).unwrap();
        assert!(record.resources.ios_physical.as_ref().unwrap().retired);
        assert!(!cleanup
            .calls
            .iter()
            .any(|c| c.label == "devicectl-uninstall"));
        assert_eq!(cleanup.remaining(), 0);
        assert!(!repo
            .join(".locks")
            .join(qaren::lease::lock_name(Platform::Ios, HARDWARE))
            .exists());
        assert_private(&serde_json::to_string(&receipt).unwrap(), HARDWARE);
    }
}

#[test]
fn a_cancellation_after_the_report_landed_keeps_the_physical_iphone_section() {
    let (repo, app) = app_repo();
    let runs = repo.join("runs");
    let report = runs.join(run_id()).join("report.md");
    let mut runner = CancelAfterRunSave(MockRunner::new(), runs.clone(), |record: &RunRecord| {
        record.terminal.is_some() && report.is_file()
    });
    script_full(&mut runner.0, &repo);

    let receipt = run(&mut runner, &physical_request(&repo, &app, HARDWARE));

    assert_eq!(runner.0.remaining(), 0, "{:?}", labels(&runner.0));
    assert_eq!(receipt.result, ReceiptResult::Refused);
    assert_eq!(
        receipt.failure.as_ref().unwrap().code,
        FailureCode::RunCancelled
    );
    let markdown = std::fs::read_to_string(&receipt.artifacts["report"]).unwrap();
    assert!(markdown.contains("RUN_CANCELLED"), "{markdown}");
    assert!(markdown.contains("## Physical iPhone"), "{markdown}");
    assert_private(&markdown, HARDWARE);
}

#[test]
fn the_install_identity_reread_decides_whether_the_result_describes_the_app() {
    for (case, reread, identity) in [
        ("new build", app_installed("273", APP_URL), "changed"),
        (
            "same version at a new install location",
            app_installed(
                "272",
                "file:///private/var/containers/Bundle/Application/EEEEEEEE-0000-0000-0000-000000000009/Example.app/",
            ),
            "changed",
        ),
        ("removed", absent(), "changed"),
        ("unreadable", CmdOutput::failed(1, "lost"), "unreadable"),
    ] {
        let (repo, app) = app_repo();
        let mut mock = MockRunner::new();
        script_preflight(&mut mock, &repo, ready(), true);
        script_reuse(&mut mock);
        script_walk(&mut mock, &pass_stdout(), 0);
        script_reread(&mut mock, reread);
        script_teardown_core(&mut mock);
        script_retire_nothing(&mut mock);

        let receipt = run(&mut mock, &physical_request(&repo, &app, HARDWARE));

        assert_eq!(mock.remaining(), 0, "{case}: {:?}", labels(&mock));
        let failure = receipt.failure.as_ref().unwrap();
        if identity == "changed" {
            assert_eq!(receipt.result, ReceiptResult::Fail, "{case}");
            assert_eq!(failure.code, FailureCode::CandidateDrifted, "{case}");
        } else {
            assert_eq!(failure.code, FailureCode::CandidateUnavailable, "{case}");
            assert_eq!(
                failure.detail.as_str(),
                "the installed app on the iPhone could not be read after the walk. Before this refusal the walk passed 2 steps, the last at line 2; the app may no longer be in the state the plan started from."
            );
        }
        let json = serde_json::to_value(&receipt).unwrap();
        assert_eq!(json["app"]["identity"], identity, "{case}");
        let comparison = if identity == "changed" { "install-identity" } else { "unavailable" };
        assert_eq!(json["app"]["identity_comparison"], comparison, "{case}");
        assert_private(&json.to_string(), HARDWARE);
        let report = std::fs::read_to_string(&receipt.artifacts["report"]).unwrap();
        assert_private(&report, HARDWARE);
    }
}

#[test]
fn a_record_written_before_physical_iphones_still_loads() {
    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    script_full(&mut mock, &repo);
    run(&mut mock, &physical_request(&repo, &app, HARDWARE));
    let path = RunRecord::path(&repo.join("runs"), &run_id());
    let mut raw: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
    raw["resources"]
        .as_object_mut()
        .unwrap()
        .remove("ios_physical")
        .unwrap();
    std::fs::write(&path, raw.to_string()).unwrap();

    let record = RunRecord::load(&repo.join("runs"), &run_id()).unwrap();

    assert!(record.resources.ios_physical.is_none());
}

#[test]
fn a_driver_that_appears_before_deploy_refuses_with_nothing_deployed() {
    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    script_preflight(&mut mock, &repo, ready(), true);
    script_reuse(&mut mock);
    mock.expect_run("(exclude).qaren/actions", CmdOutput::success(""));
    mock.expect_run(
        "device info processes",
        processes(
            true,
            &[(4242, "file:///private/var/containers/Bundle/Application/DDDD/WebDriverAgentRunner-Runner.app/WebDriverAgentRunner-Runner")],
        ),
    );

    let receipt = run(&mut mock, &physical_request(&repo, &app, HARDWARE));

    assert_eq!(mock.remaining(), 0, "{:?}", labels(&mock));
    assert_eq!(
        receipt.failure.as_ref().unwrap().code,
        FailureCode::DeviceBusy
    );
    assert!(!labels(&mock).iter().any(|l| l == "core-walk"));
    assert!(phone_changing(&mock).is_empty());
    // The runner products were never read, deployed or retired.
    assert!(!mock
        .calls
        .iter()
        .any(|c| c.rendered().contains(HOST_PRODUCT) && c.label != "iphone-runner-build"));
    assert_eq!(receipt.cleanup["iphone_runner"], "absent");
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    let record = RunRecord::load(&repo.join("runs"), &run_id()).unwrap();
    assert!(record.resources.ios_physical.unwrap().pre_deploy.is_empty());
}

#[test]
fn the_runner_is_built_under_the_lease_before_the_launch_and_read_right_before_the_core() {
    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    mock.expect_run("node --version", CmdOutput::success("v26.8.1\n"));
    script_installed_plan(&mut mock, &repo, serde_json::Value::Null);
    script_admission(&mut mock, ready(), false);
    script_host(&mut mock, &repo);
    mock.expect_run("ios-physical-build.js", build_line("reused"));
    script_launch(&mut mock);
    script_walk(&mut mock, &pass_stdout(), 0);
    script_reread(&mut mock, the_app());
    script_teardown_core(&mut mock);
    script_retire_nothing(&mut mock);
    let req = physical_request(&repo, &app, HARDWARE);
    std::fs::write(
        app.join(".qaren/config.yaml"),
        format!("appId: {APP_ID}\nmetroPort: 8791\ndevClientScheme: rndatest\ndeadlines:\n  build_seconds: 1234\n  attach_seconds: 60\n"),
    )
    .unwrap();

    let receipt = run(&mut mock, &req);

    assert_eq!(receipt.result, ReceiptResult::Pass, "{:?}", receipt.failure);
    assert_eq!(mock.remaining(), 0, "{:?}", labels(&mock));
    assert_eq!(receipt.outcomes["iphone_runner_build"], "reused");
    let at = |pred: &dyn Fn(&CmdSpec) -> bool| mock.calls.iter().position(|c| pred(c)).unwrap();
    let build = at(&|c| c.label == "iphone-runner-build");
    let launch = at(&|c| c.label == "devicectl-launch");
    let first_product_read = at(&|c| {
        c.rendered()
            .contains(&format!("--bundle-id {HOST_PRODUCT}"))
    });
    let core = at(&|c| c.label == "core-walk");
    // The lease is taken from the run's own process identity, read just before it.
    let lease = mock
        .calls
        .iter()
        .position(|c| c.label == "ps-lstart")
        .unwrap();
    assert!(lease < build, "{:?}", labels(&mock));
    assert!(
        build < launch && launch < first_product_read && first_product_read < core,
        "{:?}",
        labels(&mock)
    );
    // Nothing between the product reads and the core spawn touches the phone.
    assert!(
        mock.calls[first_product_read..core]
            .iter()
            .all(|c| c.label == "devicectl-apps"),
        "{:?}",
        labels(&mock)
    );
    let spec = &mock.calls[build];
    assert_eq!(
        spec.timeout_seconds, 1234,
        "the build deadline, not the session's attach deadline"
    );
    assert!(
        spec.args
            .iter()
            .any(|a| a.ends_with("runners/ios-physical-build.js")),
        "{:?}",
        spec.args
    );
    assert!(spec.args.windows(2).any(|w| w == ["--team", TEAM]));
    assert!(spec
        .args
        .windows(2)
        .any(|w| w == ["--runner-bundle-id", HOST_PRODUCT]));
}

#[test]
fn a_runner_build_signing_failure_refuses_before_the_launch_with_its_next_step() {
    let (repo, app) = app_repo();
    let mut mock = MockRunner::new();
    mock.expect_run("node --version", CmdOutput::success("v26.8.1\n"));
    script_installed_plan(&mut mock, &repo, serde_json::Value::Null);
    script_admission(&mut mock, ready(), false);
    script_host(&mut mock, &repo);
    let next = "this iPhone is not registered with team ABCDE12345. Register the iPhone in team ABCDE12345's Apple Developer account (QaReN never registers devices), then rerun";
    mock.expect_run(
        "ios-physical-build.js",
        CmdOutput {
            exit_code: Some(4),
            stdout: serde_json::json!({
                "v": 1, "status": "refused", "code": "IOS_RUNNER_SIGNING_FAILED",
                "detail": "Xcode could not sign QaReN's iPhone runner for team ABCDE12345",
                "next": next,
            })
            .to_string()
                + "\n",
            ..Default::default()
        },
    );

    let receipt = run(&mut mock, &physical_request(&repo, &app, HARDWARE));

    assert_eq!(
        receipt.result,
        ReceiptResult::Refused,
        "{:?}",
        receipt.failure
    );
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.code, FailureCode::IosRunnerSigningFailed);
    assert_eq!(failure.next_action.as_str(), next);
    assert_eq!(mock.remaining(), 0, "{:?}", labels(&mock));
    assert!(phone_changing(&mock).is_empty());
    assert!(!labels(&mock).iter().any(|l| l == "core-walk"));
    assert_eq!(receipt.cleanup["iphone_runner"], "absent");
    assert_eq!(receipt.cleanup["device_lease"], "removed");
    assert_private(&serde_json::to_string(&receipt).unwrap(), HARDWARE);
}

#[test]
fn a_runner_build_past_its_deadline_or_without_a_result_is_a_build_failure() {
    for (case, output) in [
        (
            "deadline",
            CmdOutput {
                timed_out: true,
                ..Default::default()
            },
        ),
        ("no result line", CmdOutput::failed(1, "")),
    ] {
        let (repo, app) = app_repo();
        let mut mock = MockRunner::new();
        mock.expect_run("node --version", CmdOutput::success("v26.8.1\n"));
        script_installed_plan(&mut mock, &repo, serde_json::Value::Null);
        script_admission(&mut mock, ready(), false);
        script_host(&mut mock, &repo);
        mock.expect_run("ios-physical-build.js", output);

        let receipt = run(&mut mock, &physical_request(&repo, &app, HARDWARE));

        let failure = receipt.failure.as_ref().unwrap();
        assert_eq!(failure.code, FailureCode::BuildFailed, "{case}");
        if case == "deadline" {
            assert!(
                failure
                    .next_action
                    .as_str()
                    .contains("deadlines.build_seconds"),
                "{case}"
            );
        }
        assert_eq!(mock.remaining(), 0, "{case}: {:?}", labels(&mock));
        assert!(phone_changing(&mock).is_empty(), "{case}");
        assert_eq!(receipt.cleanup["device_lease"], "removed", "{case}");
    }
}

#[test]
fn a_phone_plan_that_acts_is_refused_by_the_plan_preflight_before_any_phone_read() {
    let message = "plan line 2 would act on the app, and QaReN only reads a physical iPhone's screen; on a physical iPhone keep only quoted checks, waits and person steps in the plan";
    let (repo, app) = app_repo();
    let req = physical_request(&repo, &app, HARDWARE);
    let mut mock = MockRunner::new();
    script_keyboard_preflight(
        &mut mock,
        &[],
        keyboard_preflight_refusal("INSTALLED_APP_UNSUPPORTED", message),
    );

    let receipt = run(&mut mock, &req);

    assert_eq!(receipt.result, ReceiptResult::Refused);
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.phase, "preflight");
    assert_eq!(failure.code, FailureCode::InstalledAppUnsupported);
    assert_eq!(failure.detail, message);
    assert_eq!(
        failure.next_action,
        "on a physical iPhone keep only quoted checks, waits and person steps in the plan, or run it with --navigation-only once the app's owner lists its navigation testIDs in installedApp.navigationTargets, then re-run"
    );
    assert_eq!(mock.remaining(), 0);
    assert!(
        !mock.calls.iter().any(|c| c.program == "xcrun"),
        "{:?}",
        labels(&mock)
    );
    let sent: serde_json::Value = serde_json::from_slice(&mock.private_inputs[1]).unwrap();
    assert_eq!(sent["phase"], "plan-preflight");
    assert_eq!(sent["physicalIphone"], true);
    assert_eq!(sent["quotedOnly"], true);

    // A reply that could carry plan text is not shown.
    let (repo, app) = app_repo();
    let req = physical_request(&repo, &app, HARDWARE);
    let mut mock = MockRunner::new();
    script_keyboard_preflight(
        &mut mock,
        &[],
        keyboard_preflight_refusal("INSTALLED_APP_UNSUPPORTED", "Fill \"Email\" with a value"),
    );
    let receipt = run(&mut mock, &req);
    let failure = receipt.failure.as_ref().unwrap();
    assert_eq!(failure.code, FailureCode::JevUnreachable);
    assert!(!receipt.to_json().contains("Email"));
}

// Source: the report that a failed check of an installed production app put on-screen text in the terminal, the
// receipt and the run folder. An older core ignores the setting, so it must not reach the phone.
#[test]
fn a_core_that_does_not_repeat_the_screen_setting_is_refused_before_any_phone_read() {
    for repeated in [None, Some("show"), Some("hide-all")] {
        let (repo, app) = app_repo();
        let mut mock = MockRunner::new();
        mock.expect_run("node --version", CmdOutput::success("v26.8.1\n"));
        script_plan_replies(
            &mut mock,
            &repo,
            &[],
            &[],
            Some(serde_json::Value::Null),
            repeated,
        );

        let receipt = run(&mut mock, &physical_request(&repo, &app, HARDWARE));

        assert_eq!(receipt.result, ReceiptResult::Refused, "{repeated:?}");
        let failure = receipt.failure.as_ref().unwrap();
        assert_eq!(failure.phase, "preflight");
        assert_eq!(failure.code, FailureCode::CoreRefused);
        assert_eq!(
            failure.detail.as_str(),
            "the QaReN core this command runs is older than the command and cannot hide the app's screen text; nothing was sent to the device"
        );
        assert_eq!(
            failure.next_action.as_str(),
            "reinstall this QaReN release so the command and its core match, then re-run"
        );
        assert_eq!(mock.remaining(), 0);
        assert_eq!(mock.calls.len(), 3, "{repeated:?}: {:?}", labels(&mock));
    }
}

// Intent: a phone stays read-only unless its owner opted in, and then the plan check gets that owner's testIDs.
#[test]
fn a_phone_run_in_navigation_only_mode_hands_the_listed_test_ids_to_the_plan_check() {
    let (repo, app) = app_repo();
    let config = app.join(".qaren/config.yaml");
    let mut yaml = std::fs::read_to_string(&config).unwrap();
    yaml.push_str("installedApp:\n  interaction: navigation-only\n  navigationTargets: [tab-tasks]\n");
    std::fs::write(&config, yaml).unwrap();
    let req = physical_request(&repo, &app, HARDWARE);
    let mut mock = MockRunner::new();
    script_keyboard_preflight(
        &mut mock,
        &[],
        keyboard_preflight_refusal("CORE_REFUSED", "stop after the request"),
    );

    run(&mut mock, &req);

    let sent: serde_json::Value = serde_json::from_slice(&mock.private_inputs[1]).unwrap();
    assert_eq!(sent["physicalIphone"], true);
    assert_eq!(sent["navigationOnly"], serde_json::json!({ "targets": ["tab-tasks"] }));
}
